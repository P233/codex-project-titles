'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const { createExtensionRuntime } = require('../extension');

test('manual scans apply a documented custom format exactly once end to end', async t => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'codex-project-titles-extension-'));
  const workspacePath = path.join(home, 'demo-project');
  await fsp.mkdir(workspacePath, { recursive: true });
  const id = '11111111-1111-4111-8111-111111111111';
  const currentNames = new Map([[id, 'Fix cache']]);

  const settings = {
    enabled: true,
    format: '[{project}] {date} {time} — {title}',
    sequencePadding: 2,
    projectAliases: {},
    maxTitleLength: 120,
    autoProcessWindowMinutes: 10,
    requireVsCodeSource: true,
    codexExecutable: '/fake/codex',
    pollIntervalMs: 30_000,
    debugLogging: false,
  };
  const commands = new Map();
  const executedCommands = [];
  const informationMessages = [];
  const warningMessages = [];
  const errorMessages = [];
  let configurationListener;
  let nextInputValue;
  const vscode = {
    workspace: {
      workspaceFolders: [{ name: 'demo-project', uri: { fsPath: workspacePath } }],
      getConfiguration() {
        return {
          get(key, fallback) {
            return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback;
          },
        };
      },
      onDidChangeConfiguration(listener) {
        configurationListener = listener;
        return { dispose() {} };
      },
    },
    commands: {
      registerCommand(idValue, callback) {
        commands.set(idValue, callback);
        return { dispose: () => commands.delete(idValue) };
      },
      async executeCommand(idValue) {
        executedCommands.push(idValue);
      },
    },
    window: {
      createOutputChannel() {
        return { appendLine() {}, show() {}, dispose() {} };
      },
      showInformationMessage(message, ...actions) {
        informationMessages.push({ message, actions });
        return Promise.resolve(undefined);
      },
      showWarningMessage(message, ...actions) {
        warningMessages.push({ message, actions });
        return Promise.resolve(undefined);
      },
      showErrorMessage(message) {
        errorMessages.push(message);
        return Promise.resolve(undefined);
      },
      async showQuickPick(items) {
        return items[0];
      },
      async showInputBox() {
        return nextInputValue;
      },
    },
  };
  const context = {
    subscriptions: [],
    globalState: {
      get(key, fallback) {
        return fallback;
      },
    },
  };
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  const appliedNames = [];
  const setAttempts = [];
  const listRequests = [];
  let failNextSet;
  let releaseFirstSet;
  let markFirstSetStarted;
  const synchronizers = [];
  const firstSetStarted = new Promise(resolve => {
    markFirstSetStarted = resolve;
  });
  const firstSetRelease = new Promise(resolve => {
    releaseFirstSet = resolve;
  });
  class FakeAppServerSynchronizer {
    constructor(options) {
      this.options = options;
      this.disposed = false;
      synchronizers.push(this);
    }

    async setThreadName({ threadId, title }) {
      setAttempts.push({ threadId, title });
      if (setAttempts.length === 1) {
        markFirstSetStarted();
        await firstSetRelease;
      }
      if (failNextSet) {
        const error = failNextSet;
        failNextSet = undefined;
        throw error;
      }
      appliedNames.push({ threadId, title });
      currentNames.set(threadId, title);
    }

    async listThreads(options) {
      listRequests.push(options);
      if (options.cursor === 'past-cutoff') {
        assert.fail('automatic discovery paged past the configured update-time cutoff');
      }
      if (options.useStateDbOnly === true) {
        return {
          data: [{
            id,
            cwd: workspacePath,
            ephemeral: false,
            name: currentNames.get(id),
            preview: 'Fix cache',
            updatedAt: Math.floor(Date.now() / 1000),
          }, {
            id: '33333333-3333-4333-8333-333333333333',
            cwd: path.join(home, 'old-project'),
            ephemeral: false,
            name: 'Old session',
            updatedAt: Math.floor((Date.now() - 24 * 60 * 60_000) / 1000),
          }],
          nextCursor: 'past-cutoff',
        };
      }
      if (!options.cursor) {
        return {
          data: [{
            id: '22222222-2222-4222-8222-222222222222',
            cwd: path.join(home, 'other-project'),
            ephemeral: false,
            name: 'Other workspace',
            preview: 'Other workspace',
            updatedAt: Math.floor(Date.now() / 1000),
          }],
          nextCursor: 'next-page',
        };
      }
      return {
        data: [{
          id,
          cwd: workspacePath,
          ephemeral: false,
          name: currentNames.get(id),
          preview: 'Fix cache',
          updatedAt: Math.floor(Date.now() / 1000),
        }],
        nextCursor: null,
      };
    }

    dispose() {
      this.disposed = true;
    }
  }
  const extension = createExtensionRuntime({
    vscode,
    AppServerSynchronizer: FakeAppServerSynchronizer,
  });
  t.after(async () => {
    extension.deactivate();
    assert.equal(synchronizers.at(-1).disposed, true);
    for (const subscription of [...context.subscriptions].reverse()) {
      if (subscription && typeof subscription.dispose === 'function') subscription.dispose();
    }
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    await fsp.rm(home, { recursive: true, force: true });
  });

  extension.activate(context);
  const prefixExisting = commands.get('codexProjectTitles.prefixExisting');
  assert.equal(typeof prefixExisting, 'function');
  const firstPromise = prefixExisting();
  await firstSetStarted;
  const queued = await prefixExisting();
  const resetSequence = commands.get('codexProjectTitles.resetSequence');
  const resetPromise = resetSequence();
  const stateLockWasFree = await Promise.race([
    resetPromise.then(() => true),
    new Promise(resolve => {
      setTimeout(() => resolve(false), 200);
    }),
  ]);
  releaseFirstSet();
  await resetPromise;
  assert.equal(stateLockWasFree, true);
  const first = await firstPromise;
  await new Promise(resolve => {
    setTimeout(resolve, 200);
  });

  assert.equal(first.renamed, 1);
  assert.equal(queued.queued, true);
  const title = currentNames.get(id);
  assert.match(title, /^\[demo-project\] \d{4}-\d{2}-\d{2} \d{2}:\d{2} — Fix cache$/);
  assert.equal(title.split('[demo-project]').length - 1, 1);
  assert.deepEqual(executedCommands, []);
  assert.equal(informationMessages.some(message => message.actions.length), false);
  assert.deepEqual(warningMessages, []);

  const state = JSON.parse(await fsp.readFile(
    path.join(home, 'codex-project-titles', 'state-v2.json'),
    'utf8',
  ));
  assert.equal(state.threads[id].sourceTitle, 'Fix cache');
  assert.equal(state.threads[id].lastAppliedTitle, title);
  assert.equal(state.threads[id].nameSyncStatus, 'synced');
  assert.equal(Object.prototype.hasOwnProperty.call(state.threads[id], 'sqliteStatus'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(state.threads[id], 'id'), false);
  assert.equal(appliedNames.length, 1);
  assert.equal(appliedNames[0].threadId, id);
  assert.equal(appliedNames[0].title, title);

  delete state.threads[id].nameSyncStatus;
  delete state.threads[id].nameSyncRetryCount;
  delete state.threads[id].nameSyncNextRetryAt;
  delete state.threads[id].nameSyncLastAttemptAt;
  state.threads[id].sqliteStatus = 'disabled';
  await fsp.writeFile(
    path.join(home, 'codex-project-titles', 'state-v2.json'),
    JSON.stringify(state, null, 2) + '\n',
    'utf8',
  );

  const repaired = await prefixExisting();
  await new Promise(resolve => {
    setTimeout(resolve, 0);
  });
  assert.equal(repaired.renamed, 0);
  assert.equal(repaired.failed, 0);
  assert.deepEqual(executedCommands, []);
  assert.equal(appliedNames.length, 1);
  const repairedState = JSON.parse(await fsp.readFile(
    path.join(home, 'codex-project-titles', 'state-v2.json'),
    'utf8',
  ));
  assert.equal(repairedState.threads[id].nameSyncStatus, 'synced');
  assert.equal(
    Object.prototype.hasOwnProperty.call(repairedState.threads[id], 'sqliteStatus'),
    false,
  );

  const renameHistorical = commands.get('codexProjectTitles.renameHistorical');
  assert.equal(typeof renameHistorical, 'function');
  const messagesBeforeRename = informationMessages.length;
  nextInputValue = 'Manually renamed history';
  await renameHistorical();

  assert.deepEqual(listRequests.filter(request => request.sourceKinds === undefined
    && request.useStateDbOnly === undefined), [
    { cursor: null, limit: 100 },
    { cursor: 'next-page', limit: 100 },
  ]);
  assert.equal(appliedNames.length, 2);
  assert.deepEqual(appliedNames[1], { threadId: id, title: 'Manually renamed history' });
  assert.equal(informationMessages.length, messagesBeforeRename);
  const manuallyRenamedState = JSON.parse(await fsp.readFile(
    path.join(home, 'codex-project-titles', 'state-v2.json'),
    'utf8',
  ));
  assert.equal(manuallyRenamedState.threads[id].manualName, true);
  assert.equal(manuallyRenamedState.threads[id].sourceTitle, 'Manually renamed history');

  configurationListener({
    affectsConfiguration(key) {
      return key === 'codexProjectTitles';
    },
  });
  await new Promise(resolve => {
    setTimeout(resolve, 200);
  });
  assert.equal(appliedNames.length, 2);

  const explicitlyPrefixed = await prefixExisting();
  assert.equal(explicitlyPrefixed.renamed, 1);
  assert.equal(appliedNames.length, 3);
  assert.match(appliedNames[2].title, /Manually renamed history$/);
  const explicitlyPrefixedState = JSON.parse(await fsp.readFile(
    path.join(home, 'codex-project-titles', 'state-v2.json'),
    'utf8',
  ));
  assert.equal(
    Object.prototype.hasOwnProperty.call(explicitlyPrefixedState.threads[id], 'manualName'),
    false,
  );

  const messagesBeforeFailedRename = informationMessages.length;
  nextInputValue = 'Retryable manual title';
  failNextSet = new Error('temporary app-server failure');
  await renameHistorical();
  assert.equal(errorMessages.length, 1);
  assert.match(errorMessages[0], /temporary app-server failure/);
  assert.equal(informationMessages.length, messagesBeforeFailedRename);
  const failedStatePath = path.join(home, 'codex-project-titles', 'state-v2.json');
  const failedState = JSON.parse(await fsp.readFile(failedStatePath, 'utf8'));
  assert.equal(failedState.threads[id].manualName, undefined);
  assert.equal(failedState.threads[id].pendingNameKind, 'manual');
  assert.equal(failedState.threads[id].pendingTitle, 'Retryable manual title');
  assert.equal(failedState.threads[id].nameSyncStatus, 'failed');

  failedState.threads[id].nameSyncNextRetryAt = 0;
  await fsp.writeFile(failedStatePath, `${JSON.stringify(failedState, null, 2)}\n`, 'utf8');
  configurationListener({
    affectsConfiguration(key) {
      return key === 'codexProjectTitles';
    },
  });
  await new Promise(resolve => {
    setTimeout(resolve, 300);
  });

  assert.equal(currentNames.get(id), 'Retryable manual title');
  assert.deepEqual(setAttempts.at(-1), { threadId: id, title: 'Retryable manual title' });
  const recoveredState = JSON.parse(await fsp.readFile(failedStatePath, 'utf8'));
  assert.equal(recoveredState.threads[id].manualName, true);
  assert.equal(recoveredState.threads[id].sourceTitle, 'Retryable manual title');
  assert.equal(recoveredState.threads[id].pendingTitle, null);
  assert.equal(recoveredState.threads[id].nameSyncStatus, 'synced');
  assert.ok(listRequests.some(request => request.useStateDbOnly === true
    && request.sourceKinds && request.sourceKinds[0] === 'vscode'));
  assert.ok(listRequests.some(request => request.useStateDbOnly === false
    && request.sourceKinds && request.sourceKinds[0] === 'vscode'));

  const subscriptionCount = context.subscriptions.length;
  settings.codexExecutable = '/fake/codex-next';
  configurationListener({
    affectsConfiguration(key) {
      return key === 'codexProjectTitles'
        || key === 'codexProjectTitles.codexExecutable';
    },
  });
  assert.equal(synchronizers.length, 2);
  assert.equal(synchronizers[0].disposed, true);
  assert.equal(synchronizers[1].disposed, false);
  assert.equal(context.subscriptions.length, subscriptionCount);
});
