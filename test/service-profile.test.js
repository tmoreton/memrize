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

test('services start read-only, default writable access to capture and reset for each profile', async () => {
  const profiles = [{ id: 'one', name: 'First' }, { id: 'two', name: 'Second', captureDefault: false }];
  const app = { remote: true, profileId: 'one', profiles };
  const grants = [];
  const api = async (path, method, data) => {
    grants.push(data);
    return { connection: { ...data, id: 'example-12345678' }, setup: {}, key: 'fixture' };
  };
  agentConnections({ app, api, openConnections() {} }).create();
  change(field('client'), 'service');
  assert.equal(field('permission').value, 'read');
  assert.equal(field('autoSave').checked, false);
  change(field('permission'), 'write');
  assert.equal(field('autoSave').checked, true);
  field('autoSave').checked = false;
  field('autoSave').dispatchEvent(new Event('change'));
  change(field('permission'), 'edit');
  assert.equal(field('autoSave').checked, false);
  field('label').value = 'First service';
  change(field('profileId'), 'two');
  assert.equal(field('permission').value, 'read');
  assert.equal(field('autoSave').checked, false);
  assert.equal(field('label').value, '');
  change(field('permission'), 'write');
  assert.equal(field('autoSave').checked, false);
  change(field('permission'), 'read');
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

test('Crew setup pins the profile and keeps the secret out of the page and command', async t => {
  const { crewAvailable, crewSetup, bindingCommand } = await import('../public/crew-setup.js');
  const app = { remote: true, profiles: [{ id: crypto.randomUUID(), name: 'First' },
    { id: crypto.randomUUID(), name: 'Second' }] };
  app.profileId = app.profiles[0].id;
  const profileId = app.profiles[1].id, id = crypto.randomUUID(), key = 'synthetic-only';
  const origin = 'https://memrize.ai';
  globalThis.location = { origin: 'https://example.test' };
  t.after(() => { delete globalThis.location; });
  assert.equal(crewAvailable(app), false);
  globalThis.location.origin = origin;
  assert.equal(crewAvailable({ remote: false }), false);
  const created = [], requests = [];
  const api = async (path, method, data) => {
    requests.push({ path, method, data });
    return { connection: { ...data, id }, key, setup: { url: origin + '/mcp', tokenEndpoint: origin + '/oauth/token' } };
  };
  const { connect, link } = crewSetup({ app, api, openConnections() {}, startMemoryTest: grant => created.push(grant) });
  connect();
  const controls = () => elements.get('#dialog-content').children;
  assert.ok(controls().some(node => node.href === '/download/memrize-kiro-crew.zip'));
  elements.get('#dialog-extra').children.find(node => node.children.includes('Use a file instead')).dispatchEvent(new Event('click'));
  await assert.rejects(ui.activeDialog.submit({ profileId: crypto.randomUUID() }), /available profile/u);
  await ui.activeDialog.submit({ profileId, permission: 'edit', autoSave: 'on', member: 'private' });
  const data = { profileId, client: 'kiro', authentication: 'client_credentials', permission: 'read', autoSave: false, label: 'Kiro Crew' };
  assert.deepEqual(requests, [{ path: '/remote-connections', method: 'POST', data }]);
  assert.equal(elements.get('#dialog-submit').disabled, true);
  const values = { member: 'atlas', store: 'atlas-store' };
  await assert.rejects(async () => ui.activeDialog.submit(values), /Save your connection/u);
  assert.equal(JSON.stringify(controls()).includes(key), false);
  const grant = { ...data, id };
  link(grant);
  assert.ok(!controls().some(node => node.children.includes('Save private connection file')));
  for (const bad of ['default', 'conformance', 'x;pwd', '$(pwd)', '-q', 'x\n', '*', '../atlas', 'x'.repeat(81)]) {
    assert.throws(() => bindingCommand(grant, { ...values, store: bad }));
    assert.throws(() => bindingCommand(grant, { ...values, member: bad }));
  }
  assert.throws(() => bindingCommand({ ...grant, profileId: '$(pwd)' }, values));
  assert.throws(() => bindingCommand({ ...grant, id: '../name' }, values));
  ui.activeDialog.submit(values);
  const command = bindingCommand(grant, values);
  assert.ok(command.includes('--member atlas --store atlas-store --profile-id ' + profileId));
  assert.ok(command.includes('/Downloads/memrize-' + id + '.json'));
  assert.ok(!command.includes(key) && !command.includes(app.profileId));
  elements.get('#dialog-extra').children.find(node => node.children.includes('Test memory')).dispatchEvent(new Event('click'));
  assert.deepEqual(created, [grant]);
  const { crewRequest } = await import('../public/setup.js');
  const hash = 'a'.repeat(64), deadline = Date.now() + 600000;
  const fragment = '#crew=' + [id, hash, deadline].join('.');
  assert.equal(crewRequest(fragment + '.extra'), null);
  const pairing = crewRequest(fragment);
  assert.deepEqual(pairing, { id, hash, deadline });
  let done = false;
  crewSetup({ app, api }).approve(pairing, () => { done = true; });
  assert.equal(elements.get('#dialog-submit').textContent, 'Approve read-only access');
  await ui.activeDialog.submit({ profileId, permission: 'write' });
  assert.equal(done, true);
  assert.deepEqual(requests.at(-1), { path: '/crew-setup/approve', method: 'POST', data: { ...pairing, profileId } });
});
