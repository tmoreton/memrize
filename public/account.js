import { pairingRequest, projectRequest } from './setup.js';
import { accountClient } from './account-client.js';

if (pairingRequest(location.hash) || projectRequest(location.hash)) sessionStorage.setItem('memeriz-pair', location.hash);
const { client, endpoint, signup } = document.body.dataset;
const accounts = accountClient(client, endpoint);
const el = id => document.getElementById(id);
const form = el('account-form');
const email = el('email');
const password = el('password');
const code = el('code');
const screens = {
  '/login': ['Welcome back', 'Sign in to your memrize.ai workspace.', 'Sign in'],
  '/signup': ['Create your workspace', 'One free account for the memories you share across agents.', 'Create account'],
  '/verify-email': ['Check your email', 'Enter the six-digit code from your verification email.', 'Verify email'],
  '/forgot-password': ['Forgot your password?', 'Enter your email address to request a reset code.', 'Send reset code'],
  '/reset-password': ['Reset your password', 'Enter the code from your email and choose a new password.', 'Save new password'],
  '/new-password': ['Choose a password', 'Set a password to accept your workspace invitation.', 'Set password'],
};
let screen;
let challenge;
let pendingLogin;
let pendingTimer;
function clearPendingLogin() {
  clearTimeout(pendingTimer);
  pendingLogin = null;
}
function rememberLogin(address, secret) {
  clearPendingLogin();
  pendingLogin = { address, secret };
  pendingTimer = setTimeout(clearPendingLogin, 10 * 60_000);
}
window.addEventListener('pagehide', clearPendingLogin);
email.addEventListener('input', clearPendingLogin);

async function finishSignup(address) {
  const login = pendingLogin;
  clearPendingLogin();
  if (login?.address === address) {
    try { return await signedIn(await accounts.login(address, login.secret)); }
    catch { /* An expired or interrupted sign-in can be retried normally. */ }
  }
  render('/login', 'Your email is verified. Sign in to open your workspace.');
}
let busy = false;

function message(id, value = '') {
  el(id).textContent = value;
  el(id).hidden = !value;
}
function mask(reveal = false) {
  password.type = reveal ? 'text' : 'password';
  el('reveal').textContent = reveal ? 'Hide' : 'Show';
  el('reveal').setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
}
function render(path, notice = '', initial = false) {
  if (path === '/new-password' && !challenge) path = '/login';
  if (path !== location.pathname) history.replaceState(null, '', path);
  if (path !== '/verify-email') clearPendingLogin();
  screen = path;
  const [title, description, action] = screens[path];
  document.title = title + ' · memrize.ai';
  el('heading').textContent = title;
  el('intro').textContent = description;
  el('submit').textContent = action;
  const newPassword = ['/signup', '/reset-password', '/new-password'].includes(path);
  const needsPassword = path === '/login' || newPassword;
  const needsCode = path === '/verify-email' || path === '/reset-password';
  email.readOnly = path === '/new-password';
  code.disabled = !needsCode;
  code.required = needsCode;
  password.disabled = !needsPassword;
  password.required = needsPassword;
  password.minLength = newPassword ? 12 : 1;
  password.autocomplete = newPassword ? 'new-password' : 'current-password';
  password.value = code.value = '';
  mask();
  el('code-field').hidden = !needsCode;
  el('password-field').hidden = !needsPassword;
  el('password-label').textContent = newPassword && path !== '/signup' ? 'New password' : 'Password';
  el('requirements').hidden = !newPassword;
  if (newPassword) password.setAttribute('aria-describedby', 'requirements');
  else password.removeAttribute('aria-describedby');
  el('forgot').hidden = path !== '/login';
  el('resend').hidden = !needsCode;
  const link = document.createElement('a');
  link.href = path === '/login' ? '/signup' : '/login';
  link.textContent = path === '/login' ? 'Create an account' : 'Sign in';
  const lead = path === '/login' ? 'New to memrize.ai? ' : path === '/signup' ? 'Already have an account? ' : 'Back to ';
  el('switch').replaceChildren(lead, link);
  el('switch').hidden = path === '/login' && signup !== 'true';
  message('form-error');
  message('status', notice);
  form.hidden = false;
  if (!initial && needsCode && email.value) code.focus();
  else if (!initial) el('heading').focus();
}

