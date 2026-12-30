/**
 * DSH Cordis Plugin Entry: dsh-persistent-mode
 *
 * Multi-round autonomous execution for DeepSeek Harness, combining the native
 * Cordis architecture of dsh-persistent-mode with omp-persistent-mode upgrades:
 * - Operator-only verification gate (`/persistent verify <command>`) enforced by `persistent_finish`
 * - Native `/persistent` slash command in the DSH composer
 * - Restart-safe per-session persistence (active runs restore as `paused (restarted)`)
 * - Native `/goal` conflict guard (`mode-conflict`)
 * - Strict read-only parallel specialists (`persistent_team`) + interruptible waits (`persistent_wait`)
 * - Zero external runtime dependencies (pure Node >=22 ESM + OpenAPI 3.0 / Gemini strict tool schemas)
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createIdleState,
  nextRoundDecision,
  normalizeConfig,
  renderRoundPrompt,
  renderStatus,
  renderStatusObject,
  renderVerification,
  restorePersistedState,
} from './state.mjs';
import { rest, withActivity } from './activity.mjs';
import { runTeam, teamGuard, teamRuntime } from './team.mjs';
import { createShellVerifyRunner, runVerification } from './verify.mjs';
import { StateStore } from './store.mjs';
import { PERSISTENT_USAGE, formatHumanStatus, parsePersistentCommand } from './commands.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..', 'skills', 'persistent-mode');
const SOURCE_KIND = 'persistent';

export const name = 'dsh-persistent-mode';
export const inject = {
  agents: { required: true },
  tools: { required: true },
  commands: { required: false },
  goals: { required: false },
  subagents: { required: false },
  skills: { required: false },
};

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

function createUserMessage({ content, source }) {
  return deepFreeze(
    structuredClone({
      role: 'user',
      id: randomUUID(),
      content,
      source,
    }),
  );
}

function readBundledSkill() {
  const file = path.join(SKILL_DIR, 'SKILL.md');
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const meta = {};
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^([A-Za-z_]+):\s*(.*)$/);
      if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
    }
  }
  return {
    name: meta.name || 'persistent-mode',
    description:
      meta.description ||
      'Multi-round persistent execution with operator verification gates, read-only specialist teams, and interruptible waits.',
    content: raw,
    resourceBase: { kind: 'directory', path: SKILL_DIR },
    source: 'runtime',
  };
}

function agentCwd(agent) {
  return agent?.session?.header?.cwd || agent?.options?.cwd || process.cwd();
}

function sessionIdOf(agent) {
  return agent?.session?.id || agent?.id || '';
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const log = (msg) => {
    if (ctx.logger?.info) ctx.logger.info(msg);
    else if (process.env.DSH_PERSISTENT_DEBUG) console.error(msg);
  };
  const warn = (msg) => {
    if (ctx.logger?.warn) ctx.logger.warn(msg);
    else log(msg);
  };

  const store = new StateStore({
    ...(config.stateDir ? { dir: config.stateDir } : {}),
    enabled: config.persistState,
    log: warn,
  });
  const verifyRunner = typeof rawConfig?.verifyRunner === 'function' ? rawConfig.verifyRunner : createShellVerifyRunner();

  /** @type {Map<object, object>} live Agent -> PersistentRunState */
  const states = new Map();
  /** @type {Map<string, Set<string>>} childId -> denied tool names */
  const workers = new Map();
  const disposers = [];

  function persist(state) {
    const sid = sessionIdOf(state.agent);
    if (sid) store.save(sid, state);
  }

  function stateFor(agent) {
    let state = states.get(agent);
    if (state === undefined) {
      const sid = sessionIdOf(agent);
      const saved = sid ? store.load(sid) : undefined;
      state = saved ? restorePersistedState(agent, saved, config) : createIdleState(agent, config);
      states.set(agent, state);
      if (saved?.status === 'active' && state.status === 'paused' && state.reason === 'restarted') {
        persist(state);
      }
    }
    return state;
  }

  function settle(state, status, reason) {
    state.status = status;
    state.reason = reason;
    state.inflight = undefined;
    state.activity?.controller?.abort();
    persist(state);
  }

  function live(state) {
    return ctx.agents.get(state.agent.id) === state.agent;
  }

  function hasActiveGoalConflict(agent) {
    const goals = ctx.get ? ctx.get('goals') : ctx.goals;
    if (!goals || typeof goals.get !== 'function') return false;
    try {
      const goal = goals.get(agent);
      return goal !== undefined && goal.phase === 'active';
    } catch {
      return false;
    }
  }

  /** Queue one continuation round when every guardrail still holds. */
  function drive(state) {
    if (!live(state)) {
      states.delete(state.agent);
      return;
    }
    const agent = state.agent;
    if (state.status !== 'active' || state.inflight !== undefined || state.activity) return;
    if (agent.status !== 'idle') return;
    if (agent.inbox?.nextTurn?.length > 0 || agent.inbox?.nextStep?.length > 0) return;

    if (hasActiveGoalConflict(agent)) {
      settle(state, 'paused', 'mode-conflict');
      return;
    }

    const round = state.rounds + 1;
    const decision = nextRoundDecision(state, round);
    if (decision !== undefined) {
      settle(state, 'paused', decision);
      return;
    }

    const message = createUserMessage({
      content: renderRoundPrompt(state, round),
      source: { kind: SOURCE_KIND, round },
    });
    state.inflight = { messageId: message.id, round };
    state.rounds = round;
    persist(state);
    try {
      agent.followup(message);
    } catch (error) {
      state.rounds -= 1;
      warn(`persistent-mode: could not queue round ${round}: ${error instanceof Error ? error.message : String(error)}`);
      settle(state, 'paused', 'queue-failed');
    }
  }

  /** Require a direct human message in the current open turn. */
  function requireHumanTurn(agent) {
    if (agent.session?.header?.delegationDepth > 0 || agent.options?.subagentDepth > 0) {
      throw new Error('Only the lead can start or resume persistent mode');
    }
    if (agent.status !== 'running' || ctx.agents.currentInitiator() !== agent) {
      throw new Error('Requires the calling agent inside its active turn');
    }
    const boundary = ctx.agents.turnBoundaryOf(agent.session);
    if (boundary.openTurnStartSeq === null) throw new Error('Requires an open turn');
    const events = agent.session.snapshotEvents();
    for (let seq = boundary.openTurnStartSeq + 1; seq < events.length; seq += 1) {
      const event = events[seq];
      if (event !== undefined && event.type === 'user/message' && event.data?.source?.kind === 'user') return;
    }
    throw new Error('Requires a direct human message in the current turn');
  }

  function requireAgent(exec) {
    const agent = exec?.agent;
    if (agent === undefined) throw new Error('persistent mode tools require a calling agent');
    if (ctx.agents.get(agent.id) !== agent) throw new Error('persistent mode tools require the live calling agent');
    stateFor(agent);
    return agent;
  }

  function startRun(state, { objective, maxRounds, maxMinutes, maxAgents }) {
    if (state.status === 'active' || state.activity) {
      throw new Error('A persistent run is already active');
    }
    if (hasActiveGoalConflict(state.agent)) {
      throw new Error('Cannot start persistent mode while a native /goal is active (pause or clear /goal first)');
    }
    const rounds = maxRounds ?? config.defaultMaxRounds;
    const minutes = maxMinutes ?? config.defaultMaxMinutes;
    const agents = maxAgents ?? 0;
    const trimmed = String(objective || '').trim();
    if (!trimmed) throw new Error('An objective is required');
    if (
      !Number.isSafeInteger(rounds) ||
      rounds < 1 ||
      !(minutes > 0) ||
      !Number.isFinite(minutes * 60_000) ||
      !Number.isSafeInteger(agents) ||
      agents < 0
    ) {
      throw new Error('Invalid persistent budget');
    }
    state.objective = trimmed;
    state.status = 'active';
    state.rounds = 0;
    state.maxRounds = rounds;
    state.maxMinutes = minutes;
    state.maxConsecutiveErrors = config.maxConsecutiveErrors;
    state.maxAgents = agents;
    state.agentsUsed = 0;
    state.maxParallelAgents = config.maxParallelAgents;
    state.lastBatch = undefined;
    state.lastVerification = undefined;
    state.startedAt = Date.now();
    state.consecutiveErrors = 0;
    state.reason = undefined;
    state.inflight = undefined;
    persist(state);
    return state;
  }

  function resumeRun(state) {
    if (state.status !== 'paused' || state.activity) {
      throw new Error('Requires a paused run');
    }
    if (hasActiveGoalConflict(state.agent)) {
      throw new Error('Cannot resume persistent mode while a native /goal is active (pause or clear /goal first)');
    }
    if (state.rounds >= state.maxRounds || Date.now() >= state.startedAt + state.maxMinutes * 60_000) {
      throw new Error('Budget exhausted. Start a new persistent run.');
    }
    state.status = 'active';
    state.consecutiveErrors = 0;
    state.reason = undefined;
    state.inflight = undefined;
    persist(state);
    return state;
  }

  const guardDisposer = ctx.tools.guard((exec) => teamGuard(workers, exec));
  if (typeof guardDisposer === 'function') disposers.push(guardDisposer);

  const jsonOutput = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
  };

  const toolDefs = [
    {
      name: 'persistent_start',
      description:
        'Start continuous multi-round work ONLY on a direct user request. Continues across idle turns until verified, stopped, or out of budget. Set max_agents only for explicitly requested read-only team work. The lead owns all edits and verification.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['objective'],
        properties: {
          objective: {
            type: 'string',
            description: 'The concrete end state to reach, including acceptance evidence the rounds must produce.',
          },
          max_rounds: {
            type: 'integer',
            description: 'Round cap. Defaults to profile setting; use a small number for exploratory work.',
          },
          max_minutes: {
            type: 'number',
            description: 'Wall-clock cap in minutes. Defaults to profile setting.',
          },
          max_agents: {
            type: 'integer',
            description: 'Total persistent_team read-only worker attempts. Omit or 0 for solo mode.',
          },
        },
      },
      output: jsonOutput,
      execute(args, exec) {
        const agent = requireAgent(exec);
        const state = stateFor(agent);
        requireHumanTurn(agent);
        const agents = args?.max_agents ?? 0;
        if (agents > 0) teamRuntime(ctx, exec);
        startRun(state, {
          objective: args?.objective,
          maxRounds: args?.max_rounds,
          maxMinutes: args?.max_minutes,
          maxAgents: agents,
        });
        return renderStatus(state);
      },
    },
    {
      name: 'persistent_team',
      description:
        'Run independent read-only specialists concurrently in an opted-in persistent run (locked to read, read_image, glob, grep). Include paths and scope in each assignment. Waits for all results. Use a fresh reviewer after changes.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['tasks'],
        properties: {
          tasks: {
            type: 'array',
            description: 'One assignment per specialist role, within the reported parallel and total budgets.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['role', 'task'],
              properties: {
                role: { type: 'string', description: 'Distinct specialist or reviewer label.' },
                task: { type: 'string', description: 'Self-contained read-only scope, question, and evidence required.' },
              },
            },
          },
        },
      },
      output: jsonOutput,
      async execute(args, exec) {
        const state = stateFor(requireAgent(exec));
        if (!state.maxAgents) throw new Error('Team work was not enabled at start');
        const runtime = teamRuntime(ctx, exec);
        const batch = await withActivity(state, 'team', exec.signal, (signal) =>
          runTeam(runtime, state, args?.tasks, workers, signal),
        );
        persist(state);
        if (batch.reports.some((r) => r.cleanup_failed)) {
          settle(state, 'paused', 'worker-cleanup-failed');
        }
        return JSON.stringify(batch);
      },
    },
    {
      name: 'persistent_wait',
      description:
        'Sleep inside the tool call before rechecking external work (CI, builds, scans). Wakes immediately on new user input or timer expiry. Avoids burning model turns polling.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['seconds', 'reason'],
        properties: {
          seconds: { type: 'integer', description: 'Positive whole seconds to wait within the run budget.' },
          reason: { type: 'string', description: 'What external job is pending and what to check after waking.' },
        },
      },
      output: jsonOutput,
      async execute(args, exec) {
        const agent = requireAgent(exec);
        const state = stateFor(agent);
        const result = await withActivity(state, 'waiting', exec.signal, (signal, activity) =>
          rest(agent, args?.seconds, args?.reason, signal, activity),
        );
        persist(state);
        return JSON.stringify(result);
      },
    },
    {
      name: 'persistent_pause',
      description: 'Pause automatic rounds without discarding the objective or verification gate. The wall clock keeps running.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['reason'],
        properties: {
          reason: { type: 'string', description: 'Why pausing and where to resume.' },
        },
      },
      output: jsonOutput,
      execute(args, exec) {
        const state = stateFor(requireAgent(exec));
        if (state.status !== 'active' || !String(args?.reason || '').trim()) {
          throw new Error('Requires an active run and a reason');
        }
        settle(state, 'paused', String(args.reason).trim());
        return renderStatus(state);
      },
    },
    {
      name: 'persistent_resume',
      description: 'Resume a paused persistent run on direct human request, preserving the objective, remaining budget, and operator verification gate.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: jsonOutput,
      execute(_args, exec) {
        const agent = requireAgent(exec);
        requireHumanTurn(agent);
        const state = stateFor(agent);
        resumeRun(state);
        return renderStatus(state);
      },
    },
    {
      name: 'persistent_status',
      description: 'Read the persistent mode run for this session: status, objective, round progress, remaining budget, and operator verification gate.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: jsonOutput,
      isConcurrencySafe: () => true,
      execute(_args, exec) {
        const agent = requireAgent(exec);
        return renderStatus(stateFor(agent));
      },
    },
    {
      name: 'persistent_finish',
      description:
        'End the active persistent run because the objective is achieved and verified. If the operator configured `/persistent verify <command>`, that command runs automatically and completion is accepted ONLY on exit 0.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['summary'],
        properties: {
          summary: { type: 'string', description: 'What was achieved and the concrete verification evidence.' },
        },
      },
      output: jsonOutput,
      async execute(args, exec) {
        const agent = requireAgent(exec);
        const state = stateFor(agent);
        const summary = String(args?.summary || '').trim();
        if (state.status !== 'active' || state.activity || !summary) {
          throw new Error('Finishing requires an active run, no pending activity, and a verification summary');
        }

        if (!state.verifyCommand) {
          settle(state, 'done', `finished: ${summary}`);
          return renderStatus(state);
        }

        const cwd = state.verifyCwd || agentCwd(agent);
        const outcome = await withActivity(state, 'verifying', exec.signal, (signal) =>
          runVerification(verifyRunner, state, cwd, config.verifyTimeoutSeconds, signal),
        );
        state.lastVerification = outcome.result;

        if (outcome.result.passed) {
          settle(state, 'done', `finished (verified): ${summary}`);
          return JSON.stringify({
            ...renderStatusObject(state),
            verified: true,
            finished: true,
          });
        }

        if (outcome.blocked) {
          settle(state, 'paused', 'verify-failed');
          return JSON.stringify({
            ...renderStatusObject(state),
            verified: false,
            finished: false,
            blocked: true,
            last_verification: renderVerification(outcome.result),
          });
        }

        // Non-zero exit from the check itself: keep run active so the lead fixes the failure!
        persist(state);
        return JSON.stringify({
          ...renderStatusObject(state),
          verified: false,
          finished: false,
          message: `Operator verification command exited ${outcome.result.exitCode}. Fix the failures and call persistent_finish again.`,
        });
      },
    },
    {
      name: 'persistent_stop',
      description:
        'Stop the active or paused persistent run without claiming completion (e.g. when a human decision is needed or remaining work is out of scope).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['reason'],
        properties: {
          reason: { type: 'string', description: 'Why stopping and what the user must decide or do next.' },
        },
      },
      output: jsonOutput,
      execute(args, exec) {
        const state = stateFor(requireAgent(exec));
        if (!['active', 'paused'].includes(state.status)) throw new Error('No persistent run to stop');
        settle(state, 'stopped', String(args?.reason || 'stopped').trim());
        return renderStatus(state);
      },
    },
  ];

  for (const def of toolDefs) {
    try {
      const dispose = ctx.tools.register(def);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (err) {
      warn(`[dsh-persistent-mode] failed to register ${def.name}: ${err?.message || err}`);
    }
  }

  // Register native `/persistent` slash command when `commands` service is present
  const commands = ctx.get ? ctx.get('commands') : ctx.commands;
  if (commands && typeof commands.register === 'function') {
    try {
      const disposeCmd = commands.register({
        definitionId: 'dsh-persistent-mode',
        name: 'persistent',
        description: 'Control multi-round persistent runs and operator verification gates',
        input: {
          hint: '[status | start [--rounds N] [--minutes M] [--agents K] <objective> | verify [<cmd>|clear] | pause | resume | stop]',
          attachments: false,
        },
        handler(invocation) {
          const agent = invocation?.agent;
          if (!agent) return { kind: 'error', text: 'No active agent in this session.' };
          const state = stateFor(agent);
          const parsed = parsePersistentCommand(invocation.rawInput);
          try {
            switch (parsed.kind) {
              case 'status':
                return { kind: 'success', text: formatHumanStatus('Persistent Mode', state) };
              case 'help':
                return { kind: 'success', text: PERSISTENT_USAGE };
              case 'error':
                return { kind: 'error', text: parsed.message };
              case 'verify-show':
                return {
                  kind: 'success',
                  text: state.verifyCommand
                    ? `Operator verification gate: ${state.verifyCommand}\nCwd: ${state.verifyCwd || agentCwd(agent)}`
                    : 'No operator verification command is configured.\nSet one with: /persistent verify <command>',
                };
              case 'verify-set':
                if (state.status === 'active') {
                  return {
                    kind: 'error',
                    text: 'Pause the active run first (`/persistent pause`) before changing the verification command.',
                  };
                }
                state.verifyCommand = parsed.command;
                state.verifyCwd = agentCwd(agent);
                state.lastVerification = undefined;
                persist(state);
                return {
                  kind: 'success',
                  text: `Operator verification gate configured (immutable by model):\n  Command: ${state.verifyCommand}\n  Cwd: ${state.verifyCwd}`,
                };
              case 'verify-clear':
                if (state.status === 'active') {
                  return {
                    kind: 'error',
                    text: 'Pause the active run first (`/persistent pause`) before clearing the verification command.',
                  };
                }
                state.verifyCommand = undefined;
                state.verifyCwd = undefined;
                state.lastVerification = undefined;
                persist(state);
                return { kind: 'success', text: 'Operator verification gate cleared.' };
              case 'start': {
                startRun(state, parsed);
                queueMicrotask(() => drive(state));
                return { kind: 'success', text: formatHumanStatus('Persistent Mode started', state) };
              }
              case 'pause':
                if (state.status !== 'active') {
                  return { kind: 'error', text: `Cannot pause: current status is "${state.status}".` };
                }
                settle(state, 'paused', parsed.reason);
                return { kind: 'success', text: formatHumanStatus('Persistent Mode paused', state) };
              case 'resume':
                resumeRun(state);
                queueMicrotask(() => drive(state));
                return { kind: 'success', text: formatHumanStatus('Persistent Mode resumed', state) };
              case 'stop':
                if (!['active', 'paused'].includes(state.status)) {
                  return { kind: 'error', text: `No active or paused persistent run to stop (status: "${state.status}").` };
                }
                settle(state, 'stopped', parsed.reason);
                return { kind: 'success', text: formatHumanStatus('Persistent Mode stopped', state) };
              default:
                return { kind: 'error', text: PERSISTENT_USAGE };
            }
          } catch (err) {
            return { kind: 'error', text: err instanceof Error ? err.message : String(err) };
          }
        },
      });
      if (typeof disposeCmd === 'function') disposers.push(disposeCmd);
    } catch (err) {
      warn(`[dsh-persistent-mode] failed to register /persistent command: ${err?.message || err}`);
    }
  }

  // Register bundled skill when `skills` service is present
  const skills = ctx.get ? ctx.get('skills') : ctx.skills;
  if (skills && typeof skills.register === 'function') {
    const skill = readBundledSkill();
    if (skill) {
      try {
        const disposeSkill = skills.register(skill);
        if (typeof disposeSkill === 'function') disposers.push(disposeSkill);
      } catch (err) {
        warn(`[dsh-persistent-mode] failed to register skill: ${err?.message || err}`);
      }
    }
  }

  const cleanup = () => {
    for (const fn of disposers) {
      try {
        fn();
      } catch {}
    }
    for (const state of states.values()) {
      state.activity?.controller?.abort();
    }
    states.clear();
    workers.clear();
  };

  if (typeof ctx.effect === 'function') {
    ctx.effect(function* () {
      ctx.on('agent/status', ({ agent, status }) => {
        if (status !== 'idle') return;
        const state = states.get(agent);
        if (state !== undefined) drive(state);
      });

      ctx.on('session/event', (session, event) => {
        if (event?.type !== 'turn/end') return;
        const agent = ctx.agents.get(session.id);
        if (agent === undefined) return;
        const state = states.get(agent);
        if (state?.status !== 'active') return;
        state.inflight = undefined;

        const kind = event.data?.reason?.kind;
        if (kind === 'error') {
          state.consecutiveErrors += 1;
          if (state.consecutiveErrors >= state.maxConsecutiveErrors) {
            settle(state, 'paused', 'error');
          } else {
            persist(state);
          }
          return;
        }
        state.consecutiveErrors = 0;
        if (kind === 'max-tokens') settle(state, 'paused', 'max-tokens');
        else if (kind === 'aborted') settle(state, 'paused', 'cancelled');
        else persist(state);
      });

      ctx.on('agent/inbox/inserted', ({ agent }) => {
        states.get(agent)?.activity?.wake?.();
      });

      ctx.on('agent/inbox/discarded', ({ agent, message }) => {
        const state = states.get(agent);
        if (state?.inflight?.messageId === message?.id) {
          settle(state, 'paused', 'discarded');
        }
      });

      ctx.on('agent/disposed', ({ agent }) => {
        states.get(agent)?.activity?.controller?.abort();
        states.delete(agent);
      });

      yield cleanup;
    });
  } else {
    ctx.on?.('dispose', cleanup);
  }

  log(
    `[dsh-persistent-mode] ready (${toolDefs.length} tools, command=/persistent, defaultMaxRounds=${config.defaultMaxRounds}, defaultMaxMinutes=${config.defaultMaxMinutes}, verifyTimeout=${config.verifyTimeoutSeconds}s)`,
  );

  return { config, states, store };
}
