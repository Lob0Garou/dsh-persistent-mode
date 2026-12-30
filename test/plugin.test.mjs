import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply } from '../lib/index.js';

// Load real DSH strict validators when installed on this machine
let dshSnapshotJsonValue = null;
let dshAssertObjectJsonSchema = null;
try {
  const dshBase = path.join(process.env.APPDATA || '', 'npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
  const uv = await import(pathToFileURL(path.join(dshBase, 'dsh-util-values/lib/index.js')).href);
  const dt = await import(pathToFileURL(path.join(dshBase, 'dsh-tools/lib/index.js')).href);
  dshSnapshotJsonValue = uv.snapshotJsonValue;
  dshAssertObjectJsonSchema = dt.assertObjectJsonSchema;
} catch {}

function createMockHost({ stateDir, activeGoal = null, subagentOutcome = null } = {}) {
  const listeners = new Map();
  const registeredTools = new Map();
  const guards = [];
  const registeredCommands = new Map();
  const registeredSkills = [];
  const cleanups = [];
  const agentsMap = new Map();
  let initiator = null;

  const createAgent = (id = 'agent-1', cwd = process.cwd()) => {
    const events = [
      { type: 'turn/start' },
      { type: 'user/message', data: { source: { kind: 'user' } } },
    ];
    const followups = [];
    const agent = {
      id,
      status: 'running',
      options: { subagentDepth: 0, cwd },
      inbox: { nextTurn: [], nextStep: [] },
      session: {
        id,
        header: { delegationDepth: 0, cwd },
        snapshotEvents: () => events,
      },
      _events: events,
      _followups: followups,
      followup(msg) {
        followups.push(msg);
      },
    };
    agentsMap.set(id, agent);
    return agent;
  };

  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    agents: {
      get: (id) => agentsMap.get(id),
      currentInitiator: () => initiator,
      turnBoundaryOf: () => ({ openTurnStartSeq: 0 }),
    },
    tools: {
      register(def) {
        registeredTools.set(def.name, def);
        return () => registeredTools.delete(def.name);
      },
      guard(fn) {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) guards.splice(i, 1);
        };
      },
      executable: (toolName) => toolName === 'subagent',
    },
    commands: {
      register(def) {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    },
    goals: {
      get: () => activeGoal,
    },
    subagents: {
      getProvider: (name) =>
        name === 'spawn' ? { prepareContinuable: true, inheritsParentContext: false } : undefined,
      resolveMaxDepth: () => 2,
      async startActivation(spec) {
        // Test read-only tool guard against both allowed and denied tools on the spawned childId
        const readCheck = guards.map((g) => g({ agent: { id: spec.childId }, name: 'read' })).find(Boolean);
        const writeCheck = guards.map((g) => g({ agent: { id: spec.childId }, name: 'write' })).find(Boolean);
        assert.equal(readCheck, undefined, 'read tool must be allowed for persistent_team workers');
        assert.match(String(writeCheck), /may only read and search/);
        return {
          name: `worker-${spec.label}`,
          result: Promise.resolve(
            subagentOutcome || {
              stopReason: 'completed',
              output: [{ type: 'text', text: `Findings from ${spec.label}` }],
            },
          ),
          async dispose() {},
        };
      },
    },
    skills: {
      register(skill) {
        registeredSkills.push(skill);
        return () => {};
      },
    },
    get(key) {
      return this[key];
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args);
    },
    effect(fn) {
      const gen = fn();
      const step = gen.next();
      if (typeof step.value === 'function') cleanups.push(step.value);
    },
  };

  const plugin = apply(ctx, {
    defaultMaxRounds: 5,
    defaultMaxMinutes: 30,
    maxConsecutiveErrors: 2,
    maxParallelAgents: 2,
    verifyTimeoutSeconds: 10,
    stateDir,
  });

  const setInitiator = (agent) => {
    initiator = agent;
  };
  const callTool = async (name, args, agent) => {
    const def = registeredTools.get(name);
    assert.ok(def, `tool ${name} not registered`);
    const out = await def.execute(args, { agent, signal: new AbortController().signal, toolSet: new Set(['subagent']) });
    if (dshSnapshotJsonValue) {
      assert.notEqual(dshSnapshotJsonValue(out), undefined, `${name} output failed DSH lossless JSON check`);
    }
    return JSON.parse(out);
  };
  const dispose = () => {
    for (const fn of cleanups) fn();
  };

  return { ctx, plugin, createAgent, setInitiator, callTool, registeredTools, registeredCommands, registeredSkills, dispose };
}

