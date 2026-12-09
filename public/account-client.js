// These are the public, unsigned APIs for the workspace's Cognito browser client.
export function accountClient(clientId, endpoint, request = fetch) {
  async function call(operation, parameters) {
    const response = await request(endpoint, {
      method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { 'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': 'AWSCognitoIdentityProviderService.' + operation },
      body: JSON.stringify({ ClientId: clientId, ...parameters }),
    });
    const data = await response.json();
    if (!response.ok) {
      const error = new Error('Account request failed.');
      error.name = String(data.__type || data.code || response.headers.get('x-amzn-errortype') || 'ServiceError')
        .split('#').pop().split(':')[0];
      throw error;
    }
    return data;
  }
  return {
    login: (Username, Password) => call('InitiateAuth', { AuthFlow: 'USER_PASSWORD_AUTH', AuthParameters: { USERNAME: Username, PASSWORD: Password } }),
    signup: (Username, Password) => call('SignUp', { Username, Password, UserAttributes: [{ Name: 'email', Value: Username }] }),
    verify: (Username, ConfirmationCode) => call('ConfirmSignUp', { Username, ConfirmationCode }),
    resend: Username => call('ResendConfirmationCode', { Username }),
    forgot: Username => call('ForgotPassword', { Username }),
    reset: (Username, ConfirmationCode, Password) => call('ConfirmForgotPassword', { Username, ConfirmationCode, Password }),
    newPassword: (username, password, session) => call('RespondToAuthChallenge', {
      ChallengeName: 'NEW_PASSWORD_REQUIRED', Session: session, ChallengeResponses: { USERNAME: username, NEW_PASSWORD: password },
    }),
    async session(idToken, refreshToken) {
      const response = await request('/api/auth/session', {
        method: 'POST', credentials: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(refreshToken ? { refreshToken } : { idToken }),
      });
      if (!response.ok) throw new Error('Session failed.');
    },
  };
}
