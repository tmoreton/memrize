// Shared controls for the workspace and its dialogs. Only the current dialog
// owns its submit handler, cleanup callback and pending async work.
export const $ = selector => document.querySelector(selector);
export let activeDialog;
export const dateShort = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
export const dateLong = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'class') node.className = value;
    else if (key === 'click') node.addEventListener('click', value);
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

export function button(label, click, style = 'secondary', attributes = {}) {
  return element('button', { type: 'button', class: `button ${style}`, click, ...attributes }, label);
}

// Use the same 20px line icons as the workspace navigation.
const paths = {
  back: 'M16 10H4m6-6-6 6 6 6',
  copy: 'M7 7h10v10H7zM13 4V3H3v10h1',
  edit: 'M4 12 14 2l4 4L8 16l-5 1zM12 4l4 4',
  trash: 'M3 5h14M7 5V2h6v3M5 5l1 12h8l1-12M8.5 8v6m3-6v6',
  more: 'M4 10h.1M10 10h.1M16 10h.1',
  history: 'M3 4v5h5M3.2 9A7 7 0 1 1 5 15M10 6v4l3 2',
  recall: 'M12 3h5v5M17 3l-7 7M8 4H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-4',
  graph: 'M6 12l3-7m3 0 3 7M7 14h6M13 4.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M7.5 14.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M17.5 14.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  link: 'M8 12l4-4M6 8l-2 2a4 4 0 0 0 6 6l2-2M8 6l2-2a4 4 0 0 1 6 6l-2 2',
  check: 'M3 10l5 5 9-10',
};

export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('class', 'control-icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  if (name === 'more') path.setAttribute('stroke-width', 3);
  svg.append(path);
  return svg;
}

export function options(values) {
  return values.map(([value, label]) => element('option', { value }, label));
}

export function field(label, input) {
  const id = input.id || 'field-' + crypto.randomUUID();
  input.id = id;
  return element('div', { class: 'dialog-field' }, element('label', { for: id }, label), input);
}

export function input(name, value = '', attrs = {}) {
  const node = element('input', { name, type: 'text', required: '', ...attrs });
  node.value = value;
  return node;
}

export function select(name, values, value) {
  const node = element('select', { name, required: '' }, ...options(values));
  if (value) node.value = value;
  return node;
}

export function dialog({ title, description = '', controls = [], extra = [], action = 'Save', danger = false, submit, cancel, dismiss = true }) {
  const modal = $('#dialog');
  activeDialog?.cleanup?.();
  activeDialog = { submit, cancel, returnTo: modal.open && activeDialog?.returnTo };
  $('#dialog-title').textContent = title;
  $('#dialog-description').replaceChildren(description);
  $('#dialog-description').hidden = !description;
  $('#dialog-content').replaceChildren(...controls);
  $('#dialog-extra').replaceChildren(...extra);
  $('#dialog-error').hidden = true;
  const confirm = $('#dialog-submit');
  confirm.textContent = action;
  confirm.className = `button ${danger ? 'danger' : 'primary'}`;
  confirm.disabled = false;
  confirm.hidden = !submit;
  $('#dialog-cancel').textContent = submit ? 'Cancel' : 'Done';
  $('#dialog .dialog-actions').hidden = !submit && !dismiss;
  $('#dialog .dialog-footer').hidden = !submit && !dismiss && !extra.length;
  if (!modal.open) {
    modal.dataset.returnRow = document.activeElement.closest('.memory-list button, .map-node')?.id ?? '';
    modal.showModal();
  }
  const fields = document.querySelectorAll('#dialog-content :is(input, textarea, select):not([readonly], :disabled)');
  const firstField = $('#dialog-content .prompt-control button') ?? [...fields].find(control => control.getClientRects().length);
  modal.scrollTop = 0;
  (firstField ?? $('#dialog-title')).focus();
}

export function copyField(label, value, multiline = false, action = 'Copy') {
  const attrs = { readonly: '', autocomplete: 'off', spellcheck: 'false' };
  const text = multiline ? element('textarea', attrs) : input(label, value, attrs);
  text.value = value;
  const copy = button(action, async () => {
    try {
      await navigator.clipboard.writeText(value);
      copy.textContent = 'Copied';
    } catch {
      text.focus();
      text.select();
      copy.textContent = 'Use your device’s Copy command';
    }
  }, action === 'Copy' ? 'secondary' : 'primary', { 'aria-label': action === 'Copy' ? `Copy ${label}` : action });
  const fieldId = `copy-${crypto.randomUUID()}`;
  return element('div', { class: 'dialog-field' }, element('label', { for: fieldId }, label),
    element('div', { class: 'copy-field' }, Object.assign(text, { id: fieldId }), copy));
}

export function downloadJSON(filename, data) {
  downloadFile(filename, JSON.stringify(data, null, 2), 'application/json');
}

export function downloadFile(filename, content, type) {
  const file = new Blob([content], { type });
  const url = URL.createObjectURL(file);
  const link = element('a', { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

$('#dialog-close').addEventListener('click', () => $('#dialog').close());
$('#dialog-cancel').addEventListener('click', () => {
  if (activeDialog?.cancel && !$('#dialog-submit').disabled) activeDialog.cancel();
  else $('#dialog').close();
});
$('#dialog').addEventListener('close', () => {
  if ($('#dialog').open) return;
  activeDialog?.cleanup?.();
  const returnTo = activeDialog?.returnTo;
  activeDialog = null;
  $('#dialog-description').replaceChildren();
  $('#dialog-content').replaceChildren();
  $('#dialog-extra').replaceChildren();
  if (returnTo && !$('#workspace').hidden) return void returnTo();
  if (document.activeElement === document.body && !$('#workspace').hidden) {
    (document.getElementById($('#dialog').dataset.returnRow) ?? $('#page-title')).focus({ preventScroll: true });
  }
});
$('#dialog-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = activeDialog;
  if (!form?.submit || $('#dialog-submit').disabled) return;
  $('#dialog-submit').disabled = true;
  $('#dialog-error').hidden = true;
  try {
    await form.submit(Object.fromEntries(new FormData(event.currentTarget)));
    if (activeDialog === form) $('#dialog').close();
  } catch (error) {
    if (activeDialog === form) {
      $('#dialog-error').textContent = error.message;
      $('#dialog-error').hidden = false;
    }
  } finally {
    if (activeDialog === form) $('#dialog-submit').disabled = false;
  }
});

export function empty(title, text) {
  return element('div', { class: 'empty' }, element('strong', {}, title), element('p', {}, text));
}
