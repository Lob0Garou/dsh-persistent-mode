import test from 'node:test';
import assert from 'node:assert/strict';
import { createShellVerifyRunner, formatVerificationOutput, runVerification } from '../lib/verify.mjs';

const runner = createShellVerifyRunner();

test('runVerification passes on exit 0', async () => {
  const state = {
    verifyCommand: 'node -e "console.log(\'VERIFY_OK_123\')"',
    startedAt: Date.now(),
    maxMinutes: 10,
  };
  const { blocked, result } = await runVerification(runner, state, process.cwd(), 10, new AbortController().signal);
  assert.equal(blocked, false);
  assert.equal(result.passed, true);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /VERIFY_OK_123/);
});

test('runVerification returns non-blocked failure on test exit 1', async () => {
  const state = {
    verifyCommand: 'node -e "console.error(\'TEST_FAIL_99\'); process.exit(1)"',
    startedAt: Date.now(),
    maxMinutes: 10,
  };
  const { blocked, result } = await runVerification(runner, state, process.cwd(), 10, new AbortController().signal);
  assert.equal(blocked, false);
  assert.equal(result.passed, false);
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /TEST_FAIL_99/);
});

test('runVerification blocks on timeout and kills child cleanly', async () => {
  const state = {
    verifyCommand: 'node -e "setTimeout(() => {}, 15000)"',
    startedAt: Date.now(),
    maxMinutes: 10,
  };
  const { blocked, result } = await runVerification(runner, state, process.cwd(), 0.4, new AbortController().signal);
  assert.equal(blocked, true);
  assert.equal(result.passed, false);
  assert.equal(result.timedOut, true);
});

test('runVerification blocks immediately when wall-clock budget already expired', async () => {
  const state = {
    verifyCommand: 'node -e "console.log(1)"',
    startedAt: Date.now() - 120_000,
    maxMinutes: 1,
  };
  const { blocked, result } = await runVerification(runner, state, process.cwd(), 10, new AbortController().signal);
  assert.equal(blocked, true);
  assert.equal(result.timedOut, true);
});

test('formatVerificationOutput retains tail within 4000 chars', () => {
  const big = 'A'.repeat(5000) + 'TAIL_MARKER';
  const out = formatVerificationOutput(big, '');
  assert.equal(out.length, 4000);
  assert.ok(out.endsWith('TAIL_MARKER'));
});
