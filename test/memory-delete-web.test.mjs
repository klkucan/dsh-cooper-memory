import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-delete-web-'));
const root = path.join(home, '.dsh-memory');
const env = {
  HOME: home,
  USERPROFILE: home,
  MEM_ROOT: root,
  MEM_DB: path.join(root, 'mem.db'),
  MEM_JOURNAL: path.join(root, 'memories.journal.jsonl'),
  MEM_JOURNAL_OFF: '0',
};
const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
Object.assign(process.env, env);

const { openDb } = await import('../lib/db.mjs');
const { remember } = await import('../lib/core.mjs');
const { startWeb } = await import('../web.mjs');

const db = openDb(env.MEM_DB);
const memory = remember(db, {
  kind: 'preference',
  text: 'Web deletion fixture',
  status: 'active',
  source: 'web-test',
});
const server = startWeb({ port: 0, host: '127.0.0.1', quiet: true });
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

async function request(pathname, options) {
  const response = await fetch(base + pathname, options);
  const body = await response.json();
  return { response, body };
}

const jsonOptions = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test.after(async () => {
  if (server.listening) {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
  db.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test('memory page exposes delete and restore controls by default', async () => {
  const page = await fetch(base + '/');
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /删除/);
  assert.match(html, /恢复/);
  assert.ok(html.includes('/api/delete'));
  assert.ok(html.includes('/api/restore'));
});

test('delete route soft-deletes a memory and hides it from the default list', async () => {
  const deleted = await request('/api/delete', jsonOptions({ id: memory.id, note: 'web test' }));
  assert.equal(deleted.response.status, 200);
  assert.equal(deleted.body.id, memory.id);
  assert.equal(deleted.body.status, 'deleted');

  const defaultList = await request('/api/memories');
  assert.equal(defaultList.response.status, 200);
  assert.equal(defaultList.body.some((item) => item.id === memory.id), false);

  const deletedList = await request('/api/memories?status=deleted');
  assert.equal(deletedList.response.status, 200);
  assert.equal(deletedList.body.some((item) => item.id === memory.id && item.status === 'deleted'), true);
});

test('restore route restores a deleted memory', async () => {
  const restored = await request('/api/restore', jsonOptions({ id: memory.id, note: 'undo web test' }));
  assert.equal(restored.response.status, 200);
  assert.equal(restored.body.id, memory.id);
  assert.equal(restored.body.status, 'active');
});

test('delete and restore validate positive ids and bounded notes', async () => {
  for (const pathname of ['/api/delete', '/api/restore']) {
    for (const id of [undefined, 0, -1, 1.5, '1', null]) {
      const result = await request(pathname, jsonOptions({ id }));
      assert.equal(result.response.status, 400, `${pathname} id=${String(id)}`);
      assert.equal(typeof result.body.error, 'string');
    }
    const tooLong = await request(pathname, jsonOptions({ id: memory.id, note: 'x'.repeat(2001) }));
    assert.equal(tooLong.response.status, 400);
    assert.equal(typeof tooLong.body.error, 'string');
  }
});
