'use strict';

/** @import { NameSyncStatus, PendingNameKind, ThreadState } from './thread-state-types' */

/** @type {Record<keyof ThreadState, true>} */
const THREAD_STATE_FIELDS = {
  projectKey: true,
  seq: true,
  sourceTitle: true,
  lastAppliedTitle: true,
  appliedFormatKey: true,
  pendingTitle: true,
  pendingFormatKey: true,
  pendingNameKind: true,
  sqliteStatus: true,
  nameSyncStatus: true,
  nameSyncClaimId: true,
  legacy: true,
  legacyOpaque: true,
  manualName: true,
  sqliteRetryCount: true,
  sqliteNextRetryAt: true,
  sqliteLastAttemptAt: true,
  nameSyncRetryCount: true,
  nameSyncNextRetryAt: true,
  nameSyncLastAttemptAt: true,
  titleTokens: true,
};
/** @type {ReadonlySet<PendingNameKind>} */
const PENDING_NAME_KINDS = new Set(['automatic', 'manual']);
/** @type {ReadonlySet<NameSyncStatus>} */
const NAME_SYNC_STATUSES = new Set(['pending', 'in-flight', 'synced', 'failed']);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

/**
 * @param {string} threadId
 * @param {Record<string, unknown>} thread
 * @param {keyof ThreadState} field
 * @param {boolean} [nullable]
 */
function assertOptionalString(threadId, thread, field, nullable = false) {
  const value = thread[field];
  if (value === undefined || (nullable && value === null)) return;
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${field} for thread ${threadId}.`);
  }
}

/**
 * @param {string} threadId
 * @param {Record<string, unknown>} thread
 * @param {keyof ThreadState} field
 */
function assertOptionalBoolean(threadId, thread, field) {
  if (thread[field] !== undefined && typeof thread[field] !== 'boolean') {
    throw new Error(`Invalid ${field} for thread ${threadId}.`);
  }
}

/**
 * @param {string} threadId
 * @param {Record<string, unknown>} thread
 * @param {keyof ThreadState} field
 */
function assertOptionalNonNegativeSafeInteger(threadId, thread, field) {
  const value = thread[field];
  if (value !== undefined && !isNonNegativeSafeInteger(value)) {
    throw new Error(`Invalid ${field} for thread ${threadId}.`);
  }
}

/**
 * Validate the complete persisted per-thread record at the storage boundary.
 *
 * @param {string} threadId
 * @param {unknown} value
 * @returns {ThreadState}
 */
function validateThread(threadId, value) {
  if (!isRecord(value)
    || typeof value.projectKey !== 'string'
    || !value.projectKey
    || !Number.isSafeInteger(value.seq)
    || Number(value.seq) < 1) {
    throw new Error(`Invalid thread state for ${threadId}.`);
  }
  const thread = value;
  for (const field of Object.keys(thread)) {
    if (!Object.prototype.hasOwnProperty.call(THREAD_STATE_FIELDS, field)) {
      throw new Error(`Unknown thread state field ${field} for thread ${threadId}.`);
    }
  }
  assertOptionalString(threadId, thread, 'sourceTitle');
  assertOptionalString(threadId, thread, 'lastAppliedTitle', true);
  assertOptionalString(threadId, thread, 'appliedFormatKey', true);
  assertOptionalString(threadId, thread, 'pendingTitle', true);
  assertOptionalString(threadId, thread, 'pendingFormatKey', true);
  assertOptionalString(threadId, thread, 'pendingNameKind');
  assertOptionalString(threadId, thread, 'sqliteStatus');
  assertOptionalString(threadId, thread, 'nameSyncStatus');
  assertOptionalString(threadId, thread, 'nameSyncClaimId');
  assertOptionalBoolean(threadId, thread, 'legacy');
  assertOptionalBoolean(threadId, thread, 'legacyOpaque');
  assertOptionalBoolean(threadId, thread, 'manualName');
  assertOptionalNonNegativeSafeInteger(threadId, thread, 'sqliteRetryCount');
  assertOptionalNonNegativeSafeInteger(threadId, thread, 'sqliteNextRetryAt');
  assertOptionalNonNegativeSafeInteger(threadId, thread, 'sqliteLastAttemptAt');
  assertOptionalNonNegativeSafeInteger(threadId, thread, 'nameSyncRetryCount');
  assertOptionalNonNegativeSafeInteger(threadId, thread, 'nameSyncNextRetryAt');
  assertOptionalNonNegativeSafeInteger(threadId, thread, 'nameSyncLastAttemptAt');
  if (thread.pendingNameKind !== undefined
    && !PENDING_NAME_KINDS.has(/** @type {PendingNameKind} */ (thread.pendingNameKind))) {
    throw new Error(`Invalid pendingNameKind for thread ${threadId}.`);
  }
  if (thread.nameSyncStatus !== undefined
    && !NAME_SYNC_STATUSES.has(/** @type {NameSyncStatus} */ (thread.nameSyncStatus))) {
    throw new Error(`Invalid nameSyncStatus for thread ${threadId}.`);
  }
  if (thread.titleTokens !== undefined) {
    if (!isRecord(thread.titleTokens)
      || typeof thread.titleTokens.date !== 'string'
      || typeof thread.titleTokens.time !== 'string'
      || typeof thread.titleTokens.branch !== 'string') {
      throw new Error(`Invalid titleTokens for thread ${threadId}.`);
    }
  }
  return /** @type {ThreadState} */ (/** @type {unknown} */ (thread));
}

module.exports = {
  validateThread,
};
