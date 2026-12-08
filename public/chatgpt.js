import { sameCaption, titleFromBody } from './memory-text.js';
import { chatgptPrompt, promptControl } from './setup.js';
import { registerMemoryTools } from './site-tools.js';

const el = id => document.getElementById(id);
const context = document.modelContext ?? navigator.modelContext;
let profiles = [], sharing, selected, pending;

async function api(path, method = 'GET', data) {
  const response = await fetch('/api' + path, { method, credentials: 'same-origin', cache: 'no-store',
    ...(data && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }) });
  if (response.status === 401) {
    reset();
    el('share').hidden = true;
    el('signin').hidden = false;
    el('status').textContent = 'Sign in here to choose a profile.';
    throw new Error('Your workspace session needs a sign-in.');
  }
  const reply = await response.json();
  if (!response.ok) throw new Error(reply.error || 'The workspace could not complete the request.');
  return reply;
}

function error(message = '') {
  el('form-error').textContent = message;
  el('form-error').hidden = !message;
}

function discard() {
  pending = null;
  el('body').value = '';
  el('draft').hidden = true;
}

function reset() {
  sharing?.abort();
  sharing = selected = null;
  discard();
  el('connected').hidden = true;
  el('share').hidden = !profiles.length;
  el('status').textContent = 'Choose the profile ChatGPT can use while this tab is open.';
  error();
}

el('login').addEventListener('click', () => sessionStorage.setItem('memrize-open-chatgpt', '1'));
el('discard').addEventListener('click', discard);
el('stop').addEventListener('click', () => location.reload());
window.addEventListener('pagehide', reset);
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

el('share').addEventListener('submit', async event => {
  event.preventDefault();
  if (sharing) return;
  const profile = profiles.find(p => p.id === el('profile').value);
  if (!profile) return;
  const allowDrafts = el('access').value === 'draft';
  const controller = new AbortController();
  sharing = controller;
  try {
    await registerMemoryTools(context, { profile, allowDrafts, api, signal: controller.signal, review: value => {
      if (pending) throw new Error('Review or discard the current draft first.');
      pending = value;
      el('body').value = value.body;
      el('draft').hidden = false;
    } });
    controller.signal.throwIfAborted();
    selected = profile;
    el('share').hidden = true;
    el('connected').hidden = false;
    el('status').textContent = 'Sharing ' + profile.name + (allowDrafts ? ' for reading and reviewed changes.' : ' for reading.') + ' Keep this tab open. Ask ChatGPT which memrize.ai profile is connected.';
    error();
  } catch (err) { reset(); error(err.message); }
});

el('draft').addEventListener('submit', async event => {
  event.preventDefault();
  if (!pending || !selected) return;
  const button = el('draft').querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  try {
    const body = el('body').value.trim();
    if (!body) throw new Error('Enter a memory to save.');
    const { previous, kind } = pending;
    const title = previous && !sameCaption(previous.title, titleFromBody(previous.body)) ? previous.title : titleFromBody(body);
    const path = '/profiles/' + selected.id + '/memories';
    await api(previous ? path + '/' + previous.id : path, previous ? 'PATCH' : 'POST',
      { title, body, kind, ...(previous && { version: previous.version }) });
    discard();
    el('status').textContent = 'Memory saved in ' + selected.name + '. ChatGPT can now find it.';
    error();
  } catch (err) { error(err.message); }
  finally { button.disabled = false; }
});

async function initialize() {
  el('copy-prompt').append(promptControl(chatgptPrompt(location.origin), { label: 'Copy ChatGPT prompt' }));
  if (typeof context?.registerTool !== 'function') {
    el('status').textContent = 'Paste this prompt into ChatGPT Work on desktop. It opens this page in the built-in browser. If needed, enable Site tools in Browser settings.';
    el('alternative').hidden = false;
    return;
  }
  try {
    ({ profiles } = await api('/profiles'));
    el('profile').replaceChildren(...profiles.map(p => new Option(p.name, p.id)));
    reset();
  } catch (err) { if (el('signin').hidden) error(err.message); }
}
void initialize();
