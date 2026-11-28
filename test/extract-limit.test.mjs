import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Use distinct topics, not numbered variants that the trigram filter could merge on retry.
const texts = [
  '清晨沿河骑车', '周末临摹山水', '雨天收听爵士', '亲自烘焙面包', '睡前阅读诗集',
  '夏季露营观星', '手工编织围巾', '练习篆刻印章', '徒步辨认野花', '收藏古城地图',
  '学习木版印刷', '用胶片拍肖像', '乘火车去海边', '冬至包素馅饺子', '尝试植物染布',
  '用铅笔画速写', '在阳台种薄荷', '给童谣配和声', '搭建纸桥模型', '翻阅昆虫图鉴',
  '记录候鸟迁徙', '打磨陶瓷茶杯', '为旧书装订封面', '观察潮汐变化', '用拼布做靠垫',
  '参观地质展厅', '修理机械闹钟', '挑战经典数独', '体验羊毛毡制作', '用望远镜赏月',
  '向邻居读民间故事',
].map(topic => `我喜欢${topic}`);

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-limit-'));
  const sessionsDir = path.join(home, '.dsh', 'sessions');
  const root = path.join(home, '.dsh-memory');
  const journal = path.join(root, 'journal.jsonl');
  const env = { HOME: home, USERPROFILE: home, MEM_ROOT: root, MEM_DB: path.join(root, 'mem.db'),
    MEM_JOURNAL: journal, MEM_JOURNAL_OFF: '0' };
  const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  let db;
  t.after(() => {
    db?.close();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  t.mock.method(globalThis, 'fetch', () => { throw new Error('offline test'); });
  const { openDb, getMeta } = await import('../lib/db.mjs');
  const { runAutoExtract } = await import('../lib/extract.mjs');
  db = openDb(env.MEM_DB);
  fs.mkdirSync(sessionsDir, { recursive: true });
  return {
    write(name, items) {
      const lines = items.map((text, seq) => JSON.stringify({ type: 'user/message', seq,
        data: { content: [{ type: 'text', text }] } }));
      fs.writeFileSync(path.join(sessionsDir, name), lines.join('\n') + '\n');
    },
    run: opts => runAutoExtract(db, { sessionsDir, limit: 30, ...opts }),
    meta: key => getMeta(db, key),
    stored: () => db.prepare('SELECT text FROM memories ORDER BY id').all().map(row => row.text),
    journal,
  };
}

test('one unchanged file drains in batches of 30, 1, 0', async t => {
  const f = await fixture(t);
  f.write('session.jsonl', texts);
  const first = f.run();
  const incomplete = f.meta('extract:session.jsonl');
  const second = f.run();
  const third = f.run();
  assert.deepEqual([first, second, third].map(r => r.added.length), [30, 1, 0]);
  assert.equal(incomplete, null);
  assert.ok(f.meta('extract:session.jsonl'));
  assert.equal(third.newFiles, 0);
  assert.deepEqual(f.stored(), texts);
});

test('a shared quota marks only completed files, including exact fits', async t => {
  const f = await fixture(t);
  f.write('a.jsonl', texts.slice(0, 2));
  f.write('b.jsonl', texts.slice(2, 3));
  // A duplicate in another file is not processed if neither copy was written.
  f.write('c.jsonl', texts.slice(2, 3));
  f.write('d.jsonl', texts.slice(3, 4));
  assert.equal(f.run({ limit: 2 }).added.length, 2);
  assert.ok(f.meta('extract:a.jsonl'));
  assert.equal(f.meta('extract:b.jsonl'), null);
  assert.equal(f.meta('extract:c.jsonl'), null);
  assert.equal(f.run({ limit: 2 }).added.length, 2);
  assert.deepEqual(f.stored(), texts.slice(0, 4));
  assert.equal(f.run({ limit: 2 }).newFiles, 0);
});

test('dryRun previews up to the limit without advancing markers or writing memories', async t => {
  const f = await fixture(t);
  f.write('session.jsonl', texts);
  const preview = f.run({ dryRun: true });
  assert.equal(preview.candidates, 31);
  assert.deepEqual(preview.added.map(c => c.text), texts.slice(0, 30));
  assert.deepEqual(f.stored(), []);
  assert.equal(f.meta('extract:session.jsonl'), null);
  assert.equal(f.meta('last_extract_at'), null);
  assert.equal(fs.existsSync(f.journal), false);
  assert.equal(f.run().added.length, 30);
});
