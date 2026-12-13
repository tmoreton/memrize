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

export function dialog({ title, description = '', controls = [], extra = [], action = 'Save', danger = false, submit }) {
  const modal = $('#dialog');
  activeDialog?.cleanup?.();
  activeDialog = { submit };
  $('#dialog-title').textContent = title;
  $('#dialog-description').textContent = description;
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
  if (!modal.open) {
    modal.dataset.returnRow = document.activeElement.closest('.memory-row, .map-node')?.id ?? '';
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

for (const key of ['#dialog-close', '#dialog-cancel']) $(key).addEventListener('click', () => $('#dialog').close());
$('#dialog').addEventListener('close', () => {
  if ($('#dialog').open) return;
  activeDialog?.cleanup?.();
  activeDialog = null;
  $('#dialog-content').replaceChildren();
  $('#dialog-extra').replaceChildren();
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