test('registers 8 strict-schema tools, /persistent command, and bundled skill', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-'));
  const host = createMockHost({ stateDir: tmp });
  try {
    assert.equal(host.registeredTools.size, 8);
    assert.ok(host.registeredCommands.has('persistent'));
    assert.equal(host.registeredSkills.length, 1);
    for (const [name, def] of host.registeredTools.entries()) {
      if (dshAssertObjectJsonSchema) dshAssertObjectJsonSchema(def.parameters, name);
      assert.equal(def.parameters.type, 'object');
      assert.equal(def.parameters.additionalProperties, false);
    }
  } finally {
    host.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('full lifecycle: /persistent verify gate blocks failing finish and accepts exit 0', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-'));
  const marker = path.join(tmp, 'ready.flag');
  const host = createMockHost({ stateDir: tmp });
  try {
    const agent = host.createAgent('sess-verify', tmp);
    const cmd = host.registeredCommands.get('persistent');

    // Configure operator verify gate via /persistent verify
    const verifyRes = cmd.handler({
      agent,
      rawInput: `verify node -e "process.exit(require('fs').existsSync('${marker.replace(/\\/g, '/')}') ? 0 : 1)"`,
    });
    assert.equal(verifyRes.kind, 'success');

    // Start run on human turn
    host.setInitiator(agent);
    const started = await host.callTool('persistent_start', { objective: 'Create ready.flag', max_rounds: 3 }, agent);
    assert.equal(started.status, 'active');
    assert.ok(started.verify_command.includes('ready.flag'));

    // Premature finish MUST NOT complete when verify exits 1
    const failFinish = await host.callTool('persistent_finish', { summary: 'Claimed done early' }, agent);
    assert.equal(failFinish.status, 'active');
    assert.equal(failFinish.verified, false);
    assert.equal(failFinish.finished, false);
    assert.equal(failFinish.last_verification.exit_code, 1);

    // Next idle transition queues continuation round with last failure details
    agent.status = 'idle';
    host.ctx.emit('agent/status', { agent, status: 'idle' });
    assert.equal(agent._followups.length, 1);
    assert.match(agent._followups[0].content[0].text, /Last verification failed \(exit 1\)/);

    // Satisfy verify condition and finish cleanly
    fs.writeFileSync(marker, 'ok', 'utf8');
    agent.status = 'running';
    const okFinish = await host.callTool('persistent_finish', { summary: 'Created ready.flag' }, agent);
    assert.equal(okFinish.status, 'done');
    assert.equal(okFinish.verified, true);
    assert.equal(okFinish.finished, true);
    assert.match(okFinish.reason, /finished \(verified\)/);
  } finally {
    host.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('persistent_team enforces read-only guard and tracks denied_tools + budget', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-'));
  const host = createMockHost({ stateDir: tmp });
  try {
    const agent = host.createAgent('sess-team', tmp);
    host.setInitiator(agent);
    await host.callTool('persistent_start', { objective: 'Inspect repo', max_agents: 2 }, agent);
    const batch = await host.callTool(
      'persistent_team',
      { tasks: [{ role: 'reviewer', task: 'Check lib/index.js' }] },
      agent,
    );
    assert.equal(batch.agents_left, 1);
    assert.equal(batch.needs_attention, true); // write was attempted and denied in mock
    assert.deepEqual(batch.reports[0].denied_tools, ['write']);
    assert.equal(batch.reports[0].output, 'Findings from reviewer');
  } finally {
    host.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('persistent_wait wakes immediately when user message enters inbox', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-'));
  const host = createMockHost({ stateDir: tmp });
  try {
    const agent = host.createAgent('sess-wait', tmp);
    host.setInitiator(agent);
    await host.callTool('persistent_start', { objective: 'Wait for CI' }, agent);
    const waitPromise = host.callTool('persistent_wait', { seconds: 30, reason: 'Check CI' }, agent);
    setTimeout(() => host.ctx.emit('agent/inbox/inserted', { agent }), 30);
    const res = await waitPromise;
    assert.equal(res.woke, 'inbox');
    assert.equal(res.check, 'Check CI');
  } finally {
    host.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('active native /goal causes mode-conflict guard and restart restores active run as paused (restarted)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-'));
  // 1. /goal conflict check
  const conflictHost = createMockHost({ stateDir: tmp, activeGoal: { phase: 'active', objective: 'Native goal' } });
  try {
    const agent = conflictHost.createAgent('sess-conflict', tmp);
    conflictHost.setInitiator(agent);
    await assert.rejects(
      () => conflictHost.callTool('persistent_start', { objective: 'Should fail' }, agent),
      /native \/goal is active/,
    );
  } finally {
    conflictHost.dispose();
  }

  // 2. Restart-safe persistence: active run from host1 restores as paused (restarted) on host2
  const host1 = createMockHost({ stateDir: tmp });
  try {
    const agent1 = host1.createAgent('sess-restart', tmp);
    host1.setInitiator(agent1);
    const cmd1 = host1.registeredCommands.get('persistent');
    cmd1.handler({ agent: agent1, rawInput: 'verify echo ok' });
    await host1.callTool('persistent_start', { objective: 'Survive restart', max_rounds: 10 }, agent1);
  } finally {
    host1.dispose();
  }

  const host2 = createMockHost({ stateDir: tmp });
  try {
    const agent2 = host2.createAgent('sess-restart', tmp);
    host2.setInitiator(agent2);
    const st = await host2.callTool('persistent_status', {}, agent2);
    assert.equal(st.status, 'paused');
    assert.equal(st.reason, 'restarted');
    assert.equal(st.objective, 'Survive restart');
    assert.equal(st.verify_command, 'echo ok');

    // Resume explicitly on human turn
    const resumed = await host2.callTool('persistent_resume', {}, agent2);
    assert.equal(resumed.status, 'active');
    assert.equal(resumed.reason, undefined);
  } finally {
    host2.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
