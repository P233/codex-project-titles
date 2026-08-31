'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  claimNameIntent,
  completeNameIntent,
  failNameIntent,
  markNameSynchronized,
  nameIntent,
  reconcileNameIntent,
  stageAutomaticNameIntent,
  stageManualNameIntent,
} = require('../lib/name-sync-state');

const baseThread = {
  projectKey: '/workspace/demo',
  seq: 1,
  sourceTitle: 'Original title',
};

test('failed manual renames remain durable and become manual ownership only after success', () => {
  const staged = stageManualNameIntent(baseThread, 'Desired manual title');
  assert.deepEqual(nameIntent(staged), {
    kind: 'manual',
    title: 'Desired manual title',
    formatKey: null,
    legacy: false,
  });
  assert.equal(staged.manualName, undefined);

  const first = claimNameIntent(staged, {
    claimId: 'claim-1',
    leaseMs: 1000,
    now: 100,
  });
  const failed = failNameIntent(first.thread, first.operation, 200);
  assert.equal(failed.applied, true);
  assert.equal(failed.thread.nameSyncStatus, 'failed');
  assert.equal(failed.thread.pendingTitle, 'Desired manual title');
  assert.equal(failed.thread.manualName, undefined);

  const earlyRetry = claimNameIntent(failed.thread, {
    claimId: 'claim-2',
    leaseMs: 1000,
    now: 1000,
  });
  assert.equal(earlyRetry.operation, undefined);

  const retry = claimNameIntent(failed.thread, {
    claimId: 'claim-3',
    leaseMs: 1000,
    now: 3000,
  });
  const completed = completeNameIntent(retry.thread, retry.operation, 3100);
  assert.equal(completed.applied, true);
  assert.equal(completed.thread.manualName, true);
  assert.equal(completed.thread.sourceTitle, 'Desired manual title');
  assert.equal(completed.thread.pendingTitle, null);
  assert.equal(completed.thread.nameSyncStatus, 'synced');
});

test('legacy failed manual state from version 0.4 is materialized and retried', () => {
  const legacyFailure = {
    ...baseThread,
    manualName: true,
    sourceTitle: 'Legacy desired title',
    nameSyncStatus: 'failed',
    nameSyncNextRetryAt: 0,
  };
  const claimed = claimNameIntent(legacyFailure, {
    claimId: 'legacy-claim',
    leaseMs: 1000,
    now: 100,
  });

  assert.equal(claimed.operation.kind, 'manual');
  assert.equal(claimed.thread.pendingNameKind, 'manual');
  assert.equal(claimed.thread.pendingTitle, 'Legacy desired title');
  const completed = completeNameIntent(claimed.thread, claimed.operation, 200);
  assert.equal(completed.thread.manualName, true);
  assert.equal(completed.thread.sourceTitle, 'Legacy desired title');
});

test('expired claims can be replaced and stale completions cannot clear the newer intent', () => {
  const staged = stageAutomaticNameIntent(baseThread, {
    desiredTitle: '[demo #01] Original title',
    formatKey: 'format-a',
  });
  const first = claimNameIntent(staged, {
    claimId: 'claim-1',
    leaseMs: 100,
    now: 100,
  });
  const second = claimNameIntent(first.thread, {
    claimId: 'claim-2',
    leaseMs: 100,
    now: 201,
  });

  const stale = completeNameIntent(second.thread, first.operation, 220);
  assert.equal(stale.applied, false);
  assert.equal(stale.thread.nameSyncClaimId, 'claim-2');

  const completed = completeNameIntent(stale.thread, second.operation, 230);
  assert.equal(completed.applied, true);
  assert.equal(completed.thread.lastAppliedTitle, '[demo #01] Original title');
  assert.equal(completed.thread.pendingTitle, null);
});

test('an authoritative current title reconciles a crash after the remote write', () => {
  const staged = stageManualNameIntent(baseThread, 'Already written remotely');
  const claimed = claimNameIntent(staged, {
    claimId: 'interrupted-claim',
    leaseMs: 1000,
    now: 100,
  });
  const reconciled = reconcileNameIntent(claimed.thread, 'Already written remotely', 200);

  assert.equal(reconciled.applied, true);
  assert.equal(reconciled.thread.manualName, true);
  assert.equal(reconciled.thread.nameSyncStatus, 'synced');
  assert.equal(reconciled.thread.nameSyncClaimId, undefined);
});

test('passive confirmation does not rewrite an already synchronized timestamp', () => {
  const synced = {
    ...baseThread,
    nameSyncStatus: 'synced',
    nameSyncRetryCount: 0,
    nameSyncNextRetryAt: 0,
    nameSyncLastAttemptAt: 100,
  };

  assert.deepEqual(markNameSynchronized(synced, 200, false), synced);
});
