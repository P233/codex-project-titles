'use strict';

const fsp = require('fs').promises;
const path = require('path');
const { randomUUID } = require('crypto');
const { validateThread } = require('./thread-state');

/** @import { PersistedState, ThreadState } from './thread-state-types' */

const STATE_VERSION = 2;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !error || error.code !== 'ESRCH';
  }
}

/** @returns {PersistedState} */
function createEmptyState() {
  return {
    version: STATE_VERSION,
    revision: 0,
    sequences: {},
    threads: {},
  };
}

/**
 * @param {unknown} legacyState
 * @returns {PersistedState}
 */
function migrateLegacyState(legacyState) {
  const state = createEmptyState();
  if (!isRecord(legacyState)) return state;
  if (isRecord(legacyState.sequences)) {
    for (const [projectKey, value] of Object.entries(legacyState.sequences)) {
      if (isNonNegativeSafeInteger(value)) state.sequences[projectKey] = value;
    }
  }
  if (isRecord(legacyState.threads)) {
    for (const [threadId, info] of Object.entries(legacyState.threads)) {
      if (!isRecord(info)
        || typeof info.projectKey !== 'string'
        || !info.projectKey
        || !isNonNegativeSafeInteger(info.seq)
        || info.seq < 1) continue;
      state.threads[threadId] = {
        projectKey: info.projectKey,
        seq: info.seq,
        legacy: true,
      };
      state.sequences[info.projectKey] = Math.max(
        state.sequences[info.projectKey] || 0,
        info.seq,
      );
    }
  }
  return normalizeState(state);
}

/**
 * @param {unknown} value
 * @returns {PersistedState}
 */
function normalizeState(value) {
  if (!isRecord(value)) {
    throw new Error('Unsupported Codex Project Titles state version: undefined');
  }
  if (value.version !== STATE_VERSION) {
    throw new Error(`Unsupported Codex Project Titles state version: ${value.version}`);
  }
  if (!isRecord(value.sequences) || !isRecord(value.threads)) {
    throw new Error('Invalid Codex Project Titles v2 state containers.');
  }
  if (!isNonNegativeSafeInteger(value.revision)) {
    throw new Error('Invalid Codex Project Titles state revision.');
  }
  for (const [projectKey, sequence] of Object.entries(value.sequences)) {
    if (!isNonNegativeSafeInteger(sequence)) {
      throw new Error(`Invalid sequence for project ${projectKey}.`);
    }
  }
  for (const [threadId, thread] of Object.entries(value.threads)) {
    validateThread(threadId, thread);
  }
  return /** @type {PersistedState} */ (/** @type {unknown} */ (value));
}

/**
 * @param {PersistedState} state
 * @param {string} projectKey
 * @param {string} threadId
 * @returns {ThreadState}
 */
function ensureThreadSequence(state, projectKey, threadId) {
  const existing = state.threads[threadId];
  if (existing) {
    if (!Number.isSafeInteger(existing.seq) || existing.seq < 1) {
      throw new Error(`Invalid thread state for ${threadId}.`);
    }
    return existing;
  }
  const current = state.sequences[projectKey] || 0;
  if (!isNonNegativeSafeInteger(current)) {
    throw new Error(`Invalid sequence for project ${projectKey}.`);
  }
  if (current === Number.MAX_SAFE_INTEGER) {
    throw new Error(`Sequence for project ${projectKey} cannot be incremented safely.`);
  }
  const seq = current + 1;
  state.sequences[projectKey] = seq;
  const thread = { projectKey, seq };
  state.threads[threadId] = thread;
  return thread;
}

/**
 * @param {PersistedState} state
 * @param {string} projectKey
 */
function resetProjectSequence(state, projectKey) {
  state.sequences[projectKey] = 0;
}

class StateStore {
  /**
   * @param {{home?: string, lockTimeoutMs?: number, staleLockMs?: number}} [options]
   */
  constructor({ home, lockTimeoutMs = 10_000, staleLockMs = 120_000 } = {}) {
    if (!home) throw new Error('StateStore requires a Codex home path.');
    this.directory = path.join(home, 'codex-project-titles');
    this.statePath = path.join(this.directory, 'state-v2.json');
    this.lockPath = path.join(this.directory, 'writer.lock');
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
  }

  /**
   * @param {unknown} legacyState
   * @returns {Promise<PersistedState>}
   */
  async read(legacyState) {
    const release = await this.#acquireLock();
    try {
      const loaded = await this.#readUnlocked(legacyState);
      if (loaded.needsSave) await this.#saveUnlocked(loaded.state);
      return JSON.parse(JSON.stringify(loaded.state));
    } finally {
      await release();
    }
  }

