import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../lib/db.mjs';
import { rebuild } from '../lib/journal.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
function fixture(t, memory = false) {
  const dir = fs.mkdtempSync(path.join(repo, '.tmp-rebuild-test-'));
  const journal = path.join(dir, 'events.jsonl');
  const prev = process.env.MEM_JOURNAL;
  process.env.MEM_JOURNAL = journal;
  const file = path.join(dir, 'source.db');
  const db = openDb(memory ? ':memory:' : file);
  t.after(() => {
    db.close();
    if (prev === undefined) delete process.env.MEM_JOURNAL; else process.env.MEM_JOURNAL = prev;
    assert.equal(path.dirname(dir), path.resolve(repo));
    assert.ok(path.basename(dir).startsWith('.tmp-rebuild-test-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(journal, JSON.stringify({op:'put',id:1,kind:'fact',text:'new',version:2,t:'now'})+'\n');
  db.exec(`INSERT INTO memories(id,kind,text,version,created_at) VALUES(1,'fact','old',2,'then');
    INSERT INTO memory_versions(memory_id,version,text,created_at) VALUES(1,1,'draft','then'),(1,2,'old','then');
    INSERT INTO meta VALUES('test','keep')`);
  return {dir, journal, file, db};
}
const versions = db => db.prepare('SELECT text FROM memory_versions ORDER BY version').all().map(r => r.text);
const fk = db => db.prepare('PRAGMA foreign_keys').get().foreign_keys;

test('backup contains prior history and unrelated tables; replay replaces only memory data', t => {
  const {db} = fixture(t);
  const first = rebuild(db);
  assert.deepEqual(versions(db), ['new']);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check(memory_versions)').all(), []);
  assert.ok(first.backupPath);
  const backup = new DatabaseSync(first.backupPath, {readOnly:true});
  try {
    assert.deepEqual(versions(backup), ['draft','old']);
    assert.equal(backup.prepare('SELECT text FROM memories').get().text, 'old');
    assert.equal(backup.prepare("SELECT value FROM meta WHERE key='test'").get().value, 'keep');
  } finally {backup.close();}
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='test'").get().value,'keep');
  const second = rebuild(db);
  assert.notEqual(second.backupPath, first.backupPath);
  assert.ok(fs.existsSync(first.backupPath));
});
test('preview makes no backup and malformed journal refuses to overwrite', t => {
  const {dir,db,journal} = fixture(t);
  fs.appendFileSync(journal, '!\n');
  const before = fs.readdirSync(dir);
  assert.deepEqual(rebuild(db,{dryRun:true}).parseErrors,[2]);
  assert.deepEqual(fs.readdirSync(dir),before);
  assert.throws(() => rebuild(db), /日志/);
  assert.deepEqual(versions(db),['draft','old']);
});
test('a truncated journal with missing initial events cannot replace existing memories', t => {
  const {db,journal} = fixture(t);
  fs.writeFileSync(journal, '{"op":"edit","id":1,"version":2,"text":"updated"}\n');
  assert.equal(rebuild(db,{dryRun:true}).skipped,1);
  assert.throws(() => rebuild(db), /日志/);
  assert.deepEqual(versions(db),['draft','old']);
});
test('unavailable backup destination leaves old data intact', t => {
  const {dir,db} = fixture(t);
  fs.writeFileSync(path.join(dir,'rebuild-backups'),'blocked');
  assert.throws(() => rebuild(db));
  assert.deepEqual(versions(db),['draft','old']);
  assert.equal(fk(db),1);
});
test('a SQLite backup failure does not report an incomplete file as a completed backup', t => {
  const {db} = fixture(t);
  // The separate backup connection cannot rebuild an index using this connection-local function.
  db.function('fixture_key', { deterministic: true }, x => x);
  db.exec('CREATE INDEX fixture_index ON memories(fixture_key(text))');
  assert.throws(() => rebuild(db), e => /备份未完成/.test(e.message) && !e.backupPath && !/重建前备份/.test(e.message));
  assert.deepEqual(versions(db), ['draft','old']);
  assert.equal(fk(db), 1);
});
test('failure after backup rolls back both tables and restores original FK setting', t => {
  const {db} = fixture(t);
  db.exec("PRAGMA foreign_keys=OFF; CREATE TRIGGER stop BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT,'stop'); END");
  assert.throws(() => rebuild(db), e => e.backupPath && fs.existsSync(e.backupPath) && /stop/.test(e.message));
  assert.deepEqual(versions(db),['draft','old']);
  assert.equal(db.prepare('SELECT text FROM memories').get().text,'old');
  assert.equal(fk(db),0);
});
test('SQLite automatic rollback still reports the completed backup', t => {
  const {db} = fixture(t);
  db.exec("CREATE TRIGGER stop BEFORE INSERT ON memories BEGIN SELECT RAISE(ROLLBACK,'forced rollback'); END");
  assert.throws(() => rebuild(db), e => !!e.backupPath && /forced rollback/.test(e.message));
  assert.deepEqual(versions(db),['draft','old']);
  assert.equal(fk(db),1);
});
test('nonempty memory database is never overwritten without persistent backup', t => {
  const {db} = fixture(t,true);
  assert.throws(() => rebuild(db));
  assert.deepEqual(versions(db),['draft','old']);
});
test('another writer blocks rebuild without modifying the source or FK state', t => {
  const {file,db} = fixture(t);
  const writer = new DatabaseSync(file);
  try {
    writer.exec('BEGIN IMMEDIATE');
    assert.throws(() => rebuild(db), /locked|busy/i);
    assert.equal(fk(db),1);
    assert.deepEqual(versions(db),['draft','old']);
  } finally {writer.close();}
});
