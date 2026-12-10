import { randomUUID } from 'node:crypto';
import { DeleteCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { AdminCreateUserCommand, InitiateAuthCommand, RespondToAuthChallengeCommand } from '@aws-sdk/client-cognito-identity-provider';
import { digest } from './security.js';

const lifetime = 15 * 60;
const conditional = error => error.name === 'ConditionalCheckFailedException';
export class EmailLinkError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const invalidLink = () => new EmailLinkError(400, 'This link or code is incorrect, expired, or already used. Request a new link.');

export function emailLinks({ db, table, cognito, userPoolId, clientId, publicSignup, sessionCookieFor, now = () => Math.floor(Date.now() / 1000) }) {
  const key = address => ({ id: 'email#' + digest(address) });
  async function limit(ip, action, maximum) {
    const window = Math.floor(now() / 600);
    try {
      await db.send(new UpdateCommand({ TableName: table, Key: { id: action + '#' + window + '#' + digest(ip) },
        UpdateExpression: 'SET expiresAt = :end ADD requests :one',
        ConditionExpression: 'attribute_not_exists(requests) OR requests < :max',
        ExpressionAttributeValues: { ':end': (window + 1) * 600, ':one': 1, ':max': maximum } }));
    } catch (error) {
      if (conditional(error)) throw new EmailLinkError(429, 'Too many requests. Please try again later.');
      throw error;
    }
  }
  async function discard(Key, requestId) {
    try {
      await db.send(new DeleteCommand({ TableName: table, Key, ConditionExpression: 'requestId = :id',
        ExpressionAttributeValues: { ':id': requestId } }));
      return true;
    } catch (error) {
      if (conditional(error)) return false;
      throw error;
    }
  }
  return {
    async start(address, ip, agent) {
      await limit(ip, 'send', 15);
      const Key = key(address);
      const requestId = randomUUID();
      const time = now();
      try {
        await db.send(new PutCommand({ TableName: table, Item: { ...Key, requestId, sentAt: time, expiresAt: time + lifetime, attempts: 0,
          ...(agent && { agent }) },
          ConditionExpression: 'attribute_not_exists(id) OR sentAt <= :cutoff', ExpressionAttributeValues: { ':cutoff': time - 60 } }));
      } catch (error) {
        if (conditional(error)) {
          if (agent) throw new EmailLinkError(429, 'A code was requested recently. Wait a minute, then request one for this agent.');
          return;
        }
        throw error;
      }
      try {
        if (publicSignup) {
          try {
            await cognito.send(new AdminCreateUserCommand({ UserPoolId: userPoolId, Username: address,
              MessageAction: 'SUPPRESS', UserAttributes: [{ Name: 'email', Value: address }] }));
          } catch (error) { if (error.name !== 'UsernameExistsException') throw error; }
        }
        const challenge = await cognito.send(new InitiateAuthCommand({ ClientId: clientId, AuthFlow: 'USER_AUTH',
          AuthParameters: { USERNAME: address, PREFERRED_CHALLENGE: 'EMAIL_OTP' } }));
        if (challenge.ChallengeName !== 'EMAIL_OTP' || !challenge.Session) return;
        await db.send(new UpdateCommand({ TableName: table, Key, ConditionExpression: 'requestId = :id',
          UpdateExpression: 'SET challengeSession = :session, challengeUser = :user',
          ExpressionAttributeValues: { ':id': requestId, ':session': challenge.Session, ':user': challenge.ChallengeParameters?.USERNAME || address } }));
      } catch (error) {
        // Keep account existence private. No challenge or application session is issued for these accounts.
        if (['UserNotFoundException', 'NotAuthorizedException', 'UserNotConfirmedException'].includes(error.name)) return;
        await discard(Key, requestId);
        throw error;
      }
    },
    async finish(address, code, ip, expectedAgentId) {
      await limit(ip, 'verify', 40);
      const Key = key(address);
      let pending;
      try {
        const result = await db.send(new UpdateCommand({ TableName: table, Key,
          ConditionExpression: 'attribute_exists(challengeSession) AND expiresAt > :now AND attempts < :max' +
            (expectedAgentId ? ' AND #agent.#id = :agentId' : ''),
          ...(expectedAgentId && { ExpressionAttributeNames: { '#agent': 'agent', '#id': 'id' } }),
          UpdateExpression: 'ADD attempts :one', ReturnValues: 'ALL_NEW',
          ExpressionAttributeValues: { ':now': now(), ':max': 5, ':one': 1, ...(expectedAgentId && { ':agentId': expectedAgentId }) } }));
        pending = result.Attributes;
      } catch (error) {
        if (conditional(error)) throw invalidLink();
        throw error;
      }
      let result;
      try {
        result = await cognito.send(new RespondToAuthChallengeCommand({ ClientId: clientId, Session: pending.challengeSession,
          ChallengeName: 'EMAIL_OTP', ChallengeResponses: { USERNAME: pending.challengeUser, EMAIL_OTP_CODE: code } }));
      } catch (error) {
        if (['NotAuthorizedException', 'CodeMismatchException', 'ExpiredCodeException', 'UserNotFoundException'].includes(error.name)) throw invalidLink();
        throw error;
      }
      const auth = result.AuthenticationResult;
      if (!auth?.IdToken) throw invalidLink();
      let cookie = await sessionCookieFor(auth.IdToken, auth.RefreshToken);
      // Cognito can issue the first ID token before it updates email_verified after the OTP.
      if (!cookie && auth.RefreshToken) {
        const fresh = await cognito.send(new InitiateAuthCommand({ ClientId: clientId, AuthFlow: 'REFRESH_TOKEN_AUTH',
          AuthParameters: { REFRESH_TOKEN: auth.RefreshToken } }));
        cookie = await sessionCookieFor(fresh.AuthenticationResult?.IdToken, auth.RefreshToken);
      }
      if (!cookie) throw new EmailLinkError(401, 'Your session could not be verified. Request a new sign-in link.');
      if (!await discard(Key, pending.requestId)) throw invalidLink();
      if (pending.agent && pending.agent.deadline <= now() * 1000) return { cookie, expiredAgentId: pending.agent.id };
      return { cookie, agent: pending.agent };
    },
  };
}
