import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../lib/db.mjs';
import {
  remember,
  confirmMemory,
  listMemories,
  recall,
  deleteMemory,
  restoreMemory,
  rejectMemory,
  editMemory,
  purgeDeletedMemories,
} from '../lib/core.mjs';
import { rebuild } from '../lib/journal.mjs';

test('purgeDeletedMemories permanently removes deleted memories and versions only', () => {
  const f = fixture();
  try {
    const active = remember(f.db, { kind: 'fact', text: '保留的记忆', status: 'active' });
    const deleted = remember(f.db, { kind: 'fact', text: '永久清理的记忆', status: 'active' });
    deleteMemory(f.db, deleted.id, { note: 'purge fixture' });
    const result = purgeDeletedMemories(f.db);
    assert.deepEqual(result, { deleted: 1 });
    assert.equal(f.db.prepare('SELECT 1 FROM memories WHERE id=?').get(deleted.id), undefined);
    assert.equal(f.db.prepare('SELECT 1 FROM memory_versions WHERE memory_id=?').get(deleted.id), undefined);
    assert.ok(f.db.prepare('SELECT 1 FROM memories WHERE id=?').get(active.id));
    assert.deepEqual(purgeDeletedMemories(f.db), { deleted: 0 });
  } finally { closeFixture(f); }
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-delete-'));
  process.env.MEM_JOURNAL = path.join(dir, 'memories.journal.jsonl');
  process.env.MEM_JOURNAL_OFF = '0';
  return { dir, db: openDb(path.join(dir, 'mem.db')) };
}

function closeFixture(f) {
  try { f.db.close(); } catch {}
  fs.rmSync(f.dir, { recursive: true, force: true });
}

test('delete active memory soft-deletes with snapshot, journal, and filtering', () => {
  const f = fixture();
  try {
    const created = remember(f.db, { kind: 'preference', text: '删除测试偏好', status: 'active', subject: 'delete-test' });
    const removed = deleteMemory(f.db, created.id, { editor: 'user', note: '误判' });
    assert.equal(removed.status, 'deleted');
    assert.equal(removed.version, 2);
    assert.equal(f.db.prepare('SELECT status,version FROM memories WHERE id=?').get(created.id).status, 'deleted');
    assert.equal(listMemories(f.db).some((m) => m.id === created.id), false);
    assert.equal(listMemories(f.db, { status: 'deleted' }).some((m) => m.id === created.id), true);
    assert.equal(recall(f.db, '删除测试偏好').items.some((m) => m.id === created.id), false);
    const version = f.db.prepare('SELECT * FROM memory_versions WHERE memory_id=? AND version=2').get(created.id);
    assert.match(version.note, /误判/);
    assert.match(version.note, /deleted_from=active/);
    const events = fs.readFileSync(process.env.MEM_JOURNAL, 'utf8').trim().split('\n').map(JSON.parse);
    const ev = events.at(-1);
    assert.equal(ev.op, 'status');
    assert.equal(ev.id, created.id);
    assert.equal(ev.status, 'deleted');
    assert.equal(ev.deleted_from, 'active');
  } finally { closeFixture(f); }
});

test('delete superseding memory restores old active relation and restore reactivates safely', () => {
  const f = fixture();
  try {
    const old = remember(f.db, { kind: 'preference', text: '旧规则', status: 'active', subject: 'rule' });
    const next = remember(f.db, { kind: 'preference', text: '新规则', status: 'pending', subject: 'rule', supersedes: old.id });
    confirmMemory(f.db, next.id);
    assert.equal(f.db.prepare('SELECT status,superseded_by FROM memories WHERE id=?').get(old.id).status, 'superseded');
    const removed = deleteMemory(f.db, next.id, { note: '新规则错误' });
    assert.equal(removed.status, 'deleted');
    const oldRow = f.db.prepare('SELECT status,superseded_by FROM memories WHERE id=?').get(old.id);
    assert.equal(oldRow.status, 'active');
    assert.equal(oldRow.superseded_by, null);
    const restored = restoreMemory(f.db, next.id, { note: '撤销删除' });
    assert.equal(restored.status, 'active');
    assert.equal(f.db.prepare('SELECT status FROM memories WHERE id=?').get(next.id).status, 'active');
  } finally { closeFixture(f); }
});

test('restore preserves pending/rejected and safely downgrades dangling superseded links', () => {
  const f = fixture();
  try {
    const pending = remember(f.db, { kind: 'fact', text: '待处理记忆', status: 'pending' });
    deleteMemory(f.db, pending.id);
    assert.equal(restoreMemory(f.db, pending.id).status, 'pending');

    const rejected = remember(f.db, { kind: 'fact', text: '拒绝记忆', status: 'pending' });
    rejectMemory(f.db, rejected.id);
    deleteMemory(f.db, rejected.id);
    assert.equal(restoreMemory(f.db, rejected.id).status, 'rejected');

    const old = remember(f.db, { kind: 'fact', text: '旧事实', status: 'active' });
    const superseded = remember(f.db, { kind: 'fact', text: '后继事实', status: 'pending', supersedes: old.id });
    confirmMemory(f.db, superseded.id);
    // Simulate a deleted successor before restoring the old superseded memory.
    deleteMemory(f.db, superseded.id);
    const oldRow = f.db.prepare('SELECT * FROM memories WHERE id=?').get(old.id);
    // old was reactivated by deleting successor; force a historical superseded state for dangling-link coverage.
    f.db.prepare("UPDATE memories SET status='deleted', version=version+1 WHERE id=?").run(old.id);
    const restored = restoreMemory(f.db, old.id);
    assert.equal(restored.status, 'pending');
    assert.equal(f.db.prepare('SELECT superseded_by FROM memories WHERE id=?').get(old.id).superseded_by, null);
    assert.throws(() => deleteMemory(f.db, superseded.id), /already deleted|status.*deleted/i);
    assert.throws(() => restoreMemory(f.db, pending.id), /status.*pending|not deleted/i);
  } finally { closeFixture(f); }
});

test('journal rebuild rejects invalid memory statuses instead of writing them', () => {
  const f = fixture();
  try {
    fs.writeFileSync(process.env.MEM_JOURNAL, JSON.stringify({
      op: 'put', id: 1, kind: 'fact', text: '非法', status: 'bogus',
    }) + '\n');
    assert.throws(() => rebuild(f.db), /日志无法解析/);
  } finally { closeFixture(f); }
});

test('remember rejects deleted status so deletion always has audit metadata', () => {
  const f = fixture();
  try {
    assert.throws(() => remember(f.db, { kind: 'fact', text: '非法删除状态', status: 'deleted' }), /status.*pending.*active/i);
  } finally { closeFixture(f); }
});

test('journal replay clears confirmed_at when status event explicitly sets null', () => {
  const f = fixture();
  try {
    const created = remember(f.db, { kind: 'fact', text: '撤销自动准入', status: 'active' });
    f.db.prepare('UPDATE memories SET confirmed_at=? WHERE id=?').run('2026-01-01T00:00:00.000Z', created.id);
    fs.appendFileSync(process.env.MEM_JOURNAL, [
      { op: 'status', id: created.id, status: 'active', confirmed_at: '2026-01-01T00:00:00.000Z' },
      { op: 'status', id: created.id, status: 'pending', confirmed_at: null },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n');
    rebuild(f.db);
    const row = f.db.prepare('SELECT status,confirmed_at FROM memories WHERE id=?').get(created.id);
    assert.equal(row.status, 'pending');
    assert.equal(row.confirmed_at, null);
  } finally { closeFixture(f); }
});

test('deleted memories cannot be mutated except through restore', () => {
  const f = fixture();
  try {
    const created = remember(f.db, { kind: 'fact', text: '不可复活', status: 'active' });
    deleteMemory(f.db, created.id);
    assert.throws(() => confirmMemory(f.db, created.id), /deleted.*restoreMemory/i);
    assert.throws(() => rejectMemory(f.db, created.id), /deleted.*restoreMemory/i);
    assert.throws(() => editMemory(f.db, created.id, '篡改正文'), /deleted.*restoreMemory/i);
    assert.equal(f.db.prepare('SELECT status,text,version FROM memories WHERE id=?').get(created.id).status, 'deleted');
  } finally { closeFixture(f); }
});

test('journal rebuild preserves deleted state, restore metadata, and versions without ghost rows', () => {
  const f = fixture();
  try {
    const created = remember(f.db, { kind: 'preference', text: '需要重建的记忆', status: 'active' });
    deleteMemory(f.db, created.id, { note: '重建删除' });
    const before = f.db.prepare('SELECT status,version FROM memories WHERE id=?').get(created.id);
    const result = rebuild(f.db);
    assert.equal(result.rebuilt, 1);
    const after = f.db.prepare('SELECT status,version FROM memories WHERE id=?').get(created.id);
    assert.deepEqual(after, before);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM memory_versions WHERE memory_id=?').get(created.id).n, 1);
    assert.equal(restoreMemory(f.db, created.id).status, 'active');
    const dry = rebuild(f.db, { dryRun: true });
    assert.equal(dry.memories, 1);

    fs.appendFileSync(process.env.MEM_JOURNAL, JSON.stringify({ op: 'status', id: 9999, status: 'deleted' }) + '\n');
    const safe = rebuild(f.db, { dryRun: true });
    assert.equal(safe.skipped >= 1, true);
  } finally { closeFixture(f); }
});
