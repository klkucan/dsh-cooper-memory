// Offline replay diagnostic. Exit 1 if replay violates
// an invariant. Prior edit history is reported, not required to be recoverable.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const repo = fileURLToPath(new URL('../', import.meta.url));
const root = fs.mkdtempSync(path.join(repo, '.tmp-recovery-'));
try {
  // db.mjs captures defaults at import time; ignore all caller storage paths.
  process.env.MEM_ROOT = root;
  process.env.MEM_DB = path.join(root, 'unused-default.db');
  process.env.MEM_JOURNAL = path.join(root, 'replay.jsonl');
  const { openDb } = await import('../lib/db.mjs');
  const { rebuild } = await import('../lib/journal.mjs');
  const events = [
    { op: 'put', id: 1, kind: 'fact', text: 'draft', status: 'pending', version: 1 },
    { op: 'edit', id: 1, text: 'revised', status: 'active', version: 2 },
    { op: 'put', id: 2, kind: 'fact', text: 'removed', status: 'pending', version: 1 },
    { op: 'delete', id: 2 },
  ];
  const created = '2026-01-01T00:00:00.000Z';
  fs.writeFileSync(process.env.MEM_JOURNAL, events.map(e => JSON.stringify({ t: created, ...e })).join('\n') + '\n');
  // Soft-deleted memories remain in the auditable replay state, while callers
  // such as list/recall hide them by default.
  const expected = [
    { id: 1, text: 'revised', status: 'active', version: 2 },
    { id: 2, text: 'removed', status: 'deleted', version: 1 },
  ];

  for (const target of ['empty', 'existing']) {
    const db = openDb(path.join(root, target + '.db'));
    try {
      if (target === 'existing') {
        // Internally consistent but divergent target: one conflicting current
        // version and one id that the replayed journal deletes.
        for (const [id, text, version] of [[1, 'other revision', 2], [2, 'removed', 1]]) {
          db.prepare("INSERT INTO memories(id,kind,text,status,version,created_at) VALUES(?,'fact',?,'pending',?,?)")
            .run(id, text, version, created);
          db.prepare('INSERT INTO memory_versions(memory_id,version,text,created_at) VALUES(?,?,?,?)')
            .run(id, version, text, created);
        }
      }
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      const result = rebuild(db);
      assert.deepEqual(result.parseErrors, []);
      assert.equal(result.events, events.length);
      assert.equal(result.skipped, 0);
      const rows = sql => db.prepare(sql).all().map(r => ({ ...r }));
      const current = rows('SELECT id,text,status,version FROM memories ORDER BY id');
      const versions = rows('SELECT memory_id,version,text FROM memory_versions ORDER BY memory_id,version');
      const orphans = rows(`SELECT v.memory_id,v.version FROM memory_versions v
        LEFT JOIN memories m ON m.id=v.memory_id WHERE m.id IS NULL ORDER BY v.memory_id,v.version`);
      const problems = [];
      if (!isDeepStrictEqual(current, expected)) problems.push('current rows differ from journal');
      if (current.some(m => !versions.some(v => v.memory_id === m.id && v.version === m.version && v.text === m.text))) {
        problems.push('current version snapshot is missing or differs from current text');
      }
      if (orphans.length) problems.push('orphan version rows');
      console.log(JSON.stringify({ target, current, versions, orphans, problems }));
      if (problems.length) process.exitCode = 1;
    } finally {
      db.close();
    }
  }
} finally {
  // Only remove the unique child created by this run, never an input path.
  assert.equal(path.dirname(root), path.resolve(repo));
  assert.ok(path.basename(root).startsWith('.tmp-recovery-'));
  fs.rmSync(root, { recursive: true, force: true });
}
