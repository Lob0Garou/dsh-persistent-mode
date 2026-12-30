import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createIdleState,
  nextRoundDecision,
  normalizeConfig,
  renderRoundPrompt,
  renderStatus,
  restorePersistedState,
  serializeState,
} from '../lib/state.mjs';
import { parsePersistentCommand } from '../lib/commands.mjs';

test('normalizeConfig applies defaults and rejects invalid values', () => {
  const cfg = normalizeConfig({ defaultMaxRounds: 0, defaultMaxMinutes: -5, maxParallelAgents: 6, verifyTimeoutSeconds: 90 });
  assert.equal(cfg.defaultMaxRounds, 50);
  assert.equal(cfg.defaultMaxMinutes, 120);
  assert.equal(cfg.maxConsecutiveErrors, 3);
  assert.equal(cfg.maxParallelAgents, 6);
  assert.equal(cfg.verifyTimeoutSeconds, 90);
});

test('nextRoundDecision enforces round, wall-clock, and consecutive error limits', () => {
  const cfg = normalizeConfig({});
  const state = {
    ...createIdleState({}, cfg),
    status: 'active',
    objective: 'Ship fix',
    rounds: 2,
    maxRounds: 3,
    maxMinutes: 10,
    startedAt: 1000,
    consecutiveErrors: 0,
  };
  assert.equal(nextRoundDecision(state, 3, 1000 + 5 * 60_000), undefined);
  assert.equal(nextRoundDecision(state, 4, 1000 + 5 * 60_000), 'round-limit');
  assert.equal(nextRoundDecision(state, 3, 1000 + 10 * 60_000), 'time-limit');
  assert.equal(nextRoundDecision({ ...state, consecutiveErrors: 3 }, 3, 1000 + 60_000), 'error');
});

test('renderRoundPrompt includes verify gate and last failure output', () => {
  const cfg = normalizeConfig({});
  const state = {
    ...createIdleState({}, cfg),
    status: 'active',
    objective: 'Fix tests',
    rounds: 1,
    maxRounds: 5,
    maxMinutes: 30,
    startedAt: 0,
    verifyCommand: 'npm.cmd test',
    lastVerification: {
      passed: false,
      exitCode: 1,
      output: 'AssertionError: expected 2 to equal 3',
      checkedAt: 1234,
    },
  };
  const blocks = renderRoundPrompt(state, 2, 60_000);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0].text, /Operator verification gate: "npm\.cmd test"/);
  assert.match(blocks[0].text, /Last verification failed \(exit 1\)/);
  assert.match(blocks[0].text, /AssertionError: expected 2 to equal 3/);
});

test('restorePersistedState converts previously active run into paused (restarted) and preserves verify gate', () => {
  const cfg = normalizeConfig({});
  const active = {
    ...createIdleState({}, cfg),
    status: 'active',
    objective: 'Long refactor',
    rounds: 4,
    maxRounds: 20,
    maxMinutes: 60,
    maxAgents: 3,
    agentsUsed: 1,
    startedAt: Date.now() - 120_000,
    verifyCommand: 'pytest -q',
    verifyCwd: 'C:\\repo',
  };
  const snap = serializeState(active);
  const restored = restorePersistedState({ id: 'a1' }, snap, cfg);
  assert.equal(restored.status, 'paused');
  assert.equal(restored.reason, 'restarted');
  assert.equal(restored.objective, 'Long refactor');
  assert.equal(restored.rounds, 4);
  assert.equal(restored.verifyCommand, 'pytest -q');
  assert.equal(restored.verifyCwd, 'C:\\repo');

  const statusJson = JSON.parse(renderStatus(restored));
  assert.equal(statusJson.status, 'paused');
  assert.equal(statusJson.reason, 'restarted');
  assert.equal(statusJson.verify_command, 'pytest -q');
});

test('parsePersistentCommand parses start flags, verify, pause, resume, stop', () => {
  assert.deepEqual(parsePersistentCommand(''), { kind: 'status' });
  assert.deepEqual(parsePersistentCommand('start --rounds 12 --minutes 45 --agents 2 Fix all lint errors'), {
    kind: 'start',
    maxRounds: 12,
    maxMinutes: 45,
    maxAgents: 2,
    objective: 'Fix all lint errors',
  });
  assert.deepEqual(parsePersistentCommand('verify npm.cmd test'), {
    kind: 'verify-set',
    command: 'npm.cmd test',
  });
  assert.deepEqual(parsePersistentCommand('verify clear'), { kind: 'verify-clear' });
  assert.deepEqual(parsePersistentCommand('pause checking logs'), { kind: 'pause', reason: 'checking logs' });
  assert.deepEqual(parsePersistentCommand('resume'), { kind: 'resume' });
  assert.deepEqual(parsePersistentCommand('stop done for now'), { kind: 'stop', reason: 'done for now' });
});
