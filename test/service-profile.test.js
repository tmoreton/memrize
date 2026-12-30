import assert from 'node:assert/strict';
import test from 'node:test';

const elements = new Map(), created = [];
function make(tag) {
  const node = Object.assign(new EventTarget(), { tag, children: [], dataset: {}, value: '',
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(k, v) { this[k] = v; }, showModal() { this.open = true; }, focus() {}, closest() { return null; },
  });
  created.push(node);
  return node;
}
globalThis.document = {
  createElement: make, activeElement: make('input'), querySelectorAll: () => [],
  querySelector(key) {
    if (key.includes('prompt-control')) return null;
    if (!elements.has(key)) elements.set(key, make(key));
    return elements.get(key);
  },
};
test.after(() => { delete globalThis.document; });
const { agentConnections } = await import('../public/connections.js');
const ui = await import('../public/ui.js');
const field = name => created.findLast(node => node.name === name);
function change(element, value) {
  element.value = value;
  element.dispatchEvent(new Event('change'));
}

test('service setup starts read-only, clears the previous label and capture, and identifies the approved profile', async () => {
  const profiles = [{ id: 'one', name: 'First' }, { id: 'two', name: 'Second' }];
  const app = { remote: true, profileId: 'one', profiles };
  const grants = [];
  const api = async (path, method, data) => {
    grants.push(data);
    return { connection: { ...data, id: 'example-12345678' }, setup: {}, key: 'fixture' };
  };
  agentConnections({ app, api, openConnections() {} }).create();
  change(field('client'), 'service');
  assert.equal(field('permission').value, 'read');
  change(field('permission'), 'write');
  assert.equal(field('autoSave').checked, false);
  field('autoSave').checked = true;
  field('autoSave').dispatchEvent(new Event('change'));
  field('label').value = 'First service';
  change(field('profileId'), 'two');
  assert.equal(field('permission').value, 'read');
  assert.equal(field('autoSave').checked, false);
  assert.equal(field('label').value, '');
  assert.equal(grants.length, 0);
  await ui.activeDialog.submit({ client: 'service', profileId: 'two', permission: 'read', label: 'Lookup' });
  assert.equal(grants.length, 1);
  assert.equal(grants[0].profileId, 'two');
  assert.equal(grants[0].autoSave, false);
  assert.equal(grants[0].authentication, 'client_credentials');
  const controls = elements.get('#dialog-content').children;
  assert.ok(controls.some(node => node.children.includes('Second · Look up memories')));
  assert.ok(controls.some(node => node.children.some(text => String(text).includes('12345678'))));
  assert.equal(elements.get('#dialog-extra').children[0].disabled, true);
});
