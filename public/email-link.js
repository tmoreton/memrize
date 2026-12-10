import { agentRequest, projectRequest, pairingRequest } from './setup.js';

const el = id => document.getElementById(id);
const pendingKey = 'memrize-email-request';
const signedInKey = 'memrize-email-completed';
const codeLifetime = 15 * 60_000;
const resendDelay = 60_000;
const fromLink = location.pathname === '/email-link';
const raw = location.hash;
const setupKey = 'memeriz-pair';
if (agentRequest(raw) || projectRequest(raw) || pairingRequest(raw)) sessionStorage.setItem(setupKey, raw);
const localAgent = agentRequest(sessionStorage.getItem(setupKey) || '');
const link = new URLSearchParams(fromLink ? raw.slice(1) : '');
let linkCode = /^[0-9]{6,8}$/u.test(link.get('code') || '') ? link.get('code') : '';
const recipient = link.get('email')?.trim().toLowerCase() || '';
const validRecipient = recipient.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(recipient);
if (link.has('email') && !validRecipient) linkCode = '';
if (raw) history.replaceState(null, '', location.pathname);
let pending;
try {
  pending = JSON.parse(localStorage.getItem(pendingKey));
  if (!(pending?.expires > Date.now()) || (localAgent && pending.agentId !== localAgent.id)) pending = null;
} catch { pending = null; }
let address = (linkCode && validRecipient ? recipient : pending?.email) || '';
let screen = linkCode ? (address ? 'redeeming' : 'legacy') : pending ? 'code' : 'request';
let busy = false;
let resendAt = pending ? pending.expires - codeLifetime + resendDelay : 0;
let resendTimer;
el('email').value = address;

