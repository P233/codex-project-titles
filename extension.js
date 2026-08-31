'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const { randomUUID } = require('crypto');
const { isDeepStrictEqual, promisify } = require('util');
const { planTitleUpdate } = require('./lib/title-policy');
const {
  StateStore,
  ensureThreadSequence,
  resetProjectSequence,
} = require('./lib/state-store');
const { AppServerSynchronizer } = require('./lib/app-server-synchronizer');
const {
  cancelNameIntent,
  claimNameIntent,
  completeNameIntent,
  failNameIntent,
  hasActiveNameClaim,
  markNameSynchronized,
  nameIntent,
  reconcileNameIntent,
  stageAutomaticNameIntent,
  stageManualNameIntent,
} = require('./lib/name-sync-state');
const manifest = require('./package.json');

const execFile = promisify(cp.execFile);
const LEGACY_STATE_KEY = 'codexProjectTitles.state.v1';
const HISTORY_PAGE_SIZE = 100;
const MAX_HISTORY_PAGES = 100;
const NAME_SYNC_LEASE_MS = 15_000;

/**
 * @param {{vscode?: typeof import('vscode'), StateStore?: typeof StateStore, AppServerSynchronizer?: typeof AppServerSynchronizer}} [dependencies]
 */
function createExtensionRuntime({
  vscode,
  StateStore: StateStoreClass = StateStore,
  AppServerSynchronizer: AppServerSynchronizerClass = AppServerSynchronizer,
} = {}) {
  if (!vscode) throw new Error('createExtensionRuntime requires the VS Code API.');

  let output;
  let pollTimer;
  let scanTimer;
  let scanTimerDueAt = 0;
  let sessionWatcher;
  let indexWatcher;
  let scanRunning = false;
  let deactivating = false;
  let queuedScanOptions;
  let scheduledScanOptions;
  let activationTime = Date.now();
  let stateStore;
  let nameSynchronizer;
  let lastNameSyncStatus = 'not-attempted';

  function cfg() {
    return vscode.workspace.getConfiguration('codexProjectTitles');
  }

  function codexHome() {
    return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  }

  function log(message, force = false) {
    if (!output) return;
    if (force || cfg().get('debugLogging', false)) {
      output.appendLine(`[${new Date().toISOString()}] ${message}`);
    }
  }

  function normalizePath(input) {
    if (!input) return '';
    let value = path.resolve(input);
    try {
      value = fs.realpathSync.native(value);
    } catch (_) {}
    if (process.platform === 'win32') value = value.toLowerCase();
    const root = path.parse(value).root;
    while (value.length > root.length && /[\\/]$/.test(value)) value = value.slice(0, -1);
    return value;
  }

  function workspaceMatch(cwd) {
    const folders = vscode.workspace.workspaceFolders || [];
    const normalizedCwd = normalizePath(cwd);
    let best;
    for (const folder of folders) {
      const root = normalizePath(folder.uri.fsPath);
      const rel = path.relative(root, normalizedCwd);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        if (!best || root.length > best.root.length) best = { folder, root, cwd: normalizedCwd };
      }
    }
    return best;
  }

  function getAlias(match) {
    const aliases = cfg().get('projectAliases', {}) || {};
    const byPath = aliases[match.root];
    if (typeof byPath === 'string' && byPath.trim()) return byPath.trim();
    const byName = aliases[match.folder.name];
    if (typeof byName === 'string' && byName.trim()) return byName.trim();
    return match.folder.name;
  }

  async function getBranch(cwd) {
    try {
      const { stdout } = await execFile('git', ['-C', cwd, 'branch', '--show-current'], {
        timeout: 1500,
        windowsHide: true,
      });
      return stdout.trim();
    } catch (_) {
      return '';
    }
  }

  function formatDate(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function formatTime(date) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }

  function legacyState(context) {
    return context.globalState.get(LEGACY_STATE_KEY, { sequences: {}, threads: {} });
  }

  function isPlaceholderTitle(title) {
    const value = String(title || '').trim().toLowerCase();
    return !value
      || value === 'new chat'
      || value === 'new thread'
      || value === 'untitled'
      || value === 'new conversation';
  }

  function needsFreshTitleTokens(thread, currentTitle) {
    if (!thread || thread.legacy || !thread.titleTokens) return true;
    const current = String(currentTitle || '').trim();
    return current !== thread.sourceTitle
      && current !== thread.lastAppliedTitle
      && current !== thread.pendingTitle;
  }

  async function freshTitleTokens(match, format, required) {
    const now = new Date();
    return {
      date: formatDate(now),
      time: formatTime(now),
      branch: required && format.includes('{branch}') ? await getBranch(match.cwd) : '',
    };
  }

  function threadUpdatedMs(thread) {
    const seconds = Number(thread && thread.updatedAt);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : NaN;
  }

  async function listThreadCandidates({ unrestricted, requireVsCode, windowMs }) {
    const items = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    const cutoff = Date.now() - windowMs;
    let cursor = null;
    for (let pageNumber = 0; pageNumber < MAX_HISTORY_PAGES; pageNumber++) {
      const page = await nameSynchronizer.listThreads({
        cursor,
        limit: HISTORY_PAGE_SIZE,
        sourceKinds: requireVsCode ? ['vscode'] : undefined,
        useStateDbOnly: !unrestricted,
      });
      let hasRecentThread = false;
      let reachedCutoff = false;
      for (const thread of page.data) {
        const updatedMs = threadUpdatedMs(thread);
        if (!unrestricted && Number.isFinite(updatedMs) && updatedMs < cutoff) {
          reachedCutoff = true;
          continue;
        }
        if (!thread || typeof thread.id !== 'string' || !thread.id || thread.ephemeral) continue;
        if (typeof thread.cwd !== 'string' || seenIds.has(thread.id)) continue;
        if (!unrestricted && !Number.isFinite(updatedMs)) continue;
        hasRecentThread = true;
        seenIds.add(thread.id);
        items.push(thread);
      }
      if (!page.nextCursor) return { items, truncated: false };
      if (!unrestricted && (reachedCutoff || !hasRecentThread)) {
        return { items, truncated: false };
      }
      if (seenCursors.has(page.nextCursor)) {
        throw new Error('Codex app-server repeated a thread-list cursor.');
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return { items, truncated: true };
  }

  function mergeScanOptions(first = {}, second = {}) {
    return {
      unrestricted: Boolean(first.unrestricted || second.unrestricted),
      interactive: Boolean(first.interactive || second.interactive),
    };
  }

  function threadStateChanged(before, after) {
    return !isDeepStrictEqual(before, after);
  }

  function workspaceProjectKeys() {
    return new Set((vscode.workspace.workspaceFolders || []).map(folder => normalizePath(folder.uri.fsPath)));
  }

  async function preparePendingNameOperation(context, threadId, ignoreBackoff = false) {
    return stateStore.withState(legacyState(context), async ({ state, save }) => {
      const thread = state.threads[threadId];
      if (!nameIntent(thread)) return undefined;
      const claimed = claimNameIntent(thread, {
        claimId: randomUUID(),
        leaseMs: NAME_SYNC_LEASE_MS,
        ignoreBackoff,
      });
      if (!claimed.operation) return undefined;
      state.threads[threadId] = claimed.thread;
      await save();
      return { ...claimed.operation, threadId };
    });
  }

  async function prepareListedThreadOperation(context, {
    currentTitle,
    match,
    request,
    threadId,
    tokens,
  }) {
    return stateStore.withState(legacyState(context), async ({ state, save }) => {
      const before = state.threads[threadId];
      let thread = ensureThreadSequence(state, match.root, threadId);
      const reconciled = reconcileNameIntent(thread, currentTitle);
      thread = reconciled.thread;

      const pending = nameIntent(thread);
      if (pending) {
        if (request.unrestricted) {
          if (hasActiveNameClaim(thread)) {
            if (threadStateChanged(before, thread)) {
              state.threads[threadId] = thread;
              await save();
            }
            return undefined;
          }
          thread = cancelNameIntent(thread);
          delete thread.manualName;
        } else {
          const claimed = claimNameIntent(thread, {
            claimId: randomUUID(),
            leaseMs: NAME_SYNC_LEASE_MS,
          });
          state.threads[threadId] = claimed.thread;
          if (threadStateChanged(before, claimed.thread)) await save();
          return claimed.operation ? { ...claimed.operation, threadId } : undefined;
        }
      }

      if (thread.manualName) {
        if (!request.unrestricted) {
          state.threads[threadId] = thread;
          if (threadStateChanged(before, thread)) await save();
          return undefined;
        }
        thread = { ...thread };
        delete thread.manualName;
      }

      const format = cfg().get('format', '[{project} #{seq}] {title}');
      const plan = planTitleUpdate({
        currentTitle,
        thread,
        projectKey: match.root,
        seq: thread.seq,
        project: getAlias(match),
        format,
        padding: cfg().get('sequencePadding', 2),
        maxLength: cfg().get('maxTitleLength', 120),
        freshTokens: tokens,
      });
      if (!plan.shouldWrite) {
        state.threads[threadId] = markNameSynchronized(plan.thread, Date.now(), false);
        if (threadStateChanged(before, state.threads[threadId])) await save();
        return undefined;
      }

      const staged = stageAutomaticNameIntent(plan.thread, plan);
      const claimed = claimNameIntent(staged, {
        claimId: randomUUID(),
        leaseMs: NAME_SYNC_LEASE_MS,
        ignoreBackoff: request.unrestricted,
      });
      state.threads[threadId] = claimed.thread;
      if (threadStateChanged(before, claimed.thread)) await save();
      return claimed.operation ? { ...claimed.operation, threadId } : undefined;
    });
  }

  async function executeNameOperation(context, operation) {
    let remoteError;
    try {
      await nameSynchronizer.setThreadName({
        threadId: operation.threadId,
        title: operation.title,
      });
    } catch (error) {
      remoteError = error;
    }

    const result = await stateStore.withState(legacyState(context), async ({ state, save }) => {
      const thread = state.threads[operation.threadId];
      const transition = remoteError
        ? failNameIntent(thread, operation)
        : completeNameIntent(thread, operation);
      if (!transition.applied) return { applied: false };
      state.threads[operation.threadId] = transition.thread;
      await save();
      return { applied: true };
    });

    if (remoteError) {
      if (result.applied) lastNameSyncStatus = 'failed';
      log(`Codex app-server title sync failed: ${remoteError.message}`, true);
      return { renamed: 0, failed: result.applied ? 1 : 0, error: remoteError };
    }
    if (result.applied) {
      lastNameSyncStatus = 'synced';
      log('Updated one Codex thread title through Codex app-server.');
    }
    return { renamed: result.applied ? 1 : 0, failed: 0 };
  }

  async function reportScanResult({ renamed, failed }, interactive) {
    const summary = `Codex Project Titles: renamed ${renamed} thread${renamed === 1 ? '' : 's'}`
      + `${failed ? `; ${failed} failed` : ''} in the current workspace.`;
    if (renamed || failed) log(summary, true);
    if (!interactive) return;
    if (failed) {
      await vscode.window.showWarningMessage(summary);
    } else if (renamed === 0) {
      await vscode.window.showInformationMessage(summary);
    }
  }

  async function processThreads(context, options = {}) {
    const request = mergeScanOptions(options);
    if (deactivating) return { renamed: 0, skipped: 0 };
    if (scanRunning) {
      queuedScanOptions = mergeScanOptions(queuedScanOptions, request);
      if (request.interactive) {
        vscode.window.showInformationMessage('Codex Project Titles: scan queued behind the active scan.');
      }
      return { renamed: 0, skipped: 0, queued: true };
    }
    scanRunning = true;
    let renamed = 0;
    let skipped = 0;
    let failed = 0;
    try {
      if (!request.unrestricted && !cfg().get('enabled', true)) return { renamed, skipped, failed };
      if (!(vscode.workspace.workspaceFolders || []).length) return { renamed, skipped, failed };
      const requireVsCode = cfg().get('requireVsCodeSource', true);
      const minutes = cfg().get('autoProcessWindowMinutes', 10);
      const windowMs = minutes * 60 * 1000;
      const snapshot = await stateStore.read(legacyState(context));
      let discovery;
      let discoveryError;
      try {
        discovery = await listThreadCandidates({
          unrestricted: request.unrestricted,
          requireVsCode,
          windowMs,
        });
      } catch (error) {
        discovery = { items: [], truncated: false };
        discoveryError = error;
      }
      if (discovery.truncated) {
        log(`Thread discovery stopped after ${MAX_HISTORY_PAGES * HISTORY_PAGE_SIZE} threads.`, true);
      }

      const processedIds = new Set();
      const format = cfg().get('format', '[{project} #{seq}] {title}');
      for (const externalThread of discovery.items) {
        if (deactivating) break;
        const threadId = externalThread.id;
        const match = workspaceMatch(externalThread.cwd);
        if (!match) { skipped++; continue; }
        const currentTitle = String(externalThread.name || '').trim();
        const snapshotThread = snapshot.threads[threadId];
        const pending = nameIntent(snapshotThread);
        if (!currentTitle) { skipped++; continue; }
        if (!request.unrestricted && isPlaceholderTitle(currentTitle) && !pending) {
          skipped++;
          continue;
        }
        if (!request.unrestricted && !snapshotThread
          && threadUpdatedMs(externalThread) < activationTime - 30_000) {
          skipped++;
          continue;
        }

        processedIds.add(threadId);
        const needsFresh = !pending && needsFreshTitleTokens(snapshotThread, currentTitle);
        const tokens = await freshTitleTokens(match, format, needsFresh);
        const operation = await prepareListedThreadOperation(context, {
          currentTitle,
          match,
          request,
          threadId,
          tokens,
        });
        if (!operation) {
          skipped++;
          continue;
        }
        const outcome = await executeNameOperation(context, operation);
        renamed += outcome.renamed;
        failed += outcome.failed;
      }

      if (!request.unrestricted && !deactivating) {
        const pendingState = await stateStore.read(legacyState(context));
        const projectKeys = workspaceProjectKeys();
        for (const [threadId, thread] of Object.entries(pendingState.threads)) {
          if (processedIds.has(threadId) || !nameIntent(thread)) continue;
          if (!projectKeys.has(thread.projectKey)) continue;
          const operation = await preparePendingNameOperation(context, threadId);
          if (!operation) {
            skipped++;
            continue;
          }
          const outcome = await executeNameOperation(context, operation);
          renamed += outcome.renamed;
          failed += outcome.failed;
        }
      }

      if (discoveryError) throw discoveryError;
      const result = { renamed, skipped, failed };
      reportScanResult(result, request.interactive).catch(error => {
        log(`Could not report the title-sync result: ${error.message}`, true);
      });
      return result;
    } catch (error) {
      log(`Scan failed: ${error.stack || error.message}`, true);
      if (request.interactive) {
        vscode.window.showErrorMessage(`Codex Project Titles failed: ${error.message}`);
      }
      return { renamed, skipped, failed, error };
    } finally {
      scanRunning = false;
      if (!deactivating && queuedScanOptions) {
        const queued = queuedScanOptions;
        queuedScanOptions = undefined;
        scheduleScan(context, 100, queued);
      } else if (deactivating) {
        queuedScanOptions = undefined;
      }
    }
  }

  function scheduleScan(context, delay = 250, options = {}) {
    if (deactivating) return;
    scheduledScanOptions = mergeScanOptions(scheduledScanOptions, options);
    const dueAt = Date.now() + delay;
    if (scanTimer && dueAt >= scanTimerDueAt) return;
    if (scanTimer) clearTimeout(scanTimer);
    scanTimerDueAt = dueAt;
    scanTimer = setTimeout(() => {
      scanTimer = undefined;
      scanTimerDueAt = 0;
      const scheduled = scheduledScanOptions;
      scheduledScanOptions = undefined;
      processThreads(context, scheduled).catch(error => log(`Scheduled scan failed: ${error.message}`, true));
    }, Math.max(0, dueAt - Date.now()));
  }

  function startPoller(context) {
    if (pollTimer) clearInterval(pollTimer);
    const interval = cfg().get('pollIntervalMs', 2500);
    pollTimer = setInterval(() => processThreads(context).catch(error => {
      log(`Polling scan failed: ${error.message}`, true);
    }), interval);
    if (pollTimer.unref) pollTimer.unref();
  }

  function closeWatchers() {
    if (sessionWatcher) {
      sessionWatcher.close();
      sessionWatcher = undefined;
    }
    if (indexWatcher) {
      indexWatcher.close();
      indexWatcher = undefined;
    }
  }

  function startWatchers(context) {
    const home = codexHome();
    const indexPath = path.join(home, 'session_index.jsonl');
    const sessionsPath = path.join(home, 'sessions');

    try {
      indexWatcher = fs.watch(path.dirname(indexPath), { persistent: false }, (event, filename) => {
        if (!filename || String(filename) === 'session_index.jsonl') scheduleScan(context, 300);
      });
      const watcher = indexWatcher;
      watcher.on('error', error => {
        log(`Codex index watcher stopped: ${error.message}`, true);
        if (indexWatcher === watcher) indexWatcher = undefined;
        watcher.close();
      });
    } catch (error) {
      log(`Could not watch Codex index directory: ${error.message}`);
    }

    try {
      if (fs.existsSync(sessionsPath)) {
        sessionWatcher = fs.watch(sessionsPath, {
          recursive: process.platform === 'darwin' || process.platform === 'win32',
          persistent: false,
        }, () => scheduleScan(context, 500));
        const watcher = sessionWatcher;
        watcher.on('error', error => {
          log(`Codex session watcher stopped: ${error.message}`, true);
          if (sessionWatcher === watcher) sessionWatcher = undefined;
          watcher.close();
        });
      }
    } catch (error) {
      log(`Could not recursively watch Codex sessions: ${error.message}`);
    }

    startPoller(context);
    context.subscriptions.push({
      dispose: () => {
        closeWatchers();
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
        if (scanTimer) {
          clearTimeout(scanTimer);
          scanTimer = undefined;
          scanTimerDueAt = 0;
        }
        scheduledScanOptions = undefined;
        queuedScanOptions = undefined;
      },
    });
  }

  async function showStatus(context) {
    let state;
    try {
      state = await stateStore.read(legacyState(context));
    } catch (error) {
      vscode.window.showErrorMessage(`Codex Project Titles state failed: ${error.message}`);
      return;
    }
    const folders = vscode.workspace.workspaceFolders || [];
    const lines = [
      `Enabled: ${cfg().get('enabled', true)}`,
      `Codex home: ${codexHome()}`,
      `State file: ${stateStore.statePath}`,
      `Workspace folders: ${folders.map(folder => folder.name).join(', ') || '(none)'}`,
      `Tracked threads: ${Object.keys(state.threads).length}`,
      `Format: ${cfg().get('format', '[{project} #{seq}] {title}')}`,
      `Codex executable: ${cfg().get('codexExecutable', 'codex')}`,
      `Last app-server sync status: ${lastNameSyncStatus}`,
    ];
    output.show(true);
    output.appendLine('\n--- Status ---');
    for (const line of lines) output.appendLine(line);
    vscode.window.showInformationMessage('Codex Project Titles status written to the Output panel.');
  }

  async function resetSequence(context) {
    const folders = vscode.workspace.workspaceFolders || [];
    if (!folders.length) return;
    let folder = folders[0];
    if (folders.length > 1) {
      const pick = await vscode.window.showQuickPick(
        folders.map(folder => ({ label: folder.name, folder })),
        { placeHolder: 'Reset sequence for which workspace folder?' },
      );
      if (!pick) return;
      folder = pick.folder;
    }
    if (!folder) return;
    const root = normalizePath(folder.uri.fsPath);
    await stateStore.withState(legacyState(context), async ({ state, save }) => {
      resetProjectSequence(state, root);
      await save();
    });
    vscode.window.showInformationMessage(
      `Codex Project Titles: sequence reset for ${folder.name}. Existing titles are unchanged.`,
    );
  }

  function historicalThreadTitle(thread) {
    return String(thread.name || thread.preview || '').trim() || 'Untitled session';
  }

  function historicalThreadUpdatedAt(thread) {
    const seconds = Number(thread.updatedAt);
    if (!Number.isFinite(seconds)) return 'Unknown update time';
    return new Date(seconds * 1000).toLocaleString();
  }

  async function listHistoricalThreads() {
    const items = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    let cursor = null;
    for (let pageNumber = 0; pageNumber < MAX_HISTORY_PAGES; pageNumber++) {
      const page = await nameSynchronizer.listThreads({ cursor, limit: HISTORY_PAGE_SIZE });
      for (const thread of page.data) {
        if (!thread || typeof thread.id !== 'string' || !thread.id || thread.ephemeral) continue;
        if (typeof thread.cwd !== 'string' || seenIds.has(thread.id)) continue;
        const match = workspaceMatch(thread.cwd);
        if (!match) continue;
        seenIds.add(thread.id);
        const relativeCwd = path.relative(match.root, normalizePath(thread.cwd)) || '.';
        items.push({
          label: historicalThreadTitle(thread),
          description: match.folder.name,
          detail: `${historicalThreadUpdatedAt(thread)} • ${relativeCwd} • ${thread.id}`,
          match,
          thread,
        });
      }
      if (!page.nextCursor) return { items, truncated: false };
      if (seenCursors.has(page.nextCursor)) {
        throw new Error('Codex app-server repeated a thread-list cursor.');
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return { items, truncated: true };
  }

  async function prepareManualNameOperation(context, { projectKey, threadId, title }) {
    const deadline = Date.now() + NAME_SYNC_LEASE_MS + 1000;
    for (;;) {
      const prepared = await stateStore.withState(legacyState(context), async ({ state, save }) => {
        const thread = ensureThreadSequence(state, projectKey, threadId);
        if (hasActiveNameClaim(thread)) {
          return { retryAt: thread.nameSyncNextRetryAt };
        }
        const staged = stageManualNameIntent(thread, title);
        const claimed = claimNameIntent(staged, {
          claimId: randomUUID(),
          leaseMs: NAME_SYNC_LEASE_MS,
          ignoreBackoff: true,
        });
        if (!claimed.operation) return {};
        state.threads[threadId] = claimed.thread;
        await save();
        return { operation: { ...claimed.operation, threadId } };
      });
      if (prepared.operation) return prepared.operation;
      if (!prepared.retryAt || Date.now() >= deadline || deactivating) {
        throw new Error('Another title update is still in progress. Try again in a few seconds.');
      }
      const waitMs = Math.min(250, Math.max(25, prepared.retryAt - Date.now()));
      await new Promise(resolve => {
        setTimeout(resolve, waitMs);
      });
    }
  }

  async function renameHistoricalSession(context) {
    if (!(vscode.workspace.workspaceFolders || []).length) {
      await vscode.window.showInformationMessage(
        'Codex Project Titles: open a workspace before renaming a historical session.',
      );
      return;
    }

    let history;
    try {
      history = await listHistoricalThreads();
    } catch (error) {
      log(`Could not list historical Codex sessions: ${error.message}`, true);
      await vscode.window.showErrorMessage(
        `Codex Project Titles could not list historical sessions: ${error.message}`,
      );
      return;
    }
    if (history.truncated) {
      log(`Historical session picker stopped after ${MAX_HISTORY_PAGES * HISTORY_PAGE_SIZE} threads.`, true);
    }
    if (!history.items.length) {
      await vscode.window.showInformationMessage(
        'Codex Project Titles: no historical sessions were found for the current workspace.',
      );
      return;
    }

    const selected = await vscode.window.showQuickPick(history.items, {
      matchOnDescription: true,
      matchOnDetail: true,
      placeHolder: 'Select a Codex session from the current workspace to rename',
    });
    if (!selected) return;
    const currentTitle = historicalThreadTitle(selected.thread);
    const input = await vscode.window.showInputBox({
      prompt: `Rename Codex session ${selected.thread.id}`,
      title: 'Codex Project Titles: Rename Historical Session',
      value: currentTitle,
      valueSelection: [0, currentTitle.length],
      validateInput(value) {
        return value.trim() ? undefined : 'Enter a non-empty session title.';
      },
    });
    if (input === undefined) return;
    const title = input.trim();
    if (!title || title === currentTitle) return;

    try {
      const operation = await prepareManualNameOperation(context, {
        projectKey: selected.match.root,
        threadId: selected.thread.id,
        title,
      });
      const outcome = await executeNameOperation(context, operation);
      if (outcome.error) throw outcome.error;
      if (!outcome.renamed) throw new Error('The rename was superseded by another title update.');
      log('Renamed one historical Codex session through Codex app-server.', true);
    } catch (error) {
      log(`Historical Codex session rename failed: ${error.message}`, true);
      await vscode.window.showErrorMessage(
        `Codex Project Titles could not rename the selected session: ${error.message}`,
      );
    }
  }

  function activate(context) {
    activationTime = Date.now();
    deactivating = false;
    queuedScanOptions = undefined;
    scheduledScanOptions = undefined;
    output = vscode.window.createOutputChannel('Codex Project Titles');
    context.subscriptions.push(output);
    stateStore = new StateStoreClass({ home: codexHome() });
    nameSynchronizer = new AppServerSynchronizerClass({
      executable: cfg().get('codexExecutable', 'codex'),
      clientVersion: manifest.version,
      log,
    });
    context.subscriptions.push(runtime);

    context.subscriptions.push(vscode.commands.registerCommand(
      'codexProjectTitles.prefixExisting',
      () => processThreads(context, { unrestricted: true, interactive: true }),
    ));
    context.subscriptions.push(vscode.commands.registerCommand(
      'codexProjectTitles.renameHistorical',
      () => renameHistoricalSession(context),
    ));
    context.subscriptions.push(vscode.commands.registerCommand(
      'codexProjectTitles.showStatus',
      () => showStatus(context),
    ));
    context.subscriptions.push(vscode.commands.registerCommand(
      'codexProjectTitles.resetSequence',
      () => resetSequence(context),
    ));
    context.subscriptions.push(vscode.commands.registerCommand(
      'codexProjectTitles.openSettings',
      () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local.codex-project-titles'),
    ));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('codexProjectTitles')) return;
      if (event.affectsConfiguration('codexProjectTitles.pollIntervalMs')) startPoller(context);
      if (event.affectsConfiguration('codexProjectTitles.codexExecutable')) {
        nameSynchronizer.dispose();
        nameSynchronizer = new AppServerSynchronizerClass({
          executable: cfg().get('codexExecutable', 'codex'),
          clientVersion: manifest.version,
          log,
        });
      }
      scheduleScan(context, 100);
    }));

    startWatchers(context);
    scheduleScan(context, 1000);
    log('Codex Project Titles activated.', true);
  }

  function deactivate() {
    deactivating = true;
    closeWatchers();
    if (pollTimer) clearInterval(pollTimer);
    if (scanTimer) clearTimeout(scanTimer);
    pollTimer = undefined;
    scanTimer = undefined;
    scanTimerDueAt = 0;
    queuedScanOptions = undefined;
    scheduledScanOptions = undefined;
    if (nameSynchronizer) nameSynchronizer.dispose();
    nameSynchronizer = undefined;
  }

  const runtime = { activate, deactivate, dispose: deactivate };
  return runtime;
}

/** @type {ReturnType<typeof createExtensionRuntime> | undefined} */
let activeRuntime;

function activate(context) {
  const previous = activeRuntime;
  activeRuntime = undefined;
  if (previous) previous.dispose();
  const runtime = createExtensionRuntime({ vscode: require('vscode') });
  try {
    const result = runtime.activate(context);
    activeRuntime = runtime;
    return result;
  } catch (error) {
    runtime.dispose();
    throw error;
  }
}

function deactivate() {
  const runtime = activeRuntime;
  activeRuntime = undefined;
  if (runtime) runtime.dispose();
}

module.exports = { activate, createExtensionRuntime, deactivate };
