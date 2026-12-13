import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { applyHistory, compareHistory, planHistory, readHistoryFiles, reviewFile } from '../public/history-plan.js';

// For an unmailed synthetic account with an empty file library.
export async function checkHistory({ api, path, origin, writerId, writerToken, reader }) {
  const prefix = path + '/history-import';
  const when = '2023-01-02T12:34:56Z';
  const source = [{ uuid: randomUUID(), name: 'Harbor history check', chat_messages: [
    { uuid: 'first', sender: 'human', created_at: when, text: 'We use cobalt for the harbor lettering.',
      attachments: [{ file_name: 'harbor.txt' }] },
    { uuid: 'second', sender: 'assistant', created_at: when, text: 'Harbor lettering confirmed.' },
    { uuid: 'third', sender: 'human', created_at: when, text: 'My password is a synthetic example.' },
  ] }];
  const threads = await readHistoryFiles([new File([JSON.stringify(source)], 'conversations.json'),
    new File(['Harbor lettering sample.'], 'harbor.txt', { type: 'text/plain' })]);
  const plan = planHistory(threads, 'files');
  plan.threads[0].messages[0].files[0].selected = true;
  const access = enabled => api(path + '/file-settings', 'PUT', { id: writerId, enabled });
  const notes = new Set(), files = new Set(), chats = new Set();
  async function track(input, result) {
    for (const id of result.ids ?? []) if (id) notes.add(id);
    if (result.file) files.add(result.file.id);
    if (input.action === 'messages') {
      const { conversations } = await api(path + '/conversations');
      for (const row of conversations) if (row.title === source[0].name) chats.add(row.id);
    }
    return result;
  }
  const save = async payload => track(payload, await api(prefix, 'POST', payload));
  async function sync(payload, status = 200) {
    const reply = await fetch(origin + '/api/history-sync', { method: 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer ' + writerToken, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal(reply.status, status, 'History helper ' + payload.action);
    if (reply.ok) return track(payload, await reply.json());
  }
  try {
    const first = await applyHistory(plan, save);
    assert.deepEqual([first.notes, first.messages, first.files], [1, 2, 1]);
    const again = await applyHistory(plan, save);
    assert.equal(again.notes + again.messages + again.files, 0);
    assert.equal(chats.size, 1);
    const id = [...notes][0];
    const memory = (await reader.callTool({ name: 'get_memory', arguments: { id } })).structuredContent.memory;
    assert.equal(memory.body, source[0].chat_messages[0].text);
    const { conversation } = await api(path + '/conversations/' + [...chats][0]);
    assert.equal(conversation.messages.length, 2);
    assert.deepEqual(conversation.messages[0].memoryIds, [id]);
    assert.equal(conversation.messages[0].files[0].id, [...files][0]);
    assert.equal(conversation.messages[0].createdAt, Date.parse(when));
    const local = planHistory([{ provider: 'Codex', title: 'Synthetic', key: 'local', messages: [
      { role: 'user', key: 'a', text: 'Okay, we use cobalt for the harbor lettering.', at: Date.parse(when) },
      { role: 'user', key: 'b', text: 'I prefer amber headings. See https://example.invalid/hidden', at: Date.parse(when) },
    ] }]);
    const review = reviewFile(local);
    assert.doesNotMatch(JSON.stringify(review), /example\.invalid/u);
    const fromDisk = await readHistoryFiles([new File([JSON.stringify(review)], 'review.json')]);
    const selected = compareHistory(planHistory(fromDisk), (await api(path + '/export')).items);
    assert.equal(selected.notes.find(n => n.duplicate)?.duplicate.id, id);
    assert.ok(selected.notes.every(n => !n.selected));
    const cleaned = selected.notes.find(n => n.redacted);
    assert.ok(cleaned);
    cleaned.selected = true;
    assert.equal((await applyHistory(selected, save)).notes, 1);
    assert.equal((await applyHistory(selected, save)).notes, 0);
    assert.equal((await api(path + '/conversations')).conversations.length, 1);
    const probe = { action: 'status', mode: 'conversations' };
    await sync(probe, 403);
    await access(true);
    assert.equal((await sync(probe)).connectionId, writerId);
    source[0].chat_messages.push({ sender: 'human', uuid: 'fourth', text: 'I prefer short harbor reports.' });
    const next = planHistory(await readHistoryFiles([new File([JSON.stringify(source)], 'conversations.json')]), 'conversations');
    const delta = await applyHistory(next, sync, { sync: true });
    assert.equal(delta.messages, 1);
    assert.equal(delta.notes, 1);
    assert.equal(chats.size, 1);
    assert.equal((await api(path + '/conversations/' + conversation.id)).conversation.messages.length, 3);
    await access(false);
    await sync(probe, 403);
  } finally {
    await access(false);
    for (const id of chats) await api(path + '/conversations/' + id, 'DELETE');
    for (const id of files) await api(path + '/files/' + id, 'DELETE');
    for (const id of notes) await api(path + '/memories/' + id, 'DELETE');
  }
  console.log('Verified history selection, original dates, file and memory references, cross-agent recall, repeat import and incremental sync with revocation.');
}
