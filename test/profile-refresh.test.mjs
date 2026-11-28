import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { Worker, workerData } from 'node:worker_threads';
import test from 'node:test';

// The host resolves its DB at import time. Give each scenario a fresh module graph,
// fake home (sessions and provider config), and SQLite file, even in a shared runner.
async function exercise({ home, scenario }) {
  // On Windows os.homedir() may ignore a worker's private environment copy.
  os.homedir = () => home;
  const { openDb, setMeta } = await import('../lib/db.mjs');
  const { buildProfile, getProfileBlock } = await import('../lib/profile.mjs');
  const { apply } = await import('../index.js');
  const db = openDb();
  const dispose = [];
  try {
    let output = '原画像';
    let requests = 0;
    globalThis.fetch = async () => {
      requests++;
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: output } }] }) };
    };
    const addSource = db.prepare("INSERT INTO memories(kind, text, status, created_at) VALUES('profile', ?, 'active', ?)");
    addSource.run('合成来源一', new Date().toISOString());
    await buildProfile(db); // Seed with the manual entry point and its real source signature.

    const sid = 'profile-test';
    const session = path.join(home, '.dsh', 'sessions', sid);
    fs.mkdirSync(session, { recursive: true });
    // A four-character turn triggers maintenance but is too short for model distillation.
    fs.writeFileSync(path.join(session, 'turns.jsonl'), JSON.stringify({
      type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '合成消息' }] },
    }));
    let tick, onStep, maintained = false;
    globalThis.setInterval = (fn) => { tick = fn; return 0; };
    apply({
      effect: (fn) => dispose.push(fn()),
      on: (event, fn) => { if (event === 'agent/pre-step') onStep = fn; },
      logger: { info: (msg) => { if (msg.includes('自动蒸馏')) maintained = true; } },
    }, { webPort: 0, kb: { enabled: false }, autoDistill: { enabled: true, steadyThreshold: 1 } });
    async function injectedProfile(id = sid) {
      const decision = await onStep({ agent: { session: { id } } }, async () => ({
        kind: 'enter', messages: [{ role: 'user', content: '合成消息' }],
      }));
      const text = decision.messages.find((m) => m.source?.kind === 'plugin:cooper-memory')?.content[0].text;
      return text?.match(/【用户画像】\n([^\n]+)/)?.[1];
    }
    assert.equal(await injectedProfile(), output);
    const before = getProfileBlock(db);
    if (scenario === 'no sources') db.exec("UPDATE memories SET status='rejected'");
    if (scenario === 'new sources, same text') addSource.run('合成来源二', new Date().toISOString());
    if (scenario.startsWith('expired')) setMeta(db, 'profile_block_at', '2000-01-01T00:00:00Z');
    if (scenario === 'expired, new text') output = '新画像';

    requests = 0;
    tick();
    await setImmediate(); // The offline maintenance chain only awaits already-resolved promises.
    assert.ok(maintained, 'distillation tick completed');
    const skipped = scenario === 'fresh' || scenario === 'no sources';
    assert.equal(requests, skipped ? 0 : 1, 'automatic model requests');
    const after = getProfileBlock(db);
    if (skipped) assert.deepEqual(after, before);
    if (scenario.startsWith('expired')) assert.notEqual(after.at, '2000-01-01T00:00:00Z');
    if (scenario === 'new sources, same text') assert.notEqual(after.sig, before.sig);
    assert.equal(await injectedProfile(), scenario === 'expired, new text' ? output : undefined);
    assert.equal(await injectedProfile(), undefined, 'do not repeat it on the following turn');
    assert.equal(await injectedProfile('other-session'), output, 'new sessions still get the profile');
    if (scenario === 'fresh') {
      await buildProfile(db);
      assert.equal(requests, 1, 'manual rebuild is not gated by freshness');
    }
  } finally {
    for (const fn of dispose.reverse()) fn();
    db.close();
  }
}

if (workerData?.profileTest) {
  await exercise(workerData);
} else {
  for (const scenario of ['fresh', 'no sources', 'expired, same text', 'new sources, same text', 'expired, new text']) {
    test(`host profile maintenance: ${scenario}`, async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-refresh-'));
      try {
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { profileTest: true, home, scenario },
          env: { ...process.env, USERPROFILE: home, HOME: home, MEM_ROOT: home, MEM_DB: path.join(home, 'mem.db'),
            DSH_PROFILE: 'test', MEM_JOURNAL_OFF: '1', LLM_BASE_URL: 'https://offline.invalid', LLM_MODEL: 'fake',
            LLM_KEY_ENV: 'PROFILE_TEST_KEY', PROFILE_TEST_KEY: 'fake' },
        });
        assert.deepEqual(await once(worker, 'exit'), [0]);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  }
}