function showMessage(id, text = '') {
  el(id).textContent = text;
  el(id).hidden = !text;
}
function updateResend() {
  clearTimeout(resendTimer);
  if (screen !== 'code') return;
  const seconds = Math.max(0, Math.ceil((resendAt - Date.now()) / 1000));
  el('resend').disabled = busy || seconds > 0;
  el('resend').textContent = seconds ? 'Resend code in ' + seconds + 's' : 'Resend code';
  if (seconds) resendTimer = setTimeout(updateResend, 1000);
}
function render(focus = false) {
  const manual = screen === 'code';
  const redeeming = screen === 'redeeming';
  const failed = screen === 'failed';
  const otherAccount = screen === 'other-account';
  const otherRequest = screen === 'other-request';
  const request = screen === 'request';
  const legacy = screen === 'legacy';
  const [heading, intro = ''] = {
    request: [location.pathname === '/signup' ? 'Create your free workspace' : 'Sign in to your workspace',
      'We’ll email you a one-time code and a sign-in link.'],
    code: ['Enter your code', 'Check ' + address + ' for your code or sign-in link. Both expire in 15 minutes.' +
      (localAgent ? ' Enter the code here or open the link on another device. Approve the connection on that device, then return to your agent.' : '')],
    redeeming: ['Signing you in…'],
    failed: ['Couldn’t sign in', 'You can request a new code for ' + address + '.'],
    'other-account': ['Couldn’t sign in'],
    'other-tab': ['Continue in the tab you signed in with', 'Review the connection in that tab, then return to your agent.'],
    'other-request': ['You’re signed in', 'Another sign-in finished in this browser. You can review the connection you started here.'],
    'expired-agent': ['Your connection request expired', 'You’re signed in. Return to your agent and ask for a new approval link.'],
    legacy: ['Continue with email', 'Enter the address where you received this older link.'],
  }[screen];
  document.title = heading + ' · memrize.ai';
  el('heading').textContent = heading;
  el('intro').textContent = intro;
  el('intro').hidden = !intro;
  el('email-field').hidden = el('email').disabled = !(request || legacy);
  el('code-field').hidden = el('code').disabled = !manual;
  el('code').required = manual;
  el('submit').hidden = redeeming || otherAccount || otherRequest;
  el('submit').textContent = failed ? 'Email me a new code' : request ? 'Email me a code' : 'Sign in';
  el('resend').hidden = !manual;
  el('change').hidden = request || redeeming || otherAccount || otherRequest;
  el('current-account').hidden = !(otherAccount || otherRequest);
  if (otherRequest) {
    el('current-account').textContent = 'Review this connection';
    el('current-account').href = '/connect#agent=' + encodeURIComponent(JSON.stringify(localAgent));
  }
  el('account-form').hidden = redeeming || screen === 'other-tab' || screen === 'expired-agent';
  updateResend();
  if (focus) (manual ? el('code') : request || legacy ? el('email') : el('heading')).focus();
}
async function api(path, body) {
  const response = await fetch('/api/auth/email/' + path, { method: 'POST', credentials: 'same-origin', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw Object.assign(new Error(error.error || 'Something went wrong. Please try again.'), { status: response.status });
  }
  if (response.status === 200) return response.json();
}
async function run(action, progress = '') {
  if (busy) return;
  busy = true;
  el('submit').disabled = el('resend').disabled = el('change').disabled = true;
  showMessage('form-error');
  showMessage('status', progress);
  try { await action(); }
  catch (error) { showMessage('status'); showMessage('form-error', error.message); }
  finally {
    busy = false;
    el('submit').disabled = el('change').disabled = false;
    updateResend();
  }
}
async function requestLink(resend = false) {
  const email = (resend ? address : el('email').value).trim().toLowerCase();
  await api('start', { email, ...(localAgent && { agent: localAgent }) });
  address = email;
  linkCode = '';
  const sentAt = Date.now();
  resendAt = sentAt + resendDelay;
  try { localStorage.setItem(pendingKey, JSON.stringify({ email, expires: sentAt + codeLifetime, agentId: localAgent?.id })); } catch {}
  el('code').value = '';
  screen = 'code';
  render(true);
  showMessage('status', resend ? 'Use the code in your most recent email.' : '');
}
async function finish() {
  const email = (screen === 'legacy' ? el('email').value : address).trim().toLowerCase();
  const verified = await api('finish', { email, code: linkCode || el('code').value.trim(),
    ...(screen === 'code' && localAgent && { agentId: localAgent.id }) });
  const fragment = verified?.agent && '#agent=' + encodeURIComponent(JSON.stringify(verified.agent));
  const agent = fragment && agentRequest(fragment);
  const expiredAgentId = verified?.expiredAgentId ?? (agent?.deadline <= Date.now() ? agent.id : undefined);
  linkCode = '';
  try {
    if (JSON.parse(localStorage.getItem(pendingKey))?.email === email) localStorage.removeItem(pendingKey);
    localStorage.setItem(signedInKey, JSON.stringify({ email, time: Date.now(), agentId: agent?.id, expiredAgentId }));
    localStorage.removeItem(signedInKey);
  } catch {}
  if (localAgent) sessionStorage.removeItem(setupKey);
  if (expiredAgentId) {
    screen = 'expired-agent';
    render(true);
    return;
  }
  location.replace(agent ? '/connect' + fragment : '/app');
}
el('account-form').addEventListener('submit', event => {
  event.preventDefault();
  void run(async () => {
    if (screen === 'request') return requestLink();
    if (screen === 'failed') return requestLink(true);
    if (!['code', 'legacy'].includes(screen)) return;
    await finish();
  }, screen === 'request' || screen === 'failed' ? 'Sending your email…' : 'Checking your code…');
});
el('resend').addEventListener('click', () => void run(() => requestLink(true), 'Sending your email…'));
el('change').addEventListener('click', () => {
  address = linkCode = el('email').value = el('code').value = '';
  resendAt = 0;
  try { localStorage.removeItem(pendingKey); } catch {}
  showMessage('form-error'); showMessage('status');
  screen = 'request'; render(true);
});
window.addEventListener('storage', event => {
  if (event.key === signedInKey && event.newValue && screen === 'code') {
    try {
      const done = JSON.parse(event.newValue);
      if (done.email !== address) return;
      if (localAgent) {
        if (done.expiredAgentId === localAgent.id) screen = 'expired-agent';
        else if (done.agentId === localAgent.id) screen = 'other-tab';
        else screen = 'other-request';
        if (screen !== 'other-request') sessionStorage.removeItem(setupKey);
        render(true);
        return;
      }
      location.replace('/app');
    } catch {}
  }
});
render(screen === 'code');
if (screen === 'redeeming') {
  const openLink = () => run(async () => {
    try { await finish(); }
    catch (error) {
      screen = error.status === 409 ? 'other-account' : 'failed';
      render(true);
      throw error;
    }
  });
  if (document.prerendering) document.addEventListener('prerenderingchange', openLink, { once: true });
  else void openLink();
}
if (fromLink && !linkCode) showMessage('form-error', 'Open the full link from your email, or request a new one.');
