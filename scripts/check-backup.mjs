import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createBackup, inspectBackup } from '../public/backup.js';

// Only use the empty Personal profile of check-hosted's disposable account.
export async function checkBackup({ api, profile, cleanup }) {
  const source = '/profiles/' + profile.id;
  const snapshot = async path => {
    const { items: memories, next } = await api(path + '/export');
    const { files, conversations, skills } = await api(path + '/backup', 'POST', { action: 'inventory' });
    assert.equal(next, null);
    assert.equal(skills.length, 0);
    return { memories, files, conversations };
  };
  assert.deepEqual(await snapshot(source), { memories: [], files: [], conversations: [] });
  const { profiles } = await api('/profiles');
  const name = 'Backup check ' + randomUUID().slice(0, 8);
  assert.ok(!profiles.some(row => row.name === name));
  const pending = new Set();
  let complete = false;
  async function removeRecords() {
    if (complete) return;
    // Re-read in case a transport failure interrupted the restore after begin.
    const target = (await api('/profiles')).profiles.find(row => row.name === name);
    if (target && profiles.every(previous => previous.id !== target.id)) {
      const path = '/profiles/' + target.id;
      const { memories, files, conversations } = await snapshot(path);
      for (const id of conversations) pending.add(path + '/conversations/' + id);
      for (const file of files) pending.add(path + '/files/' + file.id);
      for (const note of memories) pending.add(path + '/memories/' + note.id);
    }
    for (const path of pending) {
      await api(path, 'DELETE');
      pending.delete(path);
    }
    complete = true;
  }
  cleanup.push(removeRecords);
  async function save(collection, input, field) {
    const record = (await api(source + '/' + collection, 'POST', input))[field];
    pending.add(source + '/' + collection + '/' + record.id);
    return record;
  }

  const input = { kind: 'Workflow', title: 'Backup check', body: 'Review the draft.' };
  const note = await save('memories', input, 'memory');
  const prior = await save('memories', { ...input, title: 'Draft', body: 'Prepare the report.' }, 'memory');
  const path = source + '/memories/' + note.id;
  await api(path, 'PATCH', { ...input, body: 'Review the final report.', version: 1 });
  await api(path + '/related', 'POST', { action: 'status', status: 'pinned' });
  await api(path + '/related', 'POST', { action: 'link', type: 'supersedes', from: note.id, to: prior.id });
  const data = text => Buffer.from(text).toString('base64');
  const report = { name: 'backup.txt', memoryIds: [note.id] };
  const file = await save('files', { ...report, data: data('draft') }, 'file');
  await api(source + '/files', 'POST', { ...report, id: file.id, version: 1, data: data('approved') });
  await save('conversations', { title: 'Review', messages: [
    { role: 'user', text: 'Review this draft.', files: [{ id: file.id, version: 1, role: 'referenced' }] },
    { role: 'assistant', text: 'Approved.', memoryIds: [note.id], files: [{ id: file.id, version: 2, role: 'generated' }] },
  ] }, 'conversation');
  const archive = await createBackup(api, profile);
  const preview = await inspectBackup(api, profile, archive);
  assert.deepEqual(preview.counts, { memories: 2, versions: 3, links: 1, files: 1, revisions: 2, bytes: 13,
    conversations: 1, messages: 2, skills: 0 });
  assert.equal((await api('/profiles')).profiles.length, profiles.length);
  const restored = await preview.restore(name);
  assert.ok(profiles.every(row => row.id !== restored.id));
  const destination = '/profiles/' + restored.id;
  const { memories, files, conversations } = await snapshot(destination);
  const current = memories.find(m => m.status === 'pinned');
  const old = memories.find(m => m.status === 'superseded');
  assert.notEqual(current.id, note.id);
  assert.deepEqual(old.links, [{ type: 'supersedes', from: current.id, to: old.id }]);
  assert.deepEqual(await api(destination + '/memories/' + current.id + '/history'), await api(path + '/history'));
  const saved = destination + '/files/' + files[0].id;
  assert.equal((await api(saved + '/1')).data, data('draft'));
  assert.equal((await api(saved + '/2')).data, data('approved'));
  assert.deepEqual((await api(saved)).file.memoryIds, [current.id]);
  const { conversation } = await api(destination + '/conversations/' + conversations[0]);
  assert.deepEqual(conversation.messages[1].memoryIds, [current.id]);
  assert.deepEqual(conversation.messages.map(m => m.files[0].id), [files[0].id, files[0].id]);
  assert.deepEqual(conversation.messages.map(m => m.files[0].version), [1, 2]);
  await removeRecords();
  for (const root of [source, destination]) assert.deepEqual(await snapshot(root), { memories: [], files: [], conversations: [] });
  console.log('Verified portable backup, dry run, isolated restore, history, graph, file revisions, message references and cleanup.');
}
