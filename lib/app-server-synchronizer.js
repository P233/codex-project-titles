'use strict';

const cp = require('child_process');
const readline = require('readline');

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_STDERR_LENGTH = 4096;

class AppServerSynchronizer {
  /**
   * @param {{executable?: string, clientVersion?: string, requestTimeoutMs?: number, spawn?: typeof cp.spawn, log?: (message: string, force?: boolean) => void}} [options]
   */
  constructor({
    executable = 'codex',
    clientVersion = '0.0.0',
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    spawn = cp.spawn,
    log = () => {},
  } = {}) {
    if (typeof executable !== 'string' || !executable.trim()) {
      throw new Error('AppServerSynchronizer requires a Codex executable.');
    }
    if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
      throw new Error('AppServerSynchronizer requires a positive request timeout.');
    }
    this.executable = executable.trim();
    this.clientVersion = String(clientVersion || '0.0.0');
    this.requestTimeoutMs = requestTimeoutMs;
    this.spawn = spawn;
    this.log = log;
    this.nextRequestId = 0;
    this.pending = new Map();
    this.child = undefined;
    this.lineReader = undefined;
    this.readyPromise = undefined;
    this.stderr = '';
    this.disposed = false;
  }

  /** @param {{threadId: string, title: string}} options */
  async setThreadName({ threadId, title }) {
    if (typeof threadId !== 'string' || !threadId.trim()) {
      throw new Error('Codex thread id is required.');
    }
    if (typeof title !== 'string' || !title.trim()) {
      throw new Error('Codex thread title is required.');
    }
    const child = await this.#ensureReady();
    await this.#request(child, 'thread/name/set', {
      threadId: threadId.trim(),
      name: title.trim(),
    });
  }

  /**
   * @param {{cursor?: string | null, limit?: number, sourceKinds?: string[], useStateDbOnly?: boolean}} [options]
   */
  async listThreads({
    cursor = null,
    limit = 100,
    sourceKinds,
    useStateDbOnly,
  } = {}) {
    if (cursor !== null && (typeof cursor !== 'string' || !cursor)) {
      throw new Error('Codex thread cursor must be a non-empty string or null.');
    }
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('Codex thread page size must be a positive safe integer.');
    }
    if (sourceKinds !== undefined
      && (!Array.isArray(sourceKinds)
        || sourceKinds.some(kind => typeof kind !== 'string' || !kind))) {
      throw new Error('Codex thread source kinds must be an array of non-empty strings.');
    }
    if (useStateDbOnly !== undefined && typeof useStateDbOnly !== 'boolean') {
      throw new Error('Codex state database filter must be a boolean.');
    }
    const child = await this.#ensureReady();
    /** @type {Record<string, unknown>} */
    const params = {
      archived: false,
      cursor,
      limit,
      sortDirection: 'desc',
      sortKey: 'updated_at',
    };
    if (sourceKinds !== undefined) params.sourceKinds = sourceKinds;
    if (useStateDbOnly !== undefined) params.useStateDbOnly = useStateDbOnly;
    const result = await this.#request(child, 'thread/list', params);
    if (!result || !Array.isArray(result.data)) {
      throw new Error('Codex app-server returned an invalid thread list.');
    }
    const nextCursor = result.nextCursor === undefined ? null : result.nextCursor;
    if (nextCursor !== null && (typeof nextCursor !== 'string' || !nextCursor)) {
      throw new Error('Codex app-server returned an invalid thread cursor.');
    }
    return { data: result.data, nextCursor };
  }

  dispose() {
    this.disposed = true;
    const child = this.child;
    if (!child) return;
    this.#failChild(child, new Error('Codex app-server synchronizer disposed.'));
    if (!child.killed) child.kill();
  }

  async #ensureReady() {
    if (this.disposed) throw new Error('Codex app-server synchronizer is disposed.');
    if (!this.readyPromise) {
      this.readyPromise = this.#start().catch(error => {
        this.readyPromise = undefined;
        throw error;
      });
    }
    return this.readyPromise;
  }

  async #start() {
    let child;
    try {
      child = this.spawn(this.executable, ['app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      throw new Error(`Could not start Codex app-server: ${error.message}`, { cause: error });
    }
    this.child = child;
    this.stderr = '';
    this.lineReader = readline.createInterface({ input: child.stdout });
    this.lineReader.on('line', line => this.#handleLine(child, line));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      this.stderr = `${this.stderr}${chunk}`.slice(-MAX_STDERR_LENGTH);
    });
    child.stdin.on('error', error => this.#terminate(child, error));
    child.once('error', error => this.#terminate(child, error));
    child.once('exit', (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code}`;
      this.#failChild(child, this.#processError(`Codex app-server exited with ${detail}`));
    });

    try {
      await this.#request(child, 'initialize', {
        clientInfo: {
          name: 'codex_project_titles',
          title: 'Codex Project Titles',
          version: this.clientVersion,
        },
      });
      if (child !== this.child) throw new Error('Codex app-server stopped during initialization.');
      this.#write(child, { method: 'initialized', params: {} });
      return child;
    } catch (error) {
      this.#terminate(child, error);
      throw error;
    }
  }

  #request(child, method, params) {
    const id = ++this.nextRequestId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        const error = this.#processError(`Codex app-server request timed out: ${method}`);
        reject(error);
        this.#terminate(child, error);
      }, this.requestTimeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(String(id), { child, method, resolve, reject, timer });
      try {
        this.#write(child, { method, id, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(String(id));
        reject(error);
        this.#terminate(child, error);
      }
    });
  }

  #write(child, message) {
    if (child !== this.child || !child.stdin.writable) {
      throw new Error('Codex app-server is not writable.');
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #handleLine(child, line) {
    if (child !== this.child || !line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.log(`Ignored malformed Codex app-server output: ${error.message}`);
      return;
    }
    if (message.id === undefined || message.id === null) return;
    const key = String(message.id);
    const request = this.pending.get(key);
    if (!request || request.child !== child) return;
    clearTimeout(request.timer);
    this.pending.delete(key);
    if (message.error) {
      const code = message.error.code === undefined ? '' : ` (${message.error.code})`;
      request.reject(new Error(
        `Codex app-server ${request.method} failed${code}: ${message.error.message || 'unknown error'}`,
      ));
      return;
    }
    request.resolve(message.result);
  }

  #processError(message) {
    const detail = this.stderr.trim();
    return new Error(detail ? `${message}: ${detail}` : message);
  }

  #terminate(child, error) {
    this.#failChild(child, this.#processError(error.message || String(error)));
    if (!child.killed) child.kill();
  }

  #failChild(child, error) {
    if (child !== this.child) return;
    this.child = undefined;
    this.readyPromise = undefined;
    if (this.lineReader) this.lineReader.close();
    this.lineReader = undefined;
    for (const [id, request] of this.pending) {
      if (request.child !== child) continue;
      clearTimeout(request.timer);
      this.pending.delete(id);
      request.reject(error);
    }
    this.log(error.message, true);
  }
}

module.exports = { AppServerSynchronizer };
