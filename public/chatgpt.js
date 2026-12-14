import { sameCaption, titleFromBody } from './memory-text.js';
import { chatgptPrompt, promptControl } from './setup.js';
import { registerMemoryTools } from './site-tools.js';

const el = id => document.getElementById(id);
const context = document.modelContext ?? navigator.modelContext;
let profiles = [], sharing, selected, pending, capture;

async function api(path, method = 'GET', data) {
  const response = await fetch('/api' + path, { method, credentials: 'same-origin', cache: 'no-store',
    headers: { 'X-Memrize-Client': 'chatgpt', ...(data && { 'Content-Type': 'application/json' }) },
    ...(data && { body: JSON.stringify(data) }) });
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
  sharing = selected = capture = null;
  el('capture-actions').hidden = true;
  discard();
  el('connected').hidden = true;
  el('share').hidden = !profiles.length;
  el('heading').textContent = 'Connect ChatGPT';
  el('intro').textContent = 'Choose a profile to share in this tab.';
  el('status').textContent = '';
  el('feedback').textContent = '';
  error();
}

el('login').addEventListener('click', () => sessionStorage.setItem('memrize-open-chatgpt', '1'));
el('discard').addEventListener('click', () => { discard(); if (capture?.status === 'conflict') el('review-conflict').hidden = false; });
el('stop').addEventListener('click', () => location.reload());
window.addEventListener('pagehide', reset);
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

el('share').addEventListener('submit', async event => {
  event.preventDefault();
  if (sharing) return;
  const profile = profiles.find(p => p.id === el('profile').value);
  if (!profile) return;
  const autoSave = el('access').value === 'auto';
  const allowDrafts = autoSave || el('access').value === 'draft';
  const controller = new AbortController();
  sharing = controller;
  try {
    await registerMemoryTools(context, { workspace: location.origin, profile, allowDrafts, autoSave, api, signal: controller.signal, onCapture: (outcome, statement) => {
      if (outcome.status === 'pending') el('status').textContent = 'Waiting for the memory organizer in ' + profile.name + '.';
      if (!['saved', 'conflict'].includes(outcome.status)) return;
      capture = { ...outcome, statement };
      const saved = outcome.status === 'saved';
      el('capture-status').textContent = saved ? 'Saved to ' + profile.name + ' · ' + statement : 'A saved memory differs. Review it before replacing it.';
      el('undo').hidden = !saved;
      el('review-conflict').hidden = saved;
      el('capture-actions').hidden = false;
    }, review: value => {
      if (pending) throw new Error('Review or discard the current draft first.');
      pending = value;
      el('body').value = value.body;
      el('draft').hidden = false;
    } });
    controller.signal.throwIfAborted();
    selected = profile;
    el('share').hidden = true;
    el('connected').hidden = false;
    el('heading').textContent = 'ChatGPT connected';
    el('intro').textContent = [profile.name, autoSave ? 'Auto-save on' : allowDrafts ? 'Review changes' : 'Read only', 'Shared in this tab'].join(' · ');
    el('status').textContent = 'Keep this tab open.';
    el('heading').focus();
    error();
  } catch (err) { if (sharing === controller) { reset(); error(err.message); } }
});

el('undo').addEventListener('click', async () => {
  const item = capture;
  if (!selected || !item?.receipt) return;
  try {
    await api('/profiles/' + selected.id + '/auto-save/' + item.id + '/undo', 'POST', { receipt: item.receipt });
    if (capture === item) { capture = null; el('capture-actions').hidden = true; }
    el('feedback').textContent = 'Auto-save undone.';
    error();
  } catch (err) { error(err.message); }
});
el('review-conflict').addEventListener('click', async () => {
  const item = capture;
  if (!item || !selected) return;
  try {
    if (pending) throw new Error('Save or discard your current draft first.');
    const { memory } = await api('/profiles/' + selected.id + '/memories/' + item.id);
    if (item !== capture || !sharing || pending) return;
    pending = { previous: memory, kind: memory.kind };
    el('capture-status').textContent = 'Existing memory: ' + memory.body;
    el('body').value = item.statement;
    el('draft').hidden = false;
    el('review-conflict').hidden = true;
  } catch (err) { error(err.message); }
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
    if (previous?.id === capture?.id && previous) { capture = null; el('capture-actions').hidden = true; }
    discard();
    el('feedback').textContent = 'Memory saved in ' + selected.name + '. ChatGPT can now find it.';
    error();
  } catch (err) { error(err.message); }
  finally { button.disabled = false; }
});

async function initialize() {
  if (typeof context?.registerTool !== 'function') {
    el('heading').textContent = 'Use memories in ChatGPT';
    el('intro').hidden = true;
    el('copy-prompt').append(promptControl(chatgptPrompt(location.origin), { label: 'Copy ChatGPT prompt' }));
    el('alternative').hidden = false;
    return;
  }
  try {
    el('status').textContent = 'Opening setup…';
    ({ profiles } = await api('/profiles'));
    el('profile').replaceChildren(...profiles.map(p => new Option(p.name, p.id)));
    reset();
  } catch (err) { if (el('signin').hidden) error(err.message); }
}
void initialize();