  /**
   * @template Result
   * @param {unknown} legacyState
   * @param {(transaction: {state: PersistedState, save: () => Promise<void>}) => Result | Promise<Result>} callback
   * @returns {Promise<Result>}
   */
  async withState(legacyState, callback) {
    const release = await this.#acquireLock();
    try {
      const loaded = await this.#readUnlocked(legacyState);
      if (loaded.needsSave) await this.#saveUnlocked(loaded.state);
      return await callback({
        state: loaded.state,
        save: () => this.#saveUnlocked(loaded.state),
      });
    } finally {
      await release();
    }
  }

  /**
   * @param {unknown} legacyState
   * @returns {Promise<{state: PersistedState, needsSave: boolean}>}
   */
  async #readUnlocked(legacyState) {
    try {
      const text = await fsp.readFile(this.statePath, 'utf8');
      return { state: normalizeState(JSON.parse(text)), needsSave: false };
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { state: migrateLegacyState(legacyState), needsSave: true };
      }
      throw new Error(`Failed to read ${this.statePath}: ${error.message}`, { cause: error });
    }
  }

  /** @param {PersistedState} state */
  async #saveUnlocked(state) {
    state.version = STATE_VERSION;
    normalizeState(state);
    if (state.revision === Number.MAX_SAFE_INTEGER) {
      throw new Error('Codex Project Titles state revision cannot be incremented safely.');
    }
    state.revision += 1;
    await this.#ensurePrivateDirectory();
    const temporaryPath = path.join(
      this.directory,
      `.state-v2-${process.pid}-${randomUUID()}.tmp`,
    );
    let handle;
    try {
      handle = await fsp.open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(state, null, 2) + '\n', 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fsp.rename(temporaryPath, this.statePath);
    } finally {
      if (handle) await handle.close().catch(() => {});
      await fsp.unlink(temporaryPath).catch(error => {
        if (error && error.code !== 'ENOENT') throw error;
      });
    }
  }

  async #acquireLock() {
    await this.#ensurePrivateDirectory();
    const token = `${process.pid}-${Date.now()}-${randomUUID()}`;
    const deadline = Date.now() + this.lockTimeoutMs;
    while (Date.now() < deadline) {
      let handle;
      let ownsLock = false;
      try {
        handle = await fsp.open(this.lockPath, 'wx', 0o600);
        ownsLock = true;
        await handle.writeFile(JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }), 'utf8');
        await handle.sync();
        await handle.close();
        handle = undefined;
        const heartbeat = setInterval(() => {
          const now = new Date();
          fsp.utimes(this.lockPath, now, now).catch(() => {});
        }, Math.min(10_000, Math.max(1_000, Math.floor(this.staleLockMs / 4))));
        if (heartbeat.unref) heartbeat.unref();
        return async () => {
          clearInterval(heartbeat);
          let owner;
          try {
            owner = JSON.parse(await fsp.readFile(this.lockPath, 'utf8'));
          } catch (error) {
            if (error && error.code === 'ENOENT') return;
            throw error;
          }
          if (owner && owner.token === token) await fsp.unlink(this.lockPath);
        };
      } catch (error) {
        if (handle) await handle.close().catch(() => {});
        if (ownsLock) {
          await fsp.unlink(this.lockPath).catch(unlinkError => {
            if (unlinkError && unlinkError.code !== 'ENOENT') throw unlinkError;
          });
        }
        if (!error || error.code !== 'EEXIST') throw error;
        await this.#removeStaleLock(token);
        await new Promise(resolve => {
          setTimeout(resolve, 40);
        });
      }
    }
    throw new Error(`Timed out waiting for Codex Project Titles state lock: ${this.lockPath}`);
  }

  async #removeStaleLock(token) {
    let stat;
    try {
      stat = await fsp.stat(this.lockPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      throw error;
    }
    if (Date.now() - stat.mtimeMs <= this.staleLockMs) return;
    try {
      const owner = JSON.parse(await fsp.readFile(this.lockPath, 'utf8'));
      if (processIsAlive(owner.pid)) return;
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      if (!(error instanceof SyntaxError)) throw error;
    }
    const stalePath = path.join(this.directory, `.writer-stale-${token}`);
    try {
      await fsp.rename(this.lockPath, stalePath);
      await fsp.unlink(stalePath);
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
    }
  }

  async #ensurePrivateDirectory() {
    await fsp.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await fsp.chmod(this.directory, 0o700);
  }
}

module.exports = {
  StateStore,
  createEmptyState,
  ensureThreadSequence,
  migrateLegacyState,
  resetProjectSequence,
};
