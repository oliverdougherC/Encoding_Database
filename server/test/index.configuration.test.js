import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);

test('authentication and abuse-control settings reject values that would disable expiry or budgets', async () => {
  const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
  for (const [name, value] of [
    ['INGEST_MAX_SKEW_SECONDS', 'NaN'], ['SUBMIT_TOKEN_TTL_SECONDS', 'Infinity'],
    ['POW_DIFFICULTY', '65'], ['POW_DIFFICULTY', '1.5'],
    ['RATE_LIMIT_WINDOW_MS', '0'], ['RATE_LIMIT_MAX', '-1'],
    ['SUBMIT_TOKEN_RATE_MAX', 'NaN'], ['SUBMIT_RATE_MAX', '0'],
  ]) {
    await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(moduleUrl)})`], {
      env: { ...process.env, SKIP_SERVER_START: '1', [name]: value },
    }), error => error.code === 1 && error.stderr.includes(`${name} must be an integer`));
  }
});
