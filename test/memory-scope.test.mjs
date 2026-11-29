import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const temporary = '这次演示我希望你只输出英文。';
const durable = '请记住，以后发版前先让我确认。';
const reminder = '提醒我明天提交年度预算。';
const negative = '我不喜欢在摘要里使用表情符号。';
const fact = '我的项目用临时文件保存缓存。';
const bare = text => text.replace(/[。；，]$/, '');
const turns = (...texts) => texts.map((text, i) => ({ seq: i + 1, text }));

async function fixture(t, reply) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-scope-'));
  t.mock.method(os, 'homedir', () => home);
  const env = { MEM_ROOT: home, MEM_DB: ':memory:', MEM_JOURNAL_OFF: '1', DSH_PROFILE: 'fixture',
    LLM_BASE_URL: 'https://scope.invalid/v1', LLM_MODEL: 'fixture', LLM_KEY_ENV: 'SCOPE_FIXTURE_KEY', SCOPE_FIXTURE_KEY: 'not-a-key' };
  const before = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  let db;
  t.after(() => {
    db?.close();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  const prompts = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://scope.invalid/v1/chat/completions');
    const prompt = JSON.parse(opts.body).messages.at(-1).content;
    prompts.push(prompt);
    const candidates = reply(prompt);
    return Response.json({ choices: [{ message: { content: JSON.stringify(candidates) } }] });
  });
  const { openDb } = await import('../lib/db.mjs');
  const { runAutoExtract, llmDistill, saveCandidates } = await import('../lib/extract.mjs');
  db = openDb(':memory:');
  return {
    rule(...texts) {
      fs.writeFileSync(path.join(home, 's.jsonl'), turns(...texts).map(({ seq, text }) => JSON.stringify({ seq,
        type: 'user/message', data: { content: [{ type: 'text', text }] } })).join('\n'));
      return runAutoExtract(db, { sessionsDir: home });
    },
    llm: (texts, opts) => llmDistill(db, { turns: turns(...texts), ...opts }),
    save: c => saveCandidates(db, [c]),
    stored: () => db.prepare('SELECT text FROM memories ORDER BY id').all().map(r => r.text), prompts,
  };
}

test('rules drop temporary requests even across a comma, without dropping durable clauses', async t => {
  const f = await fixture(t);
  const { added } = f.rule(temporary, '这次演示，我希望你只输出英文。',
    `${bare(temporary)}，但${durable}`, `${negative}${temporary}`, reminder, fact);
  assert.deepEqual(added.map(c => c.kind), ['preference', 'preference', 'todo', 'fact']);
  assert.match(added[0].text, /请记住，以后发版前先让我确认$/);
  assert.deepEqual(f.stored().slice(1), [negative, reminder, fact].map(bare));
  assert.ok(f.stored().every(s => !s.includes('英文')));
});

test('mixed clauses keep independent facts, stable negatives and explicit standing instructions', async t => {
  const f = await fixture(t);
  const standing = '以后发版前先让我确认。';
  const todo = '待办：明天提交预算申请。';
  const { added } = f.rule(`${bare(temporary)}，${fact}`, `${bare(temporary)}，${negative}`,
    `${bare(temporary)}，${standing}`, todo);
  assert.deepEqual(added.map(c => [c.kind, c.text]), [
    ['fact', bare(fact)], ['preference', bare(negative)], ['preference', bare(standing)], ['todo', bare(todo)],
  ]);
});

test('contrastive preferences and independent skill statements survive the preceding temporary request', async t => {
  const texts = ['这次演示我希望只输出英文，但我不喜欢表情符号。', '这次演示，我希望只输出英文，我不熟悉 npm 发布命令。'];
  const f = await fixture(t, () => []);
  const { added } = f.rule(...texts);
  assert.deepEqual(added.map(c => [c.kind, c.text]), [
    ['preference', '我不喜欢表情符号'], ['profile', '我不熟悉 npm 发布命令'],
  ]);
  await f.llm(texts);
  assert.match(f.prompts[0], /我不喜欢表情符号/);
  assert.match(f.prompts[0], /我不熟悉 npm 发布命令/);
  assert.doesNotMatch(f.prompts[0], /输出英文/);
});

test('LLM never sees temporary wording it could generalize; intact durable clause is sent instead', async t => {
  const f = await fixture(t, prompt => {
    const result = [];
    if (prompt.includes('英文')) result.push({ kind: 'preference', text: '用户喜欢只看英文输出' });
    if (prompt.includes(durable)) result.push({ kind: 'preference', text: '发版前必须先让用户确认' });
    return result;
  });
  const result = await f.llm([temporary, `${bare(temporary)}，但${durable}`, temporary]);
  assert.ok(f.prompts.every(p => !p.includes('英文')));
  assert.equal(result.okTurns, 3);
  assert.deepEqual(f.stored(), ['发版前必须先让用户确认']);
});

test('all-temporary turns are consumed without contacting even the fake model', async t => {
  const f = await fixture(t, () => []);
  const result = await f.llm([temporary, '仅限本轮，我希望你只给出摘要。']);
  assert.equal(f.prompts.length, 0);
  assert.equal(result.okTurns, 2);
  assert.deepEqual(f.stored(), []);
});

test('a trailing scope qualifier applies to the request immediately before it, not earlier durable material', async t => {
  const f = await fixture(t, () => []);
  const scoped = '我希望你只输出英文，仅限本次演示。';
  const mixed = `${bare(negative)}，${scoped}`;
  f.rule(mixed);
  assert.deepEqual(f.stored(), [bare(negative)]);
  await f.llm([mixed]);
  assert.equal(f.prompts.length, 1);
  assert.ok(f.prompts[0].includes(bare(negative)) && !f.prompts[0].includes('英文'));
});

test('partial LLM failure reports a prefix of original turns, not the filtered list', async t => {
  const f = await fixture(t, prompt => {
    if (prompt.includes(fact)) throw new Error('fixture failure (no retry)');
    return [];
  });
  const result = await f.llm([temporary, negative, temporary, fact, temporary], { batchSize: 1 });
  assert.equal(result.failed, true);
  assert.equal(result.okTurns, 3);
  assert.equal(f.prompts.length, 2);
});

test('recurring habits survive while a one-off explicit reminder remains a todo', async t => {
  const f = await fixture(t);
  const habits = ['我习惯在每一次演示前排练。', '每次演示我都希望你先给出提纲。', '以后每次发版都要先让我确认。',
    '每当谈到这次升级我都希望你先解释背景。'];
  const once = '这次我希望你提醒我周五更新预算。';
  habits.push('以后都提醒我先检查发布说明。');
  const { added } = f.rule(...habits, once, '这次演示不要提醒我查看日历。');
  assert.deepEqual(added.map(c => [c.kind, c.text]), [
    ...habits.map(s => ['preference', bare(s)]), ['todo', bare(once)],
  ]);
});

test('reject scoped candidate text in both preview and direct save', async t => {
  const candidate = { kind: 'preference', text: '用户希望本次演示只输出英文', confidence: 0.95 };
  const f = await fixture(t, () => [candidate]);
  assert.deepEqual((await f.llm([fact], { dryRun: true })).candidates, []);
  assert.deepEqual(f.save(candidate), []);
  assert.deepEqual(f.stored(), []);
});
