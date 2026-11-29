import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const before = '用户要求在所有正式项目中提交代码之前，必须自动执行完整的离线测试，然后再通知项目维护者进行人工审核';
const after = before.replace('必须', '禁止');
const guide = '用户不熟悉 npm 发布命令，需要别人一步步告知操作步骤';
const paraphrase = '用户希望有人逐步指导如何将包发布到 npm，因为自己不熟悉命令行流程';
const approval = '用户要求发布 npm 包前必须先经过他本人同意';
const cand = (text, kind = 'preference') => ({ text, kind, confidence: 0.94 });
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-quality-'));
  const env = { MEM_ROOT: root, MEM_DB: ':memory:', MEM_JOURNAL: path.join(root, 'events.jsonl') };
  const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  const core = await import('../lib/core.mjs');
  const extract = await import('../lib/extract.mjs');
  const db = core.openDb(':memory:');
  t.after(() => { db.close(); for (const [k,v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(root, {recursive:true,force:true}); });
  return { ...core, ...extract, root, db, recalled: () => core.recall(db, '', {withScenes:false}).items.map(x => x.text) };
}

test('model candidates keep the opposite rule pending until confirmed; repeats are suppressed', async t => {
  const f = await fixture(t);
  const [old, update] = f.saveCandidates(f.db, [cand(before), cand(after), cand(after)]);
  assert.equal(update?.status, 'pending'); assert.equal(update.supersedes, old.id);
  f.maintainPending(f.db); f.dedupePendingMemories(f.db);
  assert.deepEqual(f.recalled(), [before]);
  f.editMemory(f.db, update.id, after);
  assert.deepEqual(f.recalled(), [before], 'editing a proposal is not confirmation');
  assert.equal(f.confirmMemory(f.db, update.id).replaced, old.id);
  assert.deepEqual(f.recalled(), [after]);
});

test('rule extraction recognizes corrections between turns in the very same scan', async t => {
  const f = await fixture(t);
  const rule = '请记住我在所有正式项目中提交代码之前必须自动执行完整的离线测试然后再通知项目维护者进行人工审核';
  fs.writeFileSync(path.join(f.root,'session.jsonl'), [rule,rule.replace('必须','禁止')].map(text => JSON.stringify({type:'user/message',data:{content:[{type:'text',text}]}})).join('\n'));
  const [old, update] = f.runAutoExtract(f.db,{sessionsDir:f.root}).added;
  assert.equal(update?.status,'pending'); assert.equal(f.listMemories(f.db,{status:'pending'})[0].supersedes_id,old.id);
  assert.deepEqual(f.recalled(),[rule]);
});

test('equivalent profiles share one slot; independent approval remains active', async t => {
  const f = await fixture(t);
  const rows = f.saveCandidates(f.db, [guide, paraphrase, approval].map(text=>cand(text,'profile')));
  assert.deepEqual(rows.map(x=>x.text),[guide,approval]);
  assert.deepEqual(new Set(f.recalled()),new Set([guide,approval]));
});

test('pending maintenance and explicit merge keep independent approvals', async t => {
  const f = await fixture(t);
  // Simulate old, unlinked queue entries rather than going through the new matcher.
  for (const text of [guide, paraphrase, approval]) f.remember(f.db,{...cand(text,'profile'),status:'pending'});
  f.db.exec('UPDATE memories SET supersedes_id=NULL');
  const result = f.maintainPending(f.db);
  assert.deepEqual(result,{admitted:2,dropped:1,remaining:0});
  assert.ok(f.recalled().includes(approval));
  const { mergeDuplicateActive } = await import('../lib/merge.mjs');
  assert.equal(mergeDuplicateActive(f.db,{dryRun:true}).merged,0);
});

test('explicitly different subjects do not replace or suppress each other', async t => {
  const f = await fixture(t);
  const rows = f.saveCandidates(f.db, [
    { ...cand(before), subject:'甲项目' }, { ...cand(after), subject:'乙项目' },
    { ...cand(before), subject:'丙项目' },
  ]);
  assert.deepEqual(rows.map(r => [r.status, r.supersedes]), Array(3).fill(['active', null]));
  assert.equal(f.recall(f.db, '', {withScenes:false}).items.length,3);
});

test('old duplicate profiles are collapsed on recall without changing stored rows', async t => {
  const f = await fixture(t);
  for (const text of [guide, paraphrase, approval]) f.remember(f.db,{...cand(text,'profile'),status:'active'});
  const recalled = f.recalled(); assert.ok(recalled.includes(approval)); assert.equal(recalled.length,2);
  assert.equal(f.listMemories(f.db,{status:'active'}).length,3);
});
