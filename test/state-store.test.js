'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');

const {
  StateStore,
  ensureThreadSequence,
  migrateLegacyState,
  resetProjectSequence,
} = require('../lib/state-store');

async function makeHome(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'codex-project-titles-state-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  return home;
}

test('migrates v1 sequence assignments into the locked v2 authority', async t => {
  const home = await makeHome(t);
  const store = new StateStore({ home });
  const legacy = {
    sequences: { '/workspace/demo': 3 },
    threads: {
      threadA: { projectKey: '/workspace/demo', seq: 2 },
    },
  };

  await store.withState(legacy, async ({ state, save }) => {
    assert.equal(state.version, 2);
    assert.equal(state.sequences['/workspace/demo'], 3);
    assert.deepEqual(state.threads.threadA, {
      projectKey: '/workspace/demo',
      seq: 2,
      legacy: true,
    });
    await save();
  });

  const persisted = await store.read();
  assert.equal(persisted.threads.threadA.legacy, true);
});

test('filters invalid v1 assignments and persists a readable v2 state', async t => {
  const home = await makeHome(t);
  const store = new StateStore({ home });
  const legacy = {
    sequences: { '/workspace/demo': 0 },
    threads: {
      invalid: { projectKey: '/workspace/demo', seq: 0 },
      valid: { projectKey: '/workspace/demo', seq: 3 },
    },
  };

  const migrated = await store.read(legacy);
  assert.equal(Object.prototype.hasOwnProperty.call(migrated.threads, 'invalid'), false);
  assert.equal(migrated.threads.valid.seq, 3);
  assert.equal(migrated.sequences['/workspace/demo'], 3);

  const restarted = await store.read();
  assert.equal(restarted.threads.valid.seq, 3);
});

test('filters v1 counters outside the safe integer range', () => {
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  const migrated = migrateLegacyState({
    sequences: {
      '/workspace/unsafe': unsafe,
      '/workspace/safe': 3,
    },
    threads: {
      unsafe: { projectKey: '/workspace/unsafe', seq: unsafe },
      safe: { projectKey: '/workspace/safe', seq: 2 },
    },
  });

  assert.equal(Object.prototype.hasOwnProperty.call(migrated.sequences, '/workspace/unsafe'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(migrated.threads, 'unsafe'), false);
  assert.equal(migrated.sequences['/workspace/safe'], 3);
  assert.equal(migrated.threads.safe.seq, 2);
});

test('serializes concurrent state updates from separate store instances', async t => {
  const home = await makeHome(t);
  const first = new StateStore({ home });
  const second = new StateStore({ home });

  await Promise.all([first, second].map(store => store.withState(undefined, async ({ state, save }) => {
    const current = state.sequences['/workspace/demo'] || 0;
    await new Promise(resolve => {
      setTimeout(resolve, 25);
    });
    state.sequences['/workspace/demo'] = current + 1;
    await save();
  })));

  const state = await first.read();
  assert.equal(state.sequences['/workspace/demo'], 2);
});

test('does not steal an old-looking lock from a live extension host', async t => {
  const home = await makeHome(t);
  const directory = path.join(home, 'codex-project-titles');
  const lockPath = path.join(directory, 'writer.lock');
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(lockPath, JSON.stringify({
    token: 'active-writer',
    pid: process.pid,
    createdAt: Date.now() - 60_000,
  }), 'utf8');
  const old = new Date(Date.now() - 60_000);
  await fsp.utimes(lockPath, old, old);
  const store = new StateStore({ home, lockTimeoutMs: 120, staleLockMs: 10 });

  await assert.rejects(store.read(), /Timed out waiting/);
  assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).token, 'active-writer');
});

test('reset preserves existing title ownership while restarting future allocation', async () => {
  const state = {
    version: 2,
    revision: 0,
    sequences: { '/workspace/demo': 4 },
    threads: {
      threadA: { projectKey: '/workspace/demo', seq: 4, sourceTitle: 'Existing' },
    },
  };

  resetProjectSequence(state, '/workspace/demo');
  const next = ensureThreadSequence(state, '/workspace/demo', 'threadB');

  assert.equal(state.threads.threadA.sourceTitle, 'Existing');
  assert.equal(next.seq, 1);
});

test('fails closed instead of repairing malformed persisted sequence state', async t => {
  const home = await makeHome(t);
  const directory = path.join(home, 'codex-project-titles');
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, 'state-v2.json'), JSON.stringify({
    version: 2,
    revision: 1,
    sequences: { '/workspace/demo': '4' },
    threads: {},
  }), 'utf8');
  const store = new StateStore({ home });

  await assert.rejects(store.read(), /Invalid sequence/);
});

test('fails closed instead of replacing missing v2 authority containers', async t => {
  const home = await makeHome(t);
  const directory = path.join(home, 'codex-project-titles');
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, 'state-v2.json'), JSON.stringify({
    version: 2,
    revision: 1,
    sequences: {},
  }), 'utf8');
  const store = new StateStore({ home });

  await assert.rejects(store.read(), /v2 state containers/);
});

test('fails closed for malformed persisted title ownership fields', async t => {
  const home = await makeHome(t);
  const directory = path.join(home, 'codex-project-titles');
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, 'state-v2.json'), JSON.stringify({
    version: 2,
    revision: 1,
    sequences: { '/workspace/demo': 1 },
    threads: {
      threadA: {
        projectKey: '/workspace/demo',
        seq: 1,
        sourceTitle: { unexpected: true },
      },
    },
  }), 'utf8');
  const store = new StateStore({ home });

  await assert.rejects(store.read(), /sourceTitle/);
});

