/**
 * Operator-only verification gate (`persistent_finish` runs the fixed command
 * configured by `/persistent verify <command>`).
 *
 * Security invariant: no model-callable tool may ever set, alter, or clear
 * `verifyCommand`. Only human `/persistent verify` commands configure it.
 */

import { spawn, execFileSync } from 'node:child_process';

export const DEFAULT_VERIFY_TIMEOUT_SECONDS = 60;
export const MAX_VERIFY_OUTPUT_CHARS = 4000;
const MAX_CAPTURE_BYTES = 256 * 1024;

export function formatVerificationOutput(stdout, stderr) {
  const combined = [stdout, stderr].filter((part) => typeof part === 'string' && part.length > 0).join('\n').trim();
  return combined.length > MAX_VERIFY_OUTPUT_CHARS ? combined.slice(-MAX_VERIFY_OUTPUT_CHARS) : combined;
}

function killProcessTree(child, platform = process.platform) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (platform === 'win32' && child.pid) {
      try {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 3000,
        });
        return;
      } catch {}
    }
    child.kill('SIGKILL');
  } catch {}
}

/**
 * Default local shell runner backed by Node child_process.spawn.
 * Only operator-configured commands from `/persistent verify` reach this runner.
 */
export function createShellVerifyRunner(platform = process.platform) {
  return ({ command, cwd, timeoutMs, signal }) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        return;
      }
      let child;
      try {
        child = spawn(command, {
          cwd,
          shell: true,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        reject(err);
        return;
      }

      let stdout = '';
      let stderr = '';
      let killedByTimeout = false;
      let settled = false;

      const appendBounded = (buf, chunk) => {
        const next = buf + chunk.toString('utf8');
        return next.length > MAX_CAPTURE_BYTES ? next.slice(-MAX_CAPTURE_BYTES) : next;
      };

      child.stdout?.on('data', (chunk) => {
        stdout = appendBounded(stdout, chunk);
      });
      child.stderr?.on('data', (chunk) => {
        stderr = appendBounded(stderr, chunk);
      });

      const onAbort = () => {
        killProcessTree(child, platform);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        killedByTimeout = true;
        killProcessTree(child, platform);
      }, Math.max(1, timeoutMs));
      timer.unref?.();

      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };

      child.on('error', (err) => {
        finish(() => reject(err));
      });

      child.on('close', (code) => {
        finish(() => {
          if (signal?.aborted && !killedByTimeout) {
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
            return;
          }
          resolve({
            code: typeof code === 'number' ? code : -1,
            stdout,
            stderr,
            killed: killedByTimeout,
          });
        });
      });
    });
}

/**
 * Execute the operator-configured verification command bounded by both the verify timeout
 * and the run's remaining wall-clock budget.
 */
export async function runVerification(runner, state, cwd, timeoutSeconds, signal, now = Date.now) {
  const command = state.verifyCommand?.trim();
  if (!command) {
    throw new Error('No operator verification command is configured');
  }

  const deadline = state.startedAt + state.maxMinutes * 60_000;
  const remainingMs = deadline - now();
  if (Number.isFinite(remainingMs) && remainingMs <= 0) {
    return {
      blocked: true,
      result: {
        passed: false,
        exitCode: -1,
        output: '',
        checkedAt: now(),
        timedOut: true,
        error: 'Run wall-clock budget expired before verification could run',
      },
    };
  }
  const configuredMs = Math.max(1, Math.round((timeoutSeconds || DEFAULT_VERIFY_TIMEOUT_SECONDS) * 1000));
  const timeoutMs = Math.max(1, Math.min(configuredMs, Number.isFinite(remainingMs) ? remainingMs : configuredMs));

  try {
    signal?.throwIfAborted();
    const outcome = await runner({ command, cwd, timeoutMs, signal });
    if (signal?.aborted) {
      signal.throwIfAborted();
    }

    const output = formatVerificationOutput(outcome.stdout, outcome.stderr);
    const checkedAt = now();

    if (outcome.killed) {
      return {
        blocked: true,
        result: {
          passed: false,
          exitCode: -1,
          output,
          checkedAt,
          timedOut: true,
          error: `Verification command timed out after ${Math.max(1, Math.ceil(timeoutMs / 1000))}s`,
        },
      };
    }

    if (outcome.code === 126 || outcome.code === 127 || outcome.code < 0) {
      return {
        blocked: true,
        result: {
          passed: false,
          exitCode: outcome.code,
          output,
          checkedAt,
          error: `Verification command could not execute (exit ${outcome.code})`,
        },
      };
    }

    if (outcome.code === 0) {
      return {
        blocked: false,
        result: {
          passed: true,
          exitCode: 0,
          output,
          checkedAt,
        },
      };
    }

    return {
      blocked: false,
      result: {
        passed: false,
        exitCode: outcome.code,
        output,
        checkedAt,
      },
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return {
      blocked: true,
      result: {
        passed: false,
        exitCode: -1,
        output: '',
        checkedAt: now(),
        error: message,
      },
    };
  }
}