async function signedIn(result) {
  if (result.AuthenticationResult?.IdToken) {
    await accounts.session(result.AuthenticationResult.IdToken, result.AuthenticationResult.RefreshToken);
    location.replace('/app');
  } else if (result.ChallengeName === 'NEW_PASSWORD_REQUIRED' && result.Session
      && (!result.ChallengeParameters?.requiredAttributes || result.ChallengeParameters.requiredAttributes === '[]')) {
    challenge = { session: result.Session, username: result.ChallengeParameters?.USER_ID_FOR_SRP || email.value.trim() };
    render('/new-password');
  } else {
    // Additional factors enabled by an installation can be completed in managed login.
    location.assign('/auth/managed');
  }
}

const errors = {
  NotAuthorizedException: 'The email or password is incorrect. Try again.',
  UserNotFoundException: 'The email or password is incorrect. Try again.',
  InvalidPasswordException: 'Choose a password that meets the requirements below the password field.',
  PasswordHistoryPolicyViolationException: 'Choose a password you haven’t used before.',
  CodeMismatchException: 'That code doesn’t match. Check the six digits in your email.',
  ExpiredCodeException: 'That code has expired. Request a new one.',
  InvalidParameterException: 'Check your entries and try again.',
  LimitExceededException: 'Too many attempts. Please try again later.',
  TooManyRequestsException: 'Too many attempts. Please try again later.',
  CodeDeliveryFailureException: 'We couldn’t deliver the email. Check the address and try again.',
};
async function perform(action) {
  if (busy) return;
  busy = true;
  el('submit').disabled = el('resend').disabled = true;
  message('form-error');
  message('status');
  try {
    await action();
  } catch (error) {
    if (screen === '/login' && error.name === 'UserNotConfirmedException') {
      rememberLogin(email.value.trim(), password.value);
      render('/verify-email', 'Verify your address to finish signing in. You can request a new code below.');
    } else if (screen === '/login' && error.name === 'PasswordResetRequiredException') {
      render('/forgot-password', 'Reset your password to continue.');
    } else if (screen === '/new-password' && error.name === 'NotAuthorizedException') {
      challenge = null;
      render('/login', 'Your invitation session expired. Sign in again with your temporary password.');
    } else {
      const duplicate = screen === '/signup' && error.name === 'UsernameExistsException';
      if (duplicate) render('/login', 'Try signing in with this email, or use Forgot password.');
      else message('form-error', errors[error.name] || 'We couldn’t complete your request. Please try again.');
    }
  } finally {
    busy = false;
    el('submit').disabled = el('resend').disabled = false;
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const address = email.value.trim();
  perform(async () => {
    switch (screen) {
      case '/login': return signedIn(await accounts.login(address, password.value));
      case '/signup': {
        const secret = password.value;
        const result = await accounts.signup(address, secret);
        rememberLogin(address, secret);
        return result.UserConfirmed ? finishSignup(address) : render('/verify-email');
      }
      case '/verify-email':
        await accounts.verify(address, code.value);
        return finishSignup(address);
      case '/forgot-password':
        await accounts.forgot(address);
        return render('/reset-password', 'If this address can receive a reset code, check your inbox.');
      case '/reset-password':
        await accounts.reset(address, code.value, password.value);
        return render('/login', 'Password updated. Sign in with your new password.');
      case '/new-password':
        return signedIn(await accounts.newPassword(challenge.username, password.value, challenge.session));
    }
  });
});
el('resend').addEventListener('click', () => {
  if (!email.reportValidity()) return;
  perform(async () => {
    if (screen === '/verify-email') await accounts.resend(email.value.trim());
    else await accounts.forgot(email.value.trim());
    code.value = '';
    code.focus();
    message('status', 'Check your inbox for a new code.');
  });
});
el('reveal').addEventListener('click', () => mask(password.type === 'password'));
render(location.pathname, '', true);
