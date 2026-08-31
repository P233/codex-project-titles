'use strict';

const {
  completeTitleUpdate,
  stageTitleUpdate,
} = require('./title-policy');

/** @import { NameIntent, NameOperation, NameTransition, ThreadState, TitlePlan } from './thread-state-types' */

/** @type {import('./thread-state-types').PendingNameKind} */
const AUTOMATIC_INTENT = 'automatic';
/** @type {import('./thread-state-types').PendingNameKind} */
const MANUAL_INTENT = 'manual';

/** @param {ThreadState} thread */
function clearLegacySqliteState(thread) {
  delete thread.sqliteStatus;
  delete thread.sqliteRetryCount;
  delete thread.sqliteNextRetryAt;
  delete thread.sqliteLastAttemptAt;
}

/** @param {ThreadState} thread */
function resetNameSync(thread) {
  thread.nameSyncStatus = 'pending';
  thread.nameSyncRetryCount = 0;
  thread.nameSyncNextRetryAt = 0;
  delete thread.nameSyncClaimId;
}

/**
 * @param {ThreadState | undefined | null} thread
 * @returns {NameIntent | undefined}
 */
function nameIntent(thread) {
  if (!thread || typeof thread !== 'object') return undefined;
  const pendingTitle = String(thread.pendingTitle || '').trim();
  if (pendingTitle) {
    return {
      kind: thread.pendingNameKind === MANUAL_INTENT ? MANUAL_INTENT : AUTOMATIC_INTENT,
      title: pendingTitle,
      formatKey: thread.pendingFormatKey || null,
      legacy: false,
    };
  }
  const legacyManualRetry = thread.manualName
    && ['pending', 'in-flight', 'failed'].includes(thread.nameSyncStatus)
    && String(thread.sourceTitle || '').trim();
  if (!legacyManualRetry) return undefined;
  return {
    kind: MANUAL_INTENT,
    title: String(thread.sourceTitle).trim(),
    formatKey: null,
    legacy: true,
  };
}

/**
 * @param {NameIntent | NameOperation | undefined | null} first
 * @param {NameIntent | NameOperation | undefined | null} second
 */
function sameIntent(first, second) {
  return Boolean(first && second)
    && first.kind === second.kind
    && first.title === second.title
    && (first.formatKey || null) === (second.formatKey || null);
}

/**
 * @param {ThreadState | undefined | null} thread
 * @param {number} [now]
 */
function hasActiveNameClaim(thread, now = Date.now()) {
  return thread && thread.nameSyncStatus === 'in-flight'
    && typeof thread.nameSyncClaimId === 'string'
    && thread.nameSyncClaimId
    && Number.isSafeInteger(thread.nameSyncNextRetryAt)
    && thread.nameSyncNextRetryAt > now;
}

/**
 * @param {ThreadState} thread
 * @param {TitlePlan} plan
 * @returns {ThreadState}
 */
function stageAutomaticNameIntent(thread, plan) {
  const previous = nameIntent(thread);
  const next = stageTitleUpdate(thread, plan);
  const staged = nameIntent(next);
  if (!sameIntent(previous, staged)) resetNameSync(next);
  return next;
}

/**
 * @param {ThreadState} thread
 * @param {string} title
 * @returns {ThreadState}
 */
function stageManualNameIntent(thread, title) {
  const desiredTitle = String(title || '').trim();
  if (!desiredTitle) throw new Error('A manual thread title is required.');
  const previous = nameIntent(thread);
  const next = {
    ...thread,
    pendingTitle: desiredTitle,
    pendingFormatKey: null,
    pendingNameKind: MANUAL_INTENT,
  };
  const staged = nameIntent(next);
  if (!sameIntent(previous, staged)) resetNameSync(next);
  return next;
}

/**
 * @param {ThreadState} thread
 * @param {NameIntent} intent
 * @returns {ThreadState}
 */
function materializeLegacyIntent(thread, intent) {
  if (!intent.legacy) return { ...thread };
  return {
    ...thread,
    pendingTitle: intent.title,
    pendingFormatKey: null,
    pendingNameKind: MANUAL_INTENT,
  };
}

/**
 * @param {ThreadState} thread
 * @param {{claimId?: string, leaseMs?: number, now?: number, ignoreBackoff?: boolean}} [options]
 * @returns {{thread: ThreadState, operation: NameOperation | undefined}}
 */
