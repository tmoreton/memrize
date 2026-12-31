import { sameCaption, titleFromBody } from './memory-text.js';
import { bindProfileDraft } from './automatic-memory.js';
import { chatgptPrompt, modelDisclosure, promptControl } from './setup.js';
import { registerMemoryTools } from './site-tools.js';

const el = id => document.getElementById(id);
const context = document.modelContext ?? navigator.modelContext;
let profiles = [], sharing, selected, pending, capture, email, model;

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
  el('intro').textContent = [location.host, email].filter(Boolean).join(' · ');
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
  const access = el('access').selectedOptions[0].textContent;
  const controller = new AbortController();
  sharing = controller;
  try {
    const search = await registerMemoryTools(context, { workspace: location.origin, profile, allowDrafts, autoSave,
      modelAutoSave: !!model && autoSave, api, signal: controller.signal, onPause: () => {
        el('intro').textContent = profile.name + ' · Automatic saves paused in this tab';
        el('status').textContent = 'You can still look up memories. Stop sharing and share again to resume automatic saves.';
      }, onCapture: (outcome, statement) => {
      el('feedback').textContent = ({
        pending: 'Submitted for automatic processing.',
        skipped: 'Skipped. No memory was saved.',
        duplicate: 'Already saved. No new memory was added.',
      })[outcome.status] ?? '';
      if (!['saved', 'conflict'].includes(outcome.status)) {
        if (capture?.status === 'saved') el('capture-status').textContent = 'Previous save · ' + capture.statement;
        return;
      }
      capture = { ...outcome, statement };
      const saved = outcome.status === 'saved';
      el('capture-status').textContent = saved ? 'Saved to ' + profile.name + ' · ' + statement : 'An existing memory differs. It was left unchanged.';
      el('undo').hidden = !saved;
      el('review-conflict').hidden = saved;
      el('capture-actions').hidden = false;
    }, review: value => {
      if (pending) throw new Error('Review or discard the current draft first.');
      pending = value;
      el('body').value = value.body;
      el('draft').hidden = false;
    } });
    await search({ query: 'memrize setup verification' });
    controller.signal.throwIfAborted();
    selected = profile;
    el('share').hidden = true;
    el('connected').hidden = false;
    el('heading').textContent = 'ChatGPT connected';
    el('intro').textContent = [profile.name, access, 'This tab only'].join(' · ');
    el('status').textContent = 'Lookup verified. Sharing ends when you stop, reload or close this tab.';
    el('heading').focus();
    error();
  } catch (err) { if (sharing === controller) { reset(); error(err.message); } }
});

el('undo').addEventListener('click', async () => {
  const item = capture;
  if (!selected || item?.status !== 'saved') return;
  try {
    if (item.receipt) await api('/profiles/' + selected.id + '/auto-save/' + item.id + '/undo', 'POST', { receipt: item.receipt });
    else await api('/profiles/' + selected.id + '/organizer', 'POST', { action: 'undo', id: item.id });
    if (capture === item) { capture = null; el('capture-actions').hidden = true; }
    el('feedback').textContent = 'Save undone.';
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
    ({ user: { email } } = await api('/session'));
    ({ profiles } = await api('/profiles?capture=1'));
    const config = await api('/config');
    model = config.capture && config.captureModel;
    const disclosure = el('model-disclosure');
    if (model) disclosure.textContent = modelDisclosure(model);
    el('profile').replaceChildren(...profiles.map(p => new Option(p.name, p.id)));
    const access = el('access');
    const update = () => { disclosure.hidden = !model || access.value !== 'auto'; };
    const draft = bindProfileDraft(profiles, el('profile'), enabled => ({ access: enabled ? 'auto' : 'read' }), choice => {
      access.value = choice.access;
      update();
    });
    access.addEventListener('change', () => {
      draft().access = access.value;
      update();
    });
    reset();
  } catch (err) { if (el('signin').hidden) error(err.message); }
}
void initialize();
