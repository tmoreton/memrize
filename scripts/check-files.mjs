import assert from 'node:assert/strict';

// Run only inside check-hosted's unmailed, disposable smoke account.
export async function checkFiles({ api, path, personal, writer, writerId, reader, readerId, memoryId }) {
  const access = (id, enabled) => api(path + '/file-settings', 'PUT', { id, enabled });
  const call = async (client, name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(result.structuredContent && !result.isError, name + ' failed');
    return result.structuredContent;
  };
  const testFiles = new Set();
  let thread;
  try {
    assert.ok(!(await reader.listTools()).tools.some(t => t.name === 'get_file'));
    await access(readerId, true);
    await access(writerId, true);
    const tools = (await reader.listTools()).tools.map(t => t.name);
    assert.ok(tools.includes('get_file') && !tools.includes('save_file'));
    const data = Buffer.from('Check,Date\nCheckout,Thursday\n').toString('base64');
    const { file: input } = await api(path + '/files', 'POST', { name: 'input.csv', data });
    testFiles.add(input.id);
    const first = { name: 'release.md', text: '# Release\n\nThursday launch.\n', memoryIds: [memoryId] };
    const { file } = await call(writer, 'save_file', first);
    testFiles.add(file.id);
    const { file: latest } = await call(writer, 'save_file', { ...first, id: file.id, version: file.version,
      text: '# Release\n\nMove to Friday to allow checkout testing.' });
    assert.equal(latest.version, 2);
    const hits = await call(reader, 'search_files', { query: 'checkout testing' });
    assert.equal(hits.files[0].id, file.id);
    assert.ok(hits.files[0].location && hits.files[0].excerpt.includes('Friday'));
    const { conversation } = await call(writer, 'save_conversation', { title: 'Release review', messages: [
      { role: 'user', text: 'Review the schedule.', files: [{ id: input.id, version: 1, role: 'referenced' }] },
      { role: 'assistant', text: 'Here are both revisions.', memoryIds: [memoryId],
        files: [1, 2].map(version => ({ id: file.id, version, role: 'generated' })) },
    ] });
    thread = conversation.id;
    const handoff = await call(writer, 'prepare_project_handoff', { id: thread });
    assert.ok(handoff.prompt.includes(thread));
    const { conversation: reopened } = await call(reader, 'get_conversation', { id: handoff.id });
    assert.equal(reopened.messages[1].memoryIds[0], memoryId);
    assert.equal((await call(reader, 'get_file', { id: file.id, version: 1 })).text, first.text);
    assert.equal((await call(reader, 'get_file', { id: input.id, format: 'base64' })).data, data);
    const context = await call(reader, 'get_file_context', { id: file.id });
    assert.equal(context.versions.length, 2);
    assert.equal(context.conversations[0].id, thread);
    assert.equal((await api(path + '/file-graph')).conversations[0].id, thread);
    assert.deepEqual(await api('/profiles/' + personal.id + '/file-graph'), { files: [], conversations: [] });
    await access(readerId, false);
    assert.ok((await reader.callTool({ name: 'get_file', arguments: { id: file.id } })).isError);
  } finally {
    if (thread) await api(path + '/conversations/' + thread, 'DELETE');
    for (const id of testFiles) await api(path + '/files/' + id, 'DELETE');
    await access(writerId, false);
    await access(readerId, false);
  }
  assert.equal((await api(path + '/files')).usedBytes, 0);
  assert.deepEqual(await api(path + '/file-graph'), { files: [], conversations: [] });
  console.log('Verified private file storage, revisions, citations, message links, handoff, isolation, revocation and deletion.');
}