function claimNameIntent(thread, {
  claimId,
  leaseMs,
  now = Date.now(),
  ignoreBackoff = false,
} = {}) {
  if (typeof claimId !== 'string' || !claimId) {
    throw new Error('A name-sync claim id is required.');
  }
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) {
    throw new Error('A positive name-sync lease is required.');
  }
  const intent = nameIntent(thread);
  if (!intent || hasActiveNameClaim(thread, now)) return { thread, operation: undefined };
  if (!ignoreBackoff
    && Number.isSafeInteger(thread.nameSyncNextRetryAt)
    && thread.nameSyncNextRetryAt > now) {
    return { thread, operation: undefined };
  }
  const next = materializeLegacyIntent(thread, intent);
  next.nameSyncStatus = 'in-flight';
  next.nameSyncClaimId = claimId;
  next.nameSyncLastAttemptAt = now;
  next.nameSyncNextRetryAt = now + leaseMs;
  return {
    thread: next,
    operation: {
      claimId,
      kind: intent.kind,
      title: intent.title,
      formatKey: intent.formatKey,
    },
  };
}

/**
 * @param {ThreadState} thread
 * @param {number} [now]
 * @param {boolean} [recordAttempt]
 * @returns {ThreadState}
 */
function markNameSynchronized(thread, now = Date.now(), recordAttempt = true) {
  const next = { ...thread };
  clearLegacySqliteState(next);
  next.nameSyncStatus = 'synced';
  next.nameSyncRetryCount = 0;
  next.nameSyncNextRetryAt = 0;
  if (recordAttempt || !Number.isSafeInteger(next.nameSyncLastAttemptAt)) {
    next.nameSyncLastAttemptAt = now;
  }
  delete next.nameSyncClaimId;
  return next;
}

/**
 * @param {ThreadState} thread
 * @param {NameIntent} intent
 * @param {number} now
 * @returns {ThreadState}
 */
function finalizeIntent(thread, intent, now) {
  let next;
  if (intent.kind === MANUAL_INTENT) {
    next = {
      ...thread,
      manualName: true,
      legacy: false,
      legacyOpaque: false,
      sourceTitle: intent.title,
      lastAppliedTitle: null,
      appliedFormatKey: null,
      pendingTitle: null,
      pendingFormatKey: null,
    };
    delete next.titleTokens;
  } else {
    next = completeTitleUpdate(thread, {
      desiredTitle: intent.title,
      formatKey: intent.formatKey,
    });
  }
  delete next.pendingNameKind;
  return markNameSynchronized(next, now);
}

/**
 * @param {ThreadState | undefined} thread
 * @param {NameOperation | undefined} operation
 * @param {number} [now]
 * @returns {NameTransition}
 */
function completeNameIntent(thread, operation, now = Date.now()) {
  const intent = nameIntent(thread);
  if (!intent
    || !operation
    || thread.nameSyncClaimId !== operation.claimId
    || !sameIntent(intent, operation)) {
    return { thread, applied: false };
  }
  return { thread: finalizeIntent(thread, intent, now), applied: true };
}

/**
 * @param {ThreadState | undefined} thread
 * @param {string} currentTitle
 * @param {number} [now]
 * @returns {NameTransition}
 */
function reconcileNameIntent(thread, currentTitle, now = Date.now()) {
  const intent = nameIntent(thread);
  if (!intent || String(currentTitle || '').trim() !== intent.title) {
    return { thread, applied: false };
  }
  return { thread: finalizeIntent(thread, intent, now), applied: true };
}

/**
 * @param {ThreadState | undefined} thread
 * @param {NameOperation | undefined} operation
 * @param {number} [now]
 * @returns {NameTransition}
 */
function failNameIntent(thread, operation, now = Date.now()) {
  const intent = nameIntent(thread);
  if (!intent
    || !operation
    || thread.nameSyncClaimId !== operation.claimId
    || !sameIntent(intent, operation)) {
    return { thread, applied: false };
  }
  const next = { ...thread };
  next.nameSyncStatus = 'failed';
  next.nameSyncLastAttemptAt = now;
  const retryCount = (next.nameSyncRetryCount || 0) + 1;
  next.nameSyncRetryCount = retryCount;
  next.nameSyncNextRetryAt = now
    + Math.min(5 * 60_000, 2500 * (2 ** Math.min(7, retryCount - 1)));
  delete next.nameSyncClaimId;
  return { thread: next, applied: true };
}

/**
 * @param {ThreadState} thread
 * @returns {ThreadState}
 */
function cancelNameIntent(thread) {
  const next = { ...thread };
  next.pendingTitle = null;
  next.pendingFormatKey = null;
  delete next.pendingNameKind;
  delete next.nameSyncClaimId;
  delete next.nameSyncStatus;
  delete next.nameSyncRetryCount;
  delete next.nameSyncNextRetryAt;
  delete next.nameSyncLastAttemptAt;
  return next;
}

module.exports = {
  AUTOMATIC_INTENT,
  MANUAL_INTENT,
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
};