test('fails closed for an unknown persisted name-intent kind', async t => {
  const home = await makeHome(t);
  const directory = path.join(home, 'codex-project-titles');
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, 'state-v2.json'), JSON.stringify({
    version: 2,
    revision: 1,
    sequences: { '/workspace/demo': 1 },
    threads: {
      threadA: {
        projectKey: '/workspace/demo',
        seq: 1,
        pendingTitle: 'Desired title',
        pendingNameKind: 'unknown-kind',
      },
    },
  }), 'utf8');
  const store = new StateStore({ home });

  await assert.rejects(store.read(), /pendingNameKind/);
});

test('fails closed for an unknown persisted name-sync status', async t => {
  const home = await makeHome(t);
  const directory = path.join(home, 'codex-project-titles');
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, 'state-v2.json'), JSON.stringify({
    version: 2,
    revision: 1,
    sequences: { '/workspace/demo': 1 },
    threads: {
      threadA: {
        projectKey: '/workspace/demo',
        seq: 1,
        nameSyncStatus: 'unknown-status',
      },
    },
  }), 'utf8');
  const store = new StateStore({ home });

  await assert.rejects(store.read(), /nameSyncStatus/);
});

test('fails closed for unknown persisted thread fields', async t => {
  const home = await makeHome(t);
  const directory = path.join(home, 'codex-project-titles');
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, 'state-v2.json'), JSON.stringify({
    version: 2,
    revision: 1,
    sequences: { '/workspace/demo': 1 },
    threads: {
      threadA: {
        projectKey: '/workspace/demo',
        seq: 1,
        pendingTitel: 'Typo that must not persist',
      },
    },
  }), 'utf8');
  const store = new StateStore({ home });

  await assert.rejects(store.read(), /Unknown thread state field pendingTitel/);
});

test('fails closed for persisted counters outside the safe integer range', async t => {
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  const cases = [
    {
      label: 'revision',
      state: { version: 2, revision: unsafe, sequences: {}, threads: {} },
      expected: /revision/,
    },
    {
      label: 'sequence',
      state: {
        version: 2,
        revision: 1,
        sequences: { '/workspace/demo': unsafe },
        threads: {},
      },
      expected: /sequence/,
    },
    {
      label: 'legacy SQLite retry counter',
      state: {
        version: 2,
        revision: 1,
        sequences: { '/workspace/demo': 1 },
        threads: {
          threadA: {
            projectKey: '/workspace/demo',
            seq: 1,
            sqliteRetryCount: unsafe,
          },
        },
      },
      expected: /sqliteRetryCount/,
    },
    {
      label: 'app-server retry counter',
      state: {
        version: 2,
        revision: 1,
        sequences: { '/workspace/demo': 1 },
        threads: {
          threadA: {
            projectKey: '/workspace/demo',
            seq: 1,
            nameSyncRetryCount: unsafe,
          },
        },
      },
      expected: /nameSyncRetryCount/,
    },
  ];

  for (const entry of cases) {
    const home = await makeHome(t);
    const directory = path.join(home, 'codex-project-titles');
    await fsp.mkdir(directory, { recursive: true });
    await fsp.writeFile(
      path.join(directory, 'state-v2.json'),
      JSON.stringify(entry.state),
      'utf8',
    );
    const store = new StateStore({ home });
    await assert.rejects(store.read(), entry.expected, entry.label);
  }
});

test('refuses to allocate a duplicate sequence after the safe integer limit', () => {
  const state = {
    version: 2,
    revision: 0,
    sequences: { '/workspace/demo': Number.MAX_SAFE_INTEGER },
    threads: {},
  };

  assert.throws(
    () => ensureThreadSequence(state, '/workspace/demo', 'threadA'),
    /cannot be incremented safely/,
  );
  assert.equal(Object.prototype.hasOwnProperty.call(state.threads, 'threadA'), false);
});

test('refuses to persist a revision that cannot be incremented safely', async t => {
  const home = await makeHome(t);
  const directory = path.join(home, 'codex-project-titles');
  const statePath = path.join(directory, 'state-v2.json');
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(statePath, JSON.stringify({
    version: 2,
    revision: Number.MAX_SAFE_INTEGER,
    sequences: {},
    threads: {},
  }), 'utf8');
  const store = new StateStore({ home });

  await assert.rejects(
    store.withState(undefined, async ({ save }) => save()),
    /revision cannot be incremented safely/,
  );
  assert.equal(JSON.parse(await fsp.readFile(statePath, 'utf8')).revision, Number.MAX_SAFE_INTEGER);
});

test('validates internal thread mutations before saving them', async t => {
  const home = await makeHome(t);
  const store = new StateStore({ home });
  await store.read();

  await assert.rejects(store.withState(undefined, async ({ state, save }) => {
    state.sequences['/workspace/demo'] = 1;
    state.threads.threadA = {
      projectKey: '/workspace/demo',
      seq: 1,
      sourceTitle: { unexpected: true },
    };
    await save();
  }), /sourceTitle/);

  const persisted = await store.read();
  assert.equal(Object.prototype.hasOwnProperty.call(persisted.threads, 'threadA'), false);
});
