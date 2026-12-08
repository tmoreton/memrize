import { projectRequest, pairingRequest } from './setup.js';

const el = id => document.getElementById(id);
const pendingKey = 'memrize-email-request';
const signedInKey = 'memrize-email-completed';
const fromLink = location.pathname === '/email-link';
const raw = location.hash;
if (projectRequest(raw) || pairingRequest(raw)) sessionStorage.setItem('memeriz-pair', raw);
let linkCode = fromLink && /^#code=[0-9]{6,8}$/u.test(raw) ? raw.slice(6) : '';
if (raw) history.replaceState(null, '', location.pathname);
let pending;
try {
  pending = JSON.parse(localStorage.getItem(pendingKey));
  if (!(pending?.expires > Date.now())) pending = null;
} catch { pending = null; }
let address = pending?.email || '';
let screen = linkCode ? 'confirm' : pending ? 'waiting' : 'request';
let busy = false;
el('email').value = address;

function showMessage(id, text = '') {
  el(id).textContent = text;
  el(id).hidden = !text;
}
function render(focus = false) {
  const waiting = screen === 'waiting';
  const manual = screen === 'code';
  const confirm = screen === 'confirm';
  const request = screen === 'request';
  el('heading').textContent = waiting || manual ? 'Check your email' : confirm ? 'Open your workspace' : 'Continue with email';
  el('intro').textContent = waiting || manual ? 'We sent a sign-in link to ' + address + '. It’s good for 15 minutes.'
    : confirm ? 'Confirm the address where you received this link.' : 'We’ll email you a link to open your workspace.';
  el('email-field').hidden = el('email').disabled = !(request || confirm);
  el('code-field').hidden = el('code').disabled = !manual;
  el('code').required = manual;
  el('submit').hidden = waiting;
  el('submit').textContent = request ? 'Email me a link' : 'Open workspace';
  el('enter-code').hidden = !waiting;
  el('resend').hidden = !(waiting || manual);
  el('change').hidden = request;
  el('account-form').hidden = false;
  if (focus) (manual ? el('code') : waiting ? el('heading') : el('email')).focus();
}
async function api(path, body) {
  const response = await fetch('/api/auth/email/' + path, { method: 'POST', credentials: 'same-origin', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || 'Something went wrong. Please try again.');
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
  try { localStorage.setItem(pendingKey, JSON.stringify({ email, expires: Date.now() + 900_000 })); } catch {}
  screen = 'waiting';
  render(true);
  if (resend) showMessage('status', 'Use your most recent email. You can request one new link per minute.');
}
el('account-form').addEventListener('submit', event => {
  event.preventDefault();
  void run(async () => {
    if (screen === 'request') return requestLink();
    if (screen === 'waiting') return;
    const email = (screen === 'confirm' ? el('email').value : address).trim().toLowerCase();
    await api('finish', { email, code: screen === 'confirm' ? linkCode : el('code').value.trim() });
    linkCode = '';
    try {
      localStorage.removeItem(pendingKey);
      localStorage.setItem(signedInKey, JSON.stringify({ email, time: Date.now() }));
      localStorage.removeItem(signedInKey);
    } catch {}
    location.replace('/app');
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
if (fromLink && !linkCode) showMessage('form-error', 'Open the full link from your email, or request a new one.');
