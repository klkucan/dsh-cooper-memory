import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { openDb } from '../lib/db.mjs';
import { remember } from '../lib/core.mjs';

const CLI = path.resolve('cli.mjs');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-cli-'));
  const dbPath = path.join(root, 'mem.db');
  const journalPath = path.join(root, 'memories.journal.jsonl');
  const db = openDb(dbPath);
  const created = remember(db, {
    kind: 'preference',
    text: 'CLI 删除测试记忆',
    status: 'active',
    subject: 'cli-delete-test',
  });
  db.close();
  return { root, journalPath, id: created.id };
}

function runCli(f, ...args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MEM_ROOT: f.root,
      MEM_DB: path.join(f.root, 'mem.db'),
      MEM_JOURNAL: f.journalPath,
      MEM_JOURNAL_OFF: '0',
    },
  });
}

function cleanup(f) {
  fs.rmSync(f.root, { recursive: true, force: true });
}

test('delete command soft-deletes a memory and restore-deleted restores it', () => {
  const f = fixture();
  try {
    const removed = runCli(f, 'delete', String(f.id), '--note', '误判');
    assert.equal(removed.status, 0, removed.stderr);
    const deleted = JSON.parse(removed.stdout);
    assert.equal(deleted.id, f.id);
    assert.equal(deleted.status, 'deleted');

    const restored = runCli(f, 'restore-deleted', String(f.id), '--note', '撤销删除');
    assert.equal(restored.status, 0, restored.stderr);
    const active = JSON.parse(restored.stdout);
    assert.equal(active.id, f.id);
    assert.equal(active.status, 'active');
  } finally {
    cleanup(f);
  }
});

test('delete and restore-deleted reject non-positive or non-integer ids with non-zero exit', () => {
  const f = fixture();
  try {
    for (const command of ['delete', 'restore-deleted']) {
      for (const id of ['0', '-1', '1.5', 'abc']) {
        const result = runCli(f, command, id);
        assert.notEqual(result.status, 0, `${command} ${id} unexpectedly succeeded`);
        assert.match(result.stderr, /正整数|positive integer|id/i);
      }
    }
  } finally {
    cleanup(f);
  }
});
