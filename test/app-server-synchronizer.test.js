'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');

const { AppServerSynchronizer } = require('../lib/app-server-synchronizer');

function createFakeProcess(handleMessage) {
  const child = new EventEmitter();
  const messages = [];
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  let input = '';
  const reply = message => {
    setTimeout(() => child.stdout.write(`${JSON.stringify(message)}\n`), 0);
  };
  child.stdin = new Writable({
    write(chunk, encoding, callback) {
      input += chunk.toString();
      for (;;) {
        const newline = input.indexOf('\n');
        if (newline < 0) break;
        const line = input.slice(0, newline);
        input = input.slice(newline + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        messages.push(message);
        handleMessage(message, reply, child);
      }
      callback();
    },
  });
  child.kill = () => {
    if (child.killed) return false;
    child.killed = true;
    child.stdin.destroy();
    child.stdout.end();
    child.stderr.end();
    setTimeout(() => child.emit('exit', null, 'SIGTERM'), 0);
    return true;
  };
  return { child, messages };
}

function successfulServer() {
  return createFakeProcess((message, reply) => {
    if (message.method === 'initialize') reply({ id: message.id, result: {} });
    if (message.method === 'thread/name/set') reply({ id: message.id, result: {} });
  });
}

test('initializes one Codex app-server and sets names through the official request', async () => {
  const server = successfulServer();
  const spawns = [];
  const synchronizer = new AppServerSynchronizer({
    executable: '/opt/codex',
    clientVersion: '0.3.0-test',
    spawn(executable, args, options) {
      spawns.push({ executable, args, options });
      return server.child;
    },
  });

  await synchronizer.setThreadName({ threadId: 'thread-a', title: 'Prefixed title' });
  await synchronizer.setThreadName({ threadId: 'thread-b', title: 'Second title' });

  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0], {
    executable: '/opt/codex',
    args: ['app-server'],
    options: { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  });
  assert.deepEqual(server.messages, [
    {
      method: 'initialize',
      id: 1,
      params: {
        clientInfo: {
          name: 'codex_project_titles',
          title: 'Codex Project Titles',
          version: '0.3.0-test',
        },
      },
    },
    { method: 'initialized', params: {} },
    {
      method: 'thread/name/set',
      id: 2,
      params: { threadId: 'thread-a', name: 'Prefixed title' },
    },
    {
      method: 'thread/name/set',
      id: 3,
      params: { threadId: 'thread-b', name: 'Second title' },
    },
  ]);

  synchronizer.dispose();
  assert.equal(server.child.killed, true);
});

test('lists threads through the official paginated request with bounded discovery filters', async t => {
  const server = createFakeProcess((message, reply) => {
    if (message.method === 'initialize') reply({ id: message.id, result: {} });
    if (message.method === 'thread/list') {
      reply({
        id: message.id,
        result: {
          data: [{ id: 'thread-a', cwd: '/workspace/demo', preview: 'Fix cache' }],
          nextCursor: 'next-page',
        },
      });
    }
  });
  const synchronizer = new AppServerSynchronizer({ spawn: () => server.child });
  t.after(() => synchronizer.dispose());

  const page = await synchronizer.listThreads({
    cursor: null,
    limit: 50,
    sourceKinds: ['vscode'],
    useStateDbOnly: true,
  });

  assert.deepEqual(page, {
    data: [{ id: 'thread-a', cwd: '/workspace/demo', preview: 'Fix cache' }],
    nextCursor: 'next-page',
  });
  assert.deepEqual(server.messages[2], {
    method: 'thread/list',
    id: 2,
    params: {
      archived: false,
      cursor: null,
      limit: 50,
      sortDirection: 'desc',
      sortKey: 'updated_at',
      sourceKinds: ['vscode'],
      useStateDbOnly: true,
    },
  });
});

test('surfaces app-server protocol errors without reporting a successful rename', async t => {
  const server = createFakeProcess((message, reply) => {
    if (message.method === 'initialize') reply({ id: message.id, result: {} });
    if (message.method === 'thread/name/set') {
      reply({ id: message.id, error: { code: -32602, message: 'invalid thread id' } });
    }
  });
  const synchronizer = new AppServerSynchronizer({ spawn: () => server.child });
  t.after(() => synchronizer.dispose());

  await assert.rejects(
    synchronizer.setThreadName({ threadId: 'missing', title: 'Title' }),
    /thread\/name\/set failed \(-32602\): invalid thread id/,
  );
});

test('rejects an interrupted request and starts a fresh app-server on retry', async t => {
  let spawnCount = 0;
  let first;
  let second;
  const synchronizer = new AppServerSynchronizer({
    spawn() {
      spawnCount++;
      const server = createFakeProcess((message, reply, child) => {
        if (message.method === 'initialize') reply({ id: message.id, result: {} });
        if (message.method === 'thread/name/set') {
          if (spawnCount === 1) setTimeout(() => child.emit('exit', 1, null), 0);
          else reply({ id: message.id, result: {} });
        }
      });
      if (spawnCount === 1) first = server;
      else second = server;
      return server.child;
    },
  });
  t.after(() => synchronizer.dispose());

  await assert.rejects(
    synchronizer.setThreadName({ threadId: 'thread-a', title: 'First' }),
    /exited with code 1/,
  );
  await synchronizer.setThreadName({ threadId: 'thread-a', title: 'Retry' });

  assert.equal(spawnCount, 2);
  assert.equal(first.messages.filter(message => message.method === 'thread/name/set').length, 1);
  assert.equal(second.messages.filter(message => message.method === 'thread/name/set').length, 1);
});

test('times out a stalled initialization and terminates its process', async () => {
  const server = createFakeProcess(() => {});
  const synchronizer = new AppServerSynchronizer({
    requestTimeoutMs: 20,
    spawn: () => server.child,
  });

  await assert.rejects(
    synchronizer.setThreadName({ threadId: 'thread-a', title: 'Title' }),
    /request timed out: initialize/,
  );
  assert.equal(server.child.killed, true);
});
