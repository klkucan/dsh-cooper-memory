import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { probe, resolveConfig } from '../lib/llm.mjs';

// Fake HOME and a whitelist of fake environment variables; no real profile or network.
function fixture(t, ref) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cooper-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => dir);
  const names = ['DSH_PROFILE', 'LLM_BASE_URL', 'DEEPSEEK_BASE_URL', 'LLM_MODEL', 'LLM_KEY_ENV', 'TEST_COMPANY_KEY', 'TEST_OVERRIDE_KEY', 'DEEPSEEK_API_KEY'];
  for (const n of names) {
    const saved = process.env[n];
    delete process.env[n];
    t.after(() => { if (saved === undefined) delete process.env[n]; else process.env[n] = saved; });
  }
  const profile = path.join(dir, '.dsh', 'profiles', 'desktop');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), `- id: agent-default-model\n  provider: company\n  model: fixture\nproviders:\n  company:\n    baseURL: https://fixture.invalid/v1\n${ref ? '    apiKeyEnv: ' + ref + '\n' : ''}`);
  fs.writeFileSync(path.join(dir, '.dsh', '.credentials.yaml'), '  TEST_COMPANY_KEY: dummy-company\n  DEEPSEEK_API_KEY: dummy-default\n');
}

for (const [name, ref] of [['unnamed credential', ''], ['missing named credential', 'TEST_OVERRIDE_KEY']]) {
  test(`${name}: reports configuration error without sending a request`, async t => {
    fixture(t, ref);
    process.env.DEEPSEEK_API_KEY = 'dummy-env-default';
    const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected request'); });
    const result = await probe();
    assert.equal(result.stage, 'config');
    assert.match(result.error, ref ? /TEST_OVERRIDE_KEY/ : /LLM_KEY_ENV/);
    assert.equal(fetch.mock.callCount(), 0);
  });
}

test('only the chosen name is resolved; environment overrides provider ref', t => {
  fixture(t, 'TEST_COMPANY_KEY');
  assert.equal(resolveConfig().key, 'dummy-company');
  process.env.LLM_KEY_ENV = 'TEST_OVERRIDE_KEY';
  assert.deepEqual(resolveConfig().key, null);
  process.env.TEST_OVERRIDE_KEY = 'dummy-override';
  assert.equal(resolveConfig().key, 'dummy-override');
});

test('explicitly naming DEEPSEEK_API_KEY remains supported', t => {
  fixture(t, 'DEEPSEEK_API_KEY');
  assert.equal(resolveConfig().key, 'dummy-default');
});
