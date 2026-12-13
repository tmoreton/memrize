import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

async function checkLargeFile(api, path) {
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 127, 0x9a);
  bytes.write('Disposable multipart test');
  bytes[bytes.length - 1] = 0x12;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const name = 'smoke-' + randomUUID() + '.bin';
  const { uploadId, chunkBytes, parts } = await api(path + '/file-uploads', 'POST', { name, size: bytes.length, sha256 });
  const url = path + '/file-uploads/' + uploadId;
  let file;
  try {
    assert.ok(parts > 1);
    for (let index = 0; index < parts; index++) {
      const data = bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString('base64');
      await api(url, 'POST', { index, data });
    }
    ({ file } = await api(url + '/complete', 'POST'));
    assert.equal(file.size, bytes.length);
    for (let index = 0; index < parts; index++) {
      const result = await api(path + '/files/' + file.id + '/1?part=' + index);
      assert.equal(result.part, index);
      assert.equal(result.parts, parts);
      assert.equal(result.sha256, sha256);
      assert.ok(Buffer.from(result.data, 'base64').equals(bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes)));
    }
  } finally {
    // A lost completion response can still leave a committed file.
    file ??= (await api(path + '/files')).files.find(f => f.name === name);
    if (file) await api(path + '/files/' + file.id, 'DELETE');
    else await api(url, 'DELETE');
  }
}


// Run only inside check-hosted's unmailed, disposable smoke account.
export async function checkFiles({ api, path, personal, writer, writerId, reader, readerId, memoryId, hosted = false }) {
  const access = (id, enabled) => api(path + '/file-settings', 'PUT', { id, enabled });
  const call = async (client, name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(result.structuredContent && !result.isError, name + ' failed');
    return result.structuredContent;
  };
  const testFiles = new Set();
  await checkLargeFile(api, path);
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
    const search = query => call(reader, 'search_workspace', { query });
    const hit = (await search('both revisions')).results.find(r => r.id === thread);
    assert.ok((await search('checkout testing')).results.some(r => r.id === file.id && r.version === 2));
    assert.ok((await api(path + '/search?query=Updated%20content')).results.some(r => r.id === memoryId));
    const handoff = await call(writer, 'prepare_project_handoff', { id: thread });
    assert.ok(handoff.prompt.includes(thread));
    const { conversation: reopened } = await call(reader, 'get_conversation', { id: handoff.id });
    assert.equal(reopened.messages[1].memoryIds[0], memoryId);
    assert.equal(hit.messageId, reopened.messages[1].id);
    assert.equal((await call(reader, 'get_file', { id: file.id, version: 1 })).text, first.text);
    assert.equal((await call(reader, 'get_file', { id: input.id, format: 'base64' })).data, data);
    const context = await call(reader, 'get_file_context', { id: file.id });
    assert.equal(context.versions.length, 2);
    assert.equal(context.conversations[0].id, thread);
    assert.equal((await api(path + '/file-graph')).conversations[0].id, thread);
    assert.deepEqual(await api('/profiles/' + personal.id + '/file-graph'), { files: [], conversations: [] });
    const source = { provider: 'github', source: 'octocat/Hello-World/README' };
    const copy = await api(path + '/sources', 'POST', source);
    testFiles.add(copy.id);
    assert.equal(copy.changed, true);
    assert.equal((await api(path + '/sources', 'POST', source)).changed, false);
    const saved = (await api(path + '/files')).usedBytes;
    assert.ok(saved > 0);
    assert.deepEqual((await api('/profiles/' + personal.id + '/file-settings')).accountStorage,
      { usedBytes: saved, reservedBytes: 0, limitBytes: hosted ? 500 * 1024 * 1024 : null });
    await access(readerId, false);
    assert.ok((await reader.callTool({ name: 'search_workspace', arguments: { query: 'both revisions' } })).isError);
    assert.ok((await reader.callTool({ name: 'get_file', arguments: { id: file.id } })).isError);
  } finally {
    if (thread) await api(path + '/conversations/' + thread, 'DELETE');
    for (const id of testFiles) await api(path + '/files/' + id, 'DELETE');
    await access(writerId, false);
    await access(readerId, false);
  }
  assert.equal((await api(path + '/files')).usedBytes, 0);
  assert.deepEqual((await api(path + '/file-settings')).accountStorage,
    { usedBytes: 0, reservedBytes: 0, limitBytes: hosted ? 500 * 1024 * 1024 : null });
  assert.deepEqual(await api(path + '/file-graph'), { files: [], conversations: [] });
  console.log('Verified account storage, private files, revisions, citations, message links, handoff, isolation, revocation and deletion.');
}
