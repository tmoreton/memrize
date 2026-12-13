import { metered } from './usage.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { AdminCreateUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { emailLinks } from './email-links.js';
import { S3Client } from '@aws-sdk/client-s3';
import { CloudSkills } from './skills.js';
import { embeddings } from './vector-memory.js';
import { DynamoStore } from './dynamo-store.js';
import { hostedAuthentication } from './hosted-auth.js';

// This TTL-backed receipt tells the original installer which account routes its grant.
// Its proof stays on the device. The browser only sees the fingerprint.
export function agentSetupReceipts(db, table) {
  const key = (id, hash) => ({ id: 'agent-setup#' + id + '#' + hash });
  return {
    write(id, hash, owner, accountHash, deadline) {
      return { Put: { TableName: table, Item: { ...key(id, hash), owner, accountHash, expiresAt: Math.ceil(deadline / 1000) },
        ConditionExpression: 'attribute_not_exists(id)' } };
    },
    async lookup(id, hash, now) {
      try {
        const { Attributes } = await db.send(new UpdateCommand({ TableName: table, Key: key(id, hash),
          ConditionExpression: 'attribute_exists(#owner) AND expiresAt > :now',
          UpdateExpression: 'SET receivedAt = :now', ExpressionAttributeNames: { '#owner': 'owner' },
          ExpressionAttributeValues: { ':now': Math.floor(now / 1000) }, ReturnValues: 'ALL_NEW' }));
        return { owner: Attributes.owner, accountHash: Attributes.accountHash };
      } catch (error) {
        if (error.name === 'ConditionalCheckFailedException') return null;
        throw error;
      }
    },
  };
}

export function createHostedWorkspace(origin = process.env.MEMORY_PUBLIC_ORIGIN) {
  const { AWS_REGION: region, MEMORY_TABLE: table,
    MEMORY_COGNITO_DOMAIN: domain, MEMORY_COGNITO_CLIENT: clientId, MEMORY_COGNITO_POOL: userPoolId,
    MEMORY_COGNITO_DESKTOP_CLIENT: desktopClientId, MEMORY_COGNITO_MCP_CLIENT: remoteClientId } = process.env;
  if (!region || !table || !clientId || !userPoolId || !origin?.startsWith('https://')
      || new URL(origin).origin !== origin
      || !/^https:\/\/[a-z0-9-]+\.auth\.[a-z0-9-]+\.amazoncognito\.com$/u.test(domain)) {
    throw new Error('Memory Workspace requires its HTTPS origin, Cognito pool, and storage configuration.');
  }

  const client = metered(DynamoDBDocumentClient.from(new DynamoDBClient({ region })));
  const embed = embeddings();
  const bucket = process.env.MEMRIZE_FILES_BUCKET;
  const files = bucket && { client: metered(new S3Client({ region })), bucket };
  const skills = files && new CloudSkills(files.client, bucket);
  const cognito = new CognitoIdentityProviderClient({ region });
  const publicSignup = process.env.MEMORY_PUBLIC_SIGNUP === 'true';
  const linkTable = process.env.MEMORY_EMAIL_LINK_TABLE;
  const auth = hostedAuthentication({ origin, domain, clientId, userPoolId, desktopClientId, remoteClientId }, { cognito });
  return {
    ...auth,
    publicSignup,
    ga4Id: process.env.MEMRIZE_GA4_ID,
    agentSetup: linkTable && agentSetupReceipts(client, linkTable),
    emailLinks: linkTable && emailLinks({ db: client, table: linkTable, cognito, userPoolId, clientId, publicSignup, sessionCookieFor: auth.sessionCookieFor }),
    store(userId) {
      const store = new DynamoStore(client, table, userId, embed);
      store.skills = skills;
      store.fileStorage = files;
      return store;
    },
    async invite(address) {
      try {
        // Cognito handles delivery according to the pool’s invitation settings.
        await cognito.send(new AdminCreateUserCommand({
          UserPoolId: userPoolId, Username: address, DesiredDeliveryMediums: ['EMAIL'],
          UserAttributes: [{ Name: 'email', Value: address }, { Name: 'email_verified', Value: 'true' }],
        }));
        return true;
      } catch (error) {
        if (error.name === 'UsernameExistsException') return false;
        throw error;
      }
    },
  };
}
