/**
 * Restart-safe per-session JSON persistence for dsh-persistent-mode.
 *
 * Stores snapshots under `${DSH_HOME || ~/.dsh}/state/persistent-mode/<safeId>.json`
 * via atomic same-directory temp write + rename. Active runs restored after a
 * process restart always resume as `paused` with reason `restarted` (never auto-running).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { serializeState } from './state.mjs';

export function defaultStateDir() {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'state', 'persistent-mode');
}

function safeFileForSession(dir, sessionId) {
  const raw = String(sessionId || 'default');
  const slug = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return path.join(dir, `${slug}-${hash}.json`);
}

export class StateStore {
  constructor({ dir = defaultStateDir(), enabled = true, log = () => {} } = {}) {
    this.dir = dir;
    this.enabled = enabled !== false;
    this.log = log;
  }

  load(sessionId) {
    if (!this.enabled || !sessionId) return undefined;
    const file = safeFileForSession(this.dir, sessionId);
    try {
      if (!fs.existsSync(file)) return undefined;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      this.log(`[dsh-persistent-mode] failed to read state for ${sessionId}: ${err?.message || err}`);
      return undefined;
    }
  }

  save(sessionId, state) {
    if (!this.enabled || !sessionId || !state) return;
    const file = safeFileForSession(this.dir, sessionId);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const payload = JSON.stringify(serializeState(state), null, 2) + '\n';
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, file);
    } catch (err) {
      this.log(`[dsh-persistent-mode] failed to persist state for ${sessionId}: ${err?.message || err}`);
    }
  }

  delete(sessionId) {
    if (!this.enabled || !sessionId) return;
    const file = safeFileForSession(this.dir, sessionId);
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {}
  }
}
