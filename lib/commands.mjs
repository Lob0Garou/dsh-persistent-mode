/**
 * Human-facing `/persistent` slash command parser and formatter for DSH.
 *
 * Grammar:
 *   /persistent [status]
 *   /persistent start [--rounds N] [--minutes M] [--agents K] <objective>
 *   /persistent verify [<command>|clear]
 *   /persistent pause [reason]
 *   /persistent resume
 *   /persistent stop [reason]
 */

export const PERSISTENT_USAGE =
  'Usage: /persistent [status | start [--rounds N] [--minutes M] [--agents K] <objective> | verify [<cmd>|clear] | pause [reason] | resume | stop [reason]]';

function parseStartArgs(raw) {
  const rest = raw.trim();
  const options = {};
  let cursor = rest;

  while (cursor.startsWith('--')) {
    const match = /^--(rounds|minutes|agents)(?:=|\s+)(\S+)(?:\s+([\s\S]*))?$/u.exec(cursor);
    if (!match) {
      return { kind: 'error', message: `Invalid option in /persistent start.\n${PERSISTENT_USAGE}` };
    }
    const [, flag, rawVal, tail = ''] = match;
    const num = Number(rawVal);
    if (flag === 'rounds') {
      if (!Number.isSafeInteger(num) || num < 1) {
        return { kind: 'error', message: `--rounds must be a positive integer (got ${rawVal}).` };
      }
      options.maxRounds = num;
    } else if (flag === 'minutes') {
      if (!Number.isFinite(num) || num <= 0) {
        return { kind: 'error', message: `--minutes must be a positive number (got ${rawVal}).` };
      }
      options.maxMinutes = num;
    } else if (flag === 'agents') {
      if (!Number.isSafeInteger(num) || num < 0) {
        return { kind: 'error', message: `--agents must be a non-negative integer (got ${rawVal}).` };
      }
      options.maxAgents = num;
    }
    cursor = tail.trim();
  }

  if (!cursor) {
    return { kind: 'error', message: `Missing objective.\n${PERSISTENT_USAGE}` };
  }
  return { kind: 'start', objective: cursor, ...options };
}

export function parsePersistentCommand(rawInput) {
  const input = String(rawInput || '').trim();
  if (!input) return { kind: 'status' };

  const firstSpace = input.search(/\s/u);
  const sub = (firstSpace === -1 ? input : input.slice(0, firstSpace)).toLowerCase();
  const tail = firstSpace === -1 ? '' : input.slice(firstSpace).trim();

  switch (sub) {
    case 'status':
      return { kind: 'status' };
    case 'start':
      return parseStartArgs(tail);
    case 'verify':
      if (!tail) return { kind: 'verify-show' };
      if (tail.toLowerCase() === 'clear') return { kind: 'verify-clear' };
      return { kind: 'verify-set', command: tail };
    case 'pause':
      return { kind: 'pause', reason: tail || 'paused by operator' };
    case 'resume':
      return { kind: 'resume' };
    case 'stop':
      return { kind: 'stop', reason: tail || 'stopped by operator' };
    case 'help':
      return { kind: 'help' };
    default:
      return { kind: 'error', message: `Unknown subcommand "${sub}".\n${PERSISTENT_USAGE}` };
  }
}

export function formatHumanStatus(title, state, now = Date.now()) {
  if (!state || state.status === 'idle') {
    const lines = [title, 'Status: idle'];
    if (state?.verifyCommand) {
      lines.push(`Verify gate: ${state.verifyCommand}`);
    }
    lines.push('', PERSISTENT_USAGE);
    return lines.join('\n');
  }
  const elapsedMinutes = Math.max(0, Math.round((now - state.startedAt) / 60_000));
  const remainingMinutes = Math.max(0, Math.round(state.maxMinutes - elapsedMinutes));
  const lines = [
    title,
    `Status: ${state.status}${state.activity ? ` (${state.activity.kind})` : ''}`,
    `Objective: ${state.objective}`,
    `Rounds: ${state.rounds}/${state.maxRounds}`,
    `Budget: ${elapsedMinutes}m elapsed / ${state.maxMinutes}m max (${remainingMinutes}m left)`,
  ];
  if (state.maxAgents > 0) {
    lines.push(`Team workers: ${state.maxAgents - state.agentsUsed}/${state.maxAgents} left (parallel max ${state.maxParallelAgents})`);
  }
  if (state.verifyCommand) {
    lines.push(`Verify gate: ${state.verifyCommand}`);
  }
  if (state.lastVerification) {
    const v = state.lastVerification;
    lines.push(`Last verify: ${v.passed ? 'PASS' : 'FAIL'} (exit ${v.exitCode}${v.timedOut ? ', timed out' : ''})`);
  }
  if (state.reason) {
    lines.push(`Reason: ${state.reason}`);
  }
  return lines.join('\n');
}
