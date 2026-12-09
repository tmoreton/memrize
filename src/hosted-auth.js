import { createHash, timingSafeEqual } from 'node:crypto';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { InitiateAuthCommand, RevokeTokenCommand } from '@aws-sdk/client-cognito-identity-provider';
import { digest, token } from './security.js';
import { codexCallbackId, remoteMcpPath } from './remote-connection.js';

const sessionCookie = '__Host-memory-session';
const refreshCookie = '__Host-memory-refresh';
const loginCookie = '__Host-memory-login';
const browserLifetime = 3600;
const refreshLifetime = 30 * 24 * 60 * 60;
const refreshFormat = /^[A-Za-z0-9._+/=-]{1,3900}$/u;
const flowLifetime = 600;
const randomValue = /^[A-Za-z0-9_-]{43}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function cookie(request, name) {
  return request.headers.cookie?.split(/;\s*/u)
    .find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

function setCookie(name, value, age) {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;
}

function redirect(response, location, cookies) {
  if (cookies) response.setHeader('Set-Cookie', cookies);
  response.writeHead(303, { Location: location });
  response.end();
}

function equal(a, b) {
  return randomValue.test(a ?? '') && randomValue.test(b ?? '')
    && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function accessSubject(verifier, audience) {
  return async request => {
    const bearer = /^Bearer ([A-Za-z0-9_.-]{1,5800})$/iu.exec(request.headers.authorization ?? '');
    if (!verifier || !bearer) return null;
    try {
      const { sub, aud } = await verifier.verify(bearer[1]);
      return uuid.test(sub) && (!audience || aud === audience) ? sub : null;
    } catch {
      return null;
    }
  };
}

export function hostedAuthentication({ origin, domain, clientId, userPoolId, desktopClientId, remoteClientId }, { jwksCache, cognito } = {}) {
  const callback = `${origin}/auth/callback`;
  const verifier = CognitoJwtVerifier.create({ userPoolId, tokenUse: 'id', clientId }, { jwksCache });
  if (desktopClientId === clientId) throw new Error('The desktop app requires its own Cognito client.');
  // Accept Cognito access tokens issued to the desktop client only.
  const desktopVerifier = desktopClientId
    && CognitoJwtVerifier.create({ userPoolId, tokenUse: 'access', clientId: desktopClientId, scope: 'openid' });
  let remote;
  if (remoteClientId) {
    if ([clientId, desktopClientId].includes(remoteClientId)) {
      throw new Error('Remote MCP requires its own Cognito client.');
    }
    const resource = `${origin}${remoteMcpPath}`;
    const region = userPoolId.split('_')[0];
    // Validate the OAuth client, token type, scope, and RFC 8707 resource audience.
    const remoteVerifier = CognitoJwtVerifier.create({
      userPoolId, tokenUse: 'access', clientId: remoteClientId, scope: 'openid',
    }, { jwksCache });
    remote = {
      subject: accessSubject(remoteVerifier, resource),
      resource,
      issuer: `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`,
      setup: {
        url: resource, clientId: remoteClientId,
        codexCallback: `http://localhost:4319/callback/${codexCallbackId(origin)}`,
        claudeCallbackPort: 4318,
      },
    };
  }

  async function identity(idToken) {
    if (!idToken || idToken.length > 3900) return null;
    try {
      const { sub, email, email_verified, nonce, exp, auth_time, 'cognito:groups': groups } = await verifier.verify(idToken);
      if (!uuid.test(sub) || email_verified !== true || typeof email !== 'string') return null;
      return { id: sub, email, role: groups?.includes('workspace-admins') ? 'admin' : 'member', nonce, exp, authTime: auth_time };
    } catch {
      return null;
    }
  }

  function sessionCookies(user, idToken, refreshToken) {
    const now = Math.floor(Date.now() / 1000);
    let age = Math.min(browserLifetime, user.exp - now);
    if (!refreshToken) return [setCookie(sessionCookie, idToken, age), setCookie(refreshCookie, '', 0)];
    if (!refreshFormat.test(refreshToken) || !Number.isSafeInteger(user.authTime)) return null;
    const remaining = Math.min(refreshLifetime, user.authTime + refreshLifetime - now);
    if (remaining <= 0) return null;
    age = Math.min(age, remaining);
    // Bind the short-lived cache to this login. A late renewal cannot undo logout or switch accounts.
    return [setCookie(sessionCookie, digest(refreshToken) + '~' + idToken, age), setCookie(refreshCookie, refreshToken, remaining)];
  }

  async function refresh(refreshToken) {
    if (!refreshFormat.test(refreshToken)) return null;
    try {
      const reply = await cognito.send(new InitiateAuthCommand({ ClientId: clientId, AuthFlow: 'REFRESH_TOKEN_AUTH',
        AuthParameters: { REFRESH_TOKEN: refreshToken } }));
      const idToken = reply.AuthenticationResult?.IdToken;
      const user = await identity(idToken);
      const cookies = user && sessionCookies(user, idToken, refreshToken);
      return cookies && { user, cookies };
    } catch (error) {
      if (error.name === 'NotAuthorizedException' || error.name === 'UserNotFoundException') return null;
      throw error;
    }
  }

  function signIn(response, signup = false) {
    const state = token();
    const nonce = token();
    const codeVerifier = token();
    const challenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const params = new URLSearchParams({
      client_id: clientId, response_type: 'code', redirect_uri: callback, scope: 'openid email',
      state, nonce, code_challenge_method: 'S256', code_challenge: challenge,
    });
    redirect(response, `${domain}/${signup ? 'signup' : 'oauth2/authorize'}?${params}`,
      setCookie(loginCookie, `${state}.${nonce}.${codeVerifier}`, flowLifetime));
  }

  async function finishSignIn(request, response, url) {
    const [state, nonce, codeVerifier] = (cookie(request, loginCookie) ?? '').split('.');
    const code = url.searchParams.get('code');
    if (code && equal(url.searchParams.get('state'), state) && randomValue.test(codeVerifier)) {
      const result = await fetch(`${domain}/oauth2/token`, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code', client_id: clientId, code,
          redirect_uri: callback, code_verifier: codeVerifier,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (result.ok) {
        const { id_token: idToken, refresh_token: refreshToken } = await result.json();
        const user = await identity(idToken);
        const cookies = user && equal(user.nonce, nonce) && sessionCookies(user, idToken, refreshToken);
        if (cookies) {
          redirect(response, '/app', [setCookie(loginCookie, '', 0), ...cookies]);
          return;
        }
      }
    }
    redirect(response, '/signed-out', setCookie(loginCookie, '', 0));
  }

  const logoutUrl = `${domain}/logout?${new URLSearchParams({
    client_id: clientId, logout_uri: `${origin}/signed-out`,
  })}`;

  return {
    origin,
    browserClient: { clientId, endpoint: `https://cognito-idp.${userPoolId.split('_')[0]}.amazonaws.com` },
    async sessionCookieFor(idToken, refreshToken) {
      const user = await identity(idToken);
      return user && sessionCookies(user, idToken, refreshToken);
    },
    async sessionFromRefresh(refreshToken) { return (await refresh(refreshToken))?.cookies; },
    signIn,
    finishSignIn,
    logoutUrl,
    async signOut(request, response) {
      const value = cookie(request, refreshCookie);
      if (value && refreshFormat.test(value)) {
        try { await cognito.send(new RevokeTokenCommand({ ClientId: clientId, Token: value })); }
        catch (error) { if (error.name !== 'NotAuthorizedException') throw error; }
      }
      response.setHeader('Set-Cookie', [setCookie(sessionCookie, '', 0), setCookie(refreshCookie, '', 0)]);
    },
    desktopEnabled: Boolean(desktopVerifier),
    desktopSignIn: desktopVerifier && { domain, clientId: desktopClientId },
    agentSubject: accessSubject(desktopVerifier),
    remote,
    async user(request, response) {
      const cached = cookie(request, sessionCookie);
      const refreshToken = cookie(request, refreshCookie);
      let user;
      if (refreshToken) {
        const prefix = digest(refreshToken) + '~';
        if (cached?.startsWith(prefix)) user = await identity(cached.slice(prefix.length));
        if (user && user.authTime + refreshLifetime <= Math.floor(Date.now() / 1000)) return null;
        if (!user) {
          const renewed = await refresh(refreshToken);
          if (!renewed) return null;
          // Only set the ID cookie here. The refresh cookie keeps its original expiry.
          response.setHeader('Set-Cookie', renewed.cookies[0]);
          user = renewed.user;
        }
      } else if (cached && !cached.includes('~')) {
        user = await identity(cached);
      }
      return user && { id: user.id, email: user.email, role: user.role };
    },
  };
}
