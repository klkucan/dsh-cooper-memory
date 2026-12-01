import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { openDb } from '../lib/db.mjs';

const tempRoots = [];
test.after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});
function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mcp-delete-'));
  tempRoots.push(root);
  return root;
}

function runMcp(root, requests) {
  const env = {
    ...process.env,
    MEM_ROOT: root,
    MEM_DB: path.join(root, 'mem.db'),
    MEM_JOURNAL: path.join(root, 'events.jsonl'),
    MEM_JOURNAL_OFF: '1',
  };
  const input = requests.map((request) => JSON.stringify(request)).join('\n') + '\n';
  const result = spawnSync(process.execPath, ['mcp.mjs'], { cwd: process.cwd(), env, input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function seedMemory(root) {
  const db = openDb(path.join(root, 'mem.db'));
  const now = new Date().toISOString();
  const result = db.prepare(`INSERT INTO memories
    (kind, subject, text, status, confidence, source, tags, created_at, version)
    VALUES ('preference', '', '可删除的记忆', 'active', 0.9, 'test', '', ?, 1)`).run(now);
  const id = Number(result.lastInsertRowid);
  db.prepare(`INSERT INTO memory_versions (memory_id, version, text, editor, note, created_at)
    VALUES (?, 1, '可删除的记忆', 'test', '', ?)`).run(id, now);
  db.close();
  return id;
}

test('tools/list exposes memory_delete and memory_restore schemas', () => {
  const root = makeRoot();
  const [response] = runMcp(root, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  const tools = response.result.tools;
  for (const name of ['memory_delete', 'memory_restore']) {
    const tool = tools.find((item) => item.name === name);
    assert.ok(tool, `${name} is registered`);
    assert.deepEqual(tool.inputSchema.required, ['id']);
    assert.equal(tool.inputSchema.properties.id.type, 'number');
    assert.match(tool.description, /软删除|恢复/);
  }
});

test('memory_delete and memory_restore call the core and return status', () => {
  const root = makeRoot();
  const id = seedMemory(root);
  const responses = runMcp(root, [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_delete', arguments: { id, note: '误判' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_restore', arguments: { id, note: '撤销删除' } } },
  ]);
  const deleted = JSON.parse(responses[0].result.content[0].text);
  const restored = JSON.parse(responses[1].result.content[0].text);
  assert.equal(deleted.status, 'deleted');
  assert.notEqual(restored.status, 'deleted');
});

test('memory_delete validates positive safe integer ids and note length', () => {
  const root = makeRoot();
  const responses = runMcp(root, [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_delete', arguments: { id: 0 } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_delete', arguments: { id: 1.5 } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_delete', arguments: { id: Number.MAX_SAFE_INTEGER + 1 } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memory_delete', arguments: { id: 1, note: 'x'.repeat(2001) } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'memory_delete', arguments: { id: 1, note: 123 } } },
  ]);
  for (const response of responses) {
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /id|note|备注|正整数|2000/);
  }
});
