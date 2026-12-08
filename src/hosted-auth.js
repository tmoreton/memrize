import { createHash, timingSafeEqual } from 'node:crypto';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { token } from './security.js';
import { codexCallbackId, remoteMcpPath } from './remote-connection.js';

const sessionCookie = '__Host-memory-session';
const loginCookie = '__Host-memory-login';
const browserLifetime = 3600;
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

export function hostedAuthentication({ origin, domain, clientId, userPoolId, desktopClientId, remoteClientId }, { jwksCache } = {}) {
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
      const { sub, email, email_verified, nonce, 'cognito:groups': groups } = await verifier.verify(idToken);
      if (!uuid.test(sub) || email_verified !== true || typeof email !== 'string') return null;
      return { id: sub, email, role: groups?.includes('workspace-admins') ? 'admin' : 'member', nonce };
    } catch {
      return null;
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
        const { id_token: idToken } = await result.json();
        const user = await identity(idToken);
        if (user && equal(user.nonce, nonce)) {
          redirect(response, '/app', [setCookie(loginCookie, '', 0), setCookie(sessionCookie, idToken, browserLifetime)]);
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
    async sessionCookieFor(idToken) {
      return await identity(idToken) ? setCookie(sessionCookie, idToken, browserLifetime) : null;
    },
    signIn,
    finishSignIn,
    logoutUrl,
    clearSession: setCookie(sessionCookie, '', 0),
    desktopEnabled: Boolean(desktopVerifier),
    desktopSignIn: desktopVerifier && { domain, clientId: desktopClientId },
    agentSubject: accessSubject(desktopVerifier),
    remote,
    async user(request) {
      const user = await identity(cookie(request, sessionCookie));
      return user && { id: user.id, email: user.email, role: user.role };
    },
  };
}
