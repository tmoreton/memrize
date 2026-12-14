import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const markup = await readFile(new URL('../public/landing.html', import.meta.url), 'utf8');
const source = await readFile(new URL('../public/memory-demo.js', import.meta.url), 'utf8');

test('the browser demo recalls the selected note, keeps its replacement separate and resets', () => {
  const document = { getElementById: id => nodes[id] };
  const nodes = Object.fromEntries([...markup.matchAll(/\bid="([^"]+)"/gu)].map(([, id]) => [id, {
    id, listeners: {}, firstChild: {},
    addEventListener(name, callback) { this.listeners[name] = callback; },
    setAttribute(name, value) { this[name] = String(value); },
    focus() { document.activeElement = this; },
  }]));
  const dialog = nodes['memory-demo'];
  const trigger = nodes['try-demo'];
  const element = name => nodes['demo-' + name];
  const click = name => element(name).listeners.click();
  const samples = [...markup.matchAll(/name="callsign" value="([^"]+)"/gu)].map(([, value]) => ({ value }));
  const previous = {};
  element('pick').querySelector = selector => selector === 'input' ? samples[0] : samples.find(sample => sample.checked);
  element('history').querySelector = () => previous;
  dialog.querySelector = selector => nodes[selector.slice(1)];
  dialog.querySelectorAll = () => [];
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; dialog.listeners.close(); };
  const location = new URL('https://example.test/welcome?ref=sample#demo');
  const history = { replaceState(_, __, path) { location.href = new URL(path, location).href; } };
  // No fetch, storage or workspace APIs are available to the simulation.
  runInNewContext(source, { document, location, history, window: new EventTarget() });
  assert.ok(dialog.open && samples[0].checked);
  assert.equal(document.activeElement, element('title'));
  samples[0].checked = false;
  samples[1].checked = true;
  click('next');
  assert.match(element('receipt').textContent, /Claude Code saved Amber Kite/u);
  click('next');
  assert.equal(element('answer').textContent, 'Amber Kite');
  assert.match(element('receipt').textContent, /Simulated receipt.*Codex.*Juniper/u);
  click('next');
  assert.equal(element('answer').textContent, 'Ivory Harbor');
  click('next');
  assert.equal(element('answer').textContent, 'Silver Pine');
  assert.equal(previous.textContent, 'Ivory Harbor');
  assert.equal(element('history').hidden, false);
  assert.ok(element('next').hidden && !element('connect').hidden && !element('benchmark').hidden);
  click('juniper');
  assert.equal(element('answer').textContent, 'Amber Kite');
  assert.equal(element('history').hidden, true);
  click('harbor');
  assert.equal(element('answer').textContent, 'Silver Pine');
  click('reset');
  assert.ok(element('chat').hidden && samples[0].checked);
  click('close');
  assert.equal(location.href, 'https://example.test/welcome?ref=sample');
  trigger.listeners.click({ preventDefault() {} });
  click('next');
  click('next');
  assert.equal(element('answer').textContent, 'Copper Finch');
  click('next');
  assert.equal(element('answer').textContent, 'Ivory Harbor');
});
