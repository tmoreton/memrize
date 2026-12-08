import { projectRequest, pairingRequest } from './setup.js';

const el = id => document.getElementById(id);
const pendingKey = 'memrize-email-request';
const signedInKey = 'memrize-email-completed';
const fromLink = location.pathname === '/email-link';
const raw = location.hash;
if (projectRequest(raw) || pairingRequest(raw)) sessionStorage.setItem('memeriz-pair', raw);
const link = new URLSearchParams(fromLink ? raw.slice(1) : '');
let linkCode = /^[0-9]{6,8}$/u.test(link.get('code') || '') ? link.get('code') : '';
const recipient = link.get('email')?.trim().toLowerCase() || '';
const validRecipient = recipient.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(recipient);
if (link.has('email') && !validRecipient) linkCode = '';
if (raw) history.replaceState(null, '', location.pathname);
let pending;
try {
  pending = JSON.parse(localStorage.getItem(pendingKey));
  if (!(pending?.expires > Date.now())) pending = null;
} catch { pending = null; }
let address = (linkCode && validRecipient ? recipient : pending?.email) || '';
let screen = linkCode ? (address ? 'redeeming' : 'legacy') : pending ? 'waiting' : 'request';
let busy = false;
el('email').value = address;

function showMessage(id, text = '') {
  el(id).textContent = text;
  el(id).hidden = !text;
}
function render(focus = false) {
  const waiting = screen === 'waiting';
  const manual = screen === 'code';
  const redeeming = screen === 'redeeming';
  const failed = screen === 'failed';
  const otherAccount = screen === 'other-account';
  const request = screen === 'request';
  const legacy = screen === 'legacy';
  const checkEmail = ['Check your email', 'We sent a sign-in link to ' + address + '. It’s good for 15 minutes.'];
  const [heading, intro = ''] = {
    request: ['Continue with email', 'We’ll email you a link to open your workspace.'],
    waiting: checkEmail,
    code: checkEmail,
    redeeming: ['Signing you in…'],
    failed: ['Couldn’t sign in', 'You can request a new link for ' + address + '.'],
    'other-account': ['Couldn’t sign in'],
    legacy: ['Continue with email', 'Enter the address where you received this older link.'],
  }[screen];
  el('heading').textContent = heading;
  el('intro').textContent = intro;
  el('intro').hidden = !intro;
  el('email-field').hidden = el('email').disabled = !(request || legacy);
  el('code-field').hidden = el('code').disabled = !manual;
  el('code').required = manual;
  el('submit').hidden = waiting || redeeming || otherAccount;
  el('submit').textContent = failed ? 'Email me a new link' : request ? 'Email me a link' : 'Sign in';
  el('enter-code').hidden = !waiting;
  el('resend').hidden = !(waiting || manual);
  el('change').hidden = request || redeeming || otherAccount;
  el('current-account').hidden = !otherAccount;
  el('account-form').hidden = redeeming;
  if (focus) (manual ? el('code') : waiting ? el('heading') : failed ? el('submit') : el('email')).focus();
}
async function api(path, body) {
  const response = await fetch('/api/auth/email/' + path, { method: 'POST', credentials: 'same-origin', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw Object.assign(new Error(error.error || 'Something went wrong. Please try again.'), { status: response.status });
  }
}
async function run(action) {
  if (busy) return;
  busy = true;
  el('submit').disabled = el('resend').disabled = el('change').disabled = true;
  showMessage('form-error');
  showMessage('status');
  try { await action(); }
  catch (error) { showMessage('form-error', error.message); }
  finally {
    busy = false;
    el('submit').disabled = el('resend').disabled = el('change').disabled = false;
  }
}
async function requestLink(resend = false) {
  const email = (resend ? address : el('email').value).trim().toLowerCase();
  await api('start', { email });
  address = email;
  linkCode = '';
  try { localStorage.setItem(pendingKey, JSON.stringify({ email, expires: Date.now() + 900_000 })); } catch {}
  screen = 'waiting';
  render(true);
  if (resend) showMessage('status', 'Use your most recent email. You can request one new link per minute.');
}
async function finish() {
  const email = (screen === 'legacy' ? el('email').value : address).trim().toLowerCase();
  await api('finish', { email, code: linkCode || el('code').value.trim() });
  linkCode = '';
  try {
    if (JSON.parse(localStorage.getItem(pendingKey))?.email === email) localStorage.removeItem(pendingKey);
    localStorage.setItem(signedInKey, JSON.stringify({ email, time: Date.now() }));
    localStorage.removeItem(signedInKey);
  } catch {}
  location.replace('/app');
}
el('account-form').addEventListener('submit', event => {
  event.preventDefault();
  void run(async () => {
    if (screen === 'request') return requestLink();
    if (screen === 'failed') return requestLink(true);
    if (!['code', 'legacy'].includes(screen)) return;
    await finish();
  });
});
el('enter-code').addEventListener('click', () => { screen = 'code'; render(true); });
el('resend').addEventListener('click', () => void run(() => requestLink(true)));
el('change').addEventListener('click', () => {
  address = linkCode = el('email').value = el('code').value = '';
  try { localStorage.removeItem(pendingKey); } catch {}
  showMessage('form-error'); showMessage('status');
  screen = 'request'; render(true);
});
window.addEventListener('storage', event => {
  if (event.key === signedInKey && event.newValue && ['waiting', 'code'].includes(screen)) {
    try { if (JSON.parse(event.newValue).email === address) location.replace('/app'); } catch {}
  }
});
render();
if (screen === 'redeeming') {
  const openLink = () => run(async () => {
    try { await finish(); }
    catch (error) {
      screen = error.status === 409 ? 'other-account' : 'failed';
      render();
      throw error;
    }
  });
  if (document.prerendering) document.addEventListener('prerenderingchange', openLink, { once: true });
  else void openLink();
}
if (fromLink && !linkCode) showMessage('form-error', 'Open the full link from your email, or request a new one.');
