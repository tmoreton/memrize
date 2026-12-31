// Real browser, synthetic owner and loopback-only workspace. No live model calls.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { approveCapture, ownerCapture } from '../src/capture.js';
import { organizer, runConsolidation } from '../src/consolidation.js';
import { createApp } from '../src/http.js';
import { captureStatement } from '../src/organizer-inbox.js';
import { saveRequest } from '../src/save-receipts.js';
import { digest, token } from '../src/security.js';
import { LocalSkills } from '../src/skills.js';
import { Store } from '../src/store.js';
import { allThreads } from '../public/capture-scope.js';

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function workspace(t, width) {
  const directory = await mkdtemp(join(tmpdir(), 'memrize-browser-'));
  const store = new Store(':memory:');
  store.skills = new LocalSkills(join(directory, 'skills'));
  const now = Date.now(), until = now + 900000;
  const session = token();
  store.initialInvite('dashboard@example.test', 'fixture', now, until);
  const user = store.acceptInvite('fixture', 'hash', digest(session), now, until);
  const [work, personal] = store.profiles(user.id);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const page = await browser.newPage({ viewport: { width, height: width < 600 ? 844 : 930 } });
  const errors = [];
  page.setDefaultTimeout(6500);
  page.on('pageerror', error => errors.push(error.name));
  t.after(async () => {
    await page.close();
    server.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  await page.context().addCookies([{ name: 'memory_session', value: session, url: origin }]);
  const button = name => page.getByRole('button', { name, exact: true }).click();
  const click = selector => page.locator(selector).click();
  const open = () => page.goto(origin + '/app');
  const fit = () => page.evaluate(() => [document.documentElement, document.querySelector('#dialog')]
    .every(node => node.scrollWidth <= node.clientWidth + 1));
  const key = 'mem_' + token();
  const connect = capture => approveCapture(store, { profileId: work.id, permission: 'edit',
    client: capture ? 'codex' : 'token', label: 'Orchard', modelAutoSave: true,
    hash: digest(key), capture }, now, until);
  return { store, work, personal, user, key, origin, page, open, button, click, fit, connect };
}

for (const width of [1360, 390]) {
  test('approval keeps permissions and chat scope with the selected profile at ' + width, async t => {
    const { store, work, personal, user, page, origin, open, button, fit } = await workspace(t, width);
    await open();
    await button('Other setup options');
    assert.equal(await page.locator('#dialog .prompt-control').count(), 0);
    await button('Other MCP client');
    const pick = id => page.locator('#dialog select[name=profileId]').selectOption(id);
    const check = name => page.locator('#dialog input[name=' + name + ']');
    await check('autoSave').uncheck();
    await pick(personal.id);
    assert.ok(await check('autoSave').isChecked());
    await pick(work.id);
    assert.ok(!await check('autoSave').isChecked());
    const setup = { client: 'codex', id: crypto.randomUUID(), hash: digest(token()),
      deadline: Date.now() + 300000, access: 'edit', projects: [] };
    await page.goto(origin + '/connect#agent=' + encodeURIComponent(JSON.stringify(setup)));
    const full = page.locator('input[value=full]');
    assert.ok(await full.isChecked());
    assert.ok(await fit());
    await page.locator('.capture-customize summary').click();
    await check('shareFiles').check();
    await check('includeExisting').uncheck();
    await pick(personal.id);
    assert.ok(!await check('shareFiles').isChecked());
    assert.ok(await check('includeExisting').isChecked());
    await page.getByText('Choose permissions', { exact: true }).click();
    await pick(work.id);
    assert.ok(await full.isChecked());
    assert.ok(await check('shareFiles').isChecked());
    assert.ok(!await check('includeExisting').isChecked());
    await pick(personal.id);
    assert.ok(!await full.isChecked());
    assert.equal(await page.inputValue('select[name=permission]'), 'read');
    assert.equal(store.grants(user.id).length, 0);
    await button('Approve connection');
    await page.getByText('Access approved', { exact: true }).waitFor();
    const grants = store.grants(user.id);
    assert.equal(grants.length, 1);
    assert.equal(grants[0].profileId, personal.id);
    assert.equal(grants[0].permission, 'read');
    assert.ok(!grants[0].autoSave && !grants[0].managedCapture);
    assert.ok(!(await organizer(store, work.id)).enabled);
  });

  test('project and ChatGPT approvals retain deliberate choices at ' + width, async t => {
    const { store, work, personal, user, page, origin } = await workspace(t, width);
    await organizer(store, personal.id, { action: 'settings', enabled: false, modelOnly: true, model: false, retentionDays: 7 });
    const project = { owner: user.id, profileId: work.id, project: 'Orchard', deadline: Date.now() + 300000,
      agents: ['codex', 'claude'].map(client => ({ client, id: crypto.randomUUID(), hash: digest(token()) })) };
    await page.goto(origin + '/connect#project=' + encodeURIComponent(JSON.stringify(project)));
    const profile = page.locator('#dialog select[name=profileId]');
    await page.selectOption('select[name=codex]', 'read');
    await page.uncheck('input[name=claude-auto]');
    await profile.selectOption(personal.id);
    assert.ok(!await page.isChecked('input[name=claude-auto]'));
    await page.check('input[name=claude-auto]');
    await profile.selectOption(work.id);
    assert.equal(await page.inputValue('select[name=codex]'), 'read');
    assert.ok(!await page.isChecked('input[name=claude-auto]'));
    await profile.selectOption(personal.id);
    assert.ok(await page.isChecked('input[name=claude-auto]'));

    await page.addInitScript(() => Object.defineProperty(document, 'modelContext', { value: { registerTool() {} } }));
    await page.goto(origin + '/chatgpt');
    await page.locator('#access').waitFor();
    assert.equal(await page.inputValue('#access'), 'auto');
    assert.ok(await page.isVisible('#model-disclosure'));
    await page.selectOption('#access', 'draft');
    await page.selectOption('#profile', personal.id);
    assert.equal(await page.inputValue('#access'), 'read');
    await page.selectOption('#profile', work.id);
    assert.equal(await page.inputValue('#access'), 'draft');
    assert.ok(!await page.isVisible('#model-disclosure'));
    assert.ok(!(await organizer(store, work.id)).enabled);
  });

  test('publish a skill and import and export a profile at ' + width, async t => {
    const { page, open, button, click, fit } = await workspace(t, width);
    await open();
    await click('#page-action');
    await page.selectOption('#dialog select[name=kind]', 'Skill');
    await page.fill('input[name=skillName]', 'orchard');
    await page.fill('input[name=skillDescription]', 'Check a sample orchard.');
    await page.fill('textarea[name=instructions]', 'Count the trees.');
    await button('Publish skill');
    await click('#skill-orchard');
    await page.locator('.skill-preview', { hasText: 'Count the trees.' }).waitFor();
    assert.ok(await fit());
    await click('#dialog-close');
    await click('#clear-filters');
    const transfer = async () => {
      await click('#file-menu summary');
      await click('#transfer');
    };
    await transfer();
    const picker = page.waitForEvent('filechooser');
    await click('#import');
    const note = { kind: 'Fact', title: 'Orchard size', body: 'There are 35 trees.' };
    await (await picker).setFiles({ name: 'orchard.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ format: 'memeriz.v1', memories: [note] })) });
    await click('#dialog-submit');
    await page.locator('.memory-row', { hasText: note.title }).waitFor();
    await transfer();
    await click('#json-view');
    await page.locator('#json-data', { hasText: note.title }).waitFor();
    const exported = JSON.parse(await page.locator('#json-data').textContent());
    assert.equal(exported.memories.length, 1);
    assert.equal(exported.memories[0].body, note.body);
  });

  test('same correction actions, Activity and profile settings at ' + width, async t => {
    const { store, work, key, origin, page, open, button, click, fit, connect } = await workspace(t, width);
    const grant = await connect();
    async function save(text) {
      const request = saveRequest(store, grant, crypto.randomUUID(), 'auto_save_memory', text);
      await captureStatement(store, work.id, text, grant, request);
      await runConsolidation(store, work.id, { extract: async () => [
        { message: 0, quote: text, title: text, kind: 'Fact', review: false },
      ] });
      return (await request.prior()).id;
    }
    await save('I live in Denver.');
    await new Promise(resolve => setTimeout(resolve, 5));
    const current = await save('I now live in Seattle.');
    const read = await fetch(origin + '/api/agent/memories?q=Seattle', { headers: { Authorization: 'Bearer ' + key } });
    assert.equal(read.status, 200);
    await open();
    const row = '#memory-' + current;
    for (const graph of [false, true]) {
      await click(row);
      if (graph) {
        await click('.memory-menu summary');
        await button('View graph');
        await click('.graph-root');
      }
      await page.getByText('Undo update', { exact: true }).waitFor();
      assert.ok(await fit());
      await button('Forget');
      await page.getByText('Forget both', { exact: true }).waitFor();
      await click('#dialog-close');
    }
    await click('#organizer');
    await page.locator('.activity-entry [data-note="' + current + '"]').waitFor();
    await page.locator('.organizer-recent button', { hasText: 'Undo' }).click();
    await page.getByText('Change undone.', { exact: true }).waitFor();
    assert.equal((await store.memory(work.id, current)).status, 'archived');
    await click('#dialog-close');
    await click('.profile-sync');
    await page.uncheck('input[name=enabled]');
    await button('Turn off and clear inbox');
    await page.locator('.health-heading strong', { hasText: 'Automatic memory off' }).waitFor();
    await click('#dialog-close');
    await page.locator('.profile-sync', { hasText: 'Automatic memory off' }).waitFor();
    await page.reload();
    await page.locator('.profile-sync', { hasText: 'Automatic memory off' }).waitFor();
    await click('.profile-sync');
    assert.ok(!await page.isChecked('input[name=enabled]'));
  });

  test('expired helpers, past tab shares and reconnect at ' + width, async t => {
    const { store, work, page, open, click, button, connect, fit } = await workspace(t, width);
    const device = await connect({ scope: allThreads(), projects: [], includeExisting: false, files: false });
    store.db.prepare('UPDATE grants SET expires_at=? WHERE id=?').run(Date.now() - 1, device.id);
    await open();
    await page.locator('#page-description', { hasText: 'Sync expired' }).waitFor();
    assert.equal(await page.getByText('Connect your first agent').count(), 0);
    await click('#organizer');
    await page.locator('.health-heading strong', { hasText: 'Sync expired' }).waitFor();
    await button('Reconnect');
    await page.getByText('Reconnect chat sync', { exact: true }).waitFor();
    assert.ok(await fit());
    await click('#dialog-close');
    await page.evaluate(async id => {
      const response = await fetch('/api/profiles/' + id + '/chatgpt-share', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!response.ok) throw new Error('Could not share fixture');
    }, work.id);
    await page.reload();
    await page.locator('#page-description a', { hasText: 'ChatGPT · Last shared' }).waitFor();
    assert.doesNotMatch(await page.locator('#page-description').innerText(), /1 connection|Awaiting first/u);
    await click('.profile-sync');
    await page.getByText('Reconnect chat sync', { exact: true }).waitFor();
    assert.ok(await fit());
  });

  test('keyboard undo survives the notice timeout and Activity restores after reload at ' + width, async t => {
    const { store, work, page, open, click, button, fit, connect } = await workspace(t, width);
    await connect();
    const memory = store.createMemory(work.id, { title: 'Orchard', body: 'Trees', kind: 'Fact' }, 'user', 'QA', Date.now());
    await open();
    await page.clock.install();
    await click('#memory-' + memory.id);
    await button('Forget');
    await click('#dialog-submit');
    const undo = page.locator('#notice').getByRole('button', { name: 'Undo' });
    await undo.focus();
    await page.clock.fastForward(6000);
    assert.equal(await undo.isVisible(), true);
    assert.ok(await undo.evaluate(el => el === document.activeElement));
    await page.reload();
    await click('#organizer');
    await button('Restore from Trash');
    await button('Restore');
    await page.locator('#memory-' + memory.id).waitFor();
    assert.ok(await fit());
  });

  test('device settings open in one click and keep queued processing separate at ' + width, async t => {
    const { store, user, work, page, open, click, button, connect, fit } = await workspace(t, width);
    const device = await connect({ scope: allThreads(), projects: [], includeExisting: false, files: false });
    await open();
    await click('.profile-sync');
    await button('Pause sync');
    await page.getByText('Resume sync', { exact: true }).waitFor();
    assert.ok(await fit());
    assert.ok((await ownerCapture(store, user.id, work.id, device.id)).paused);
    assert.ok((await organizer(store, work.id)).enabled);
    await click('#dialog-close');
    await page.locator('.profile-sync', { hasText: 'Chat sync paused' }).waitFor();
    await click('#organizer');
    await page.getByText(/Chat sync is paused/).waitFor();
    await click('#dialog-close');
    await click('.profile-sync');
    await button('Resume sync');
    await page.getByText('Pause sync', { exact: true }).waitFor();
    assert.ok(!(await ownerCapture(store, user.id, work.id, device.id)).paused);
  });

  test('search shows notes before files, aborts stale requests and isolates profiles at ' + width, async t => {
    const { store, work, open, page, click } = await workspace(t, width);
    for (const title of ['Orchard', 'Harbor']) {
      store.createMemory(work.id, { title, body: title + ' sample.', kind: 'Fact' }, 'user', 'QA', Date.now());
    }
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const held = '**/search?resourcesOnly=*&query=Orchard';
    await page.route(held, async route => {
      await pending;
      await route.fulfill({ json: { results: [{ kind: 'File', id: 'late', title: 'Late result' }] } });
    });
    await open();
    await page.locator('.memory-row').first().waitFor();
    const blocked = page.waitForRequest(held);
    await page.fill('#search', 'Orchard');
    await blocked;
    try {
      await page.locator('.memory-row', { hasText: 'Harbor' }).waitFor({ state: 'hidden' });
      await page.locator('.memory-row', { hasText: 'Orchard' }).waitFor();
      const cancelled = page.waitForEvent('requestfailed', r => r.url().includes('query=Orchard'));
      await page.fill('#search', 'Harbor');
      await page.locator('.memory-row', { hasText: 'Harbor' }).waitFor();
      release();
      await cancelled;
      assert.equal(await page.locator('.memory-row', { hasText: 'Late result' }).count(), 0);
    } finally { release(); }
    if (await page.isVisible('#menu-toggle')) await click('#menu-toggle');
    await page.locator('#profiles button').last().click();
    await page.locator('#memory-list .empty').waitFor();
    assert.equal(await page.inputValue('#search'), '');
    assert.equal(await page.locator('.memory-row').count(), 0);
  });
}
