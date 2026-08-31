'use strict';

/** @import { ThreadState, TitlePlan, TitleTokens } from './thread-state-types' */

const LEGACY_DEFAULT_FORMAT = '[{project} #{seq}] {title}';
const graphemeSegmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : undefined;

/**
 * @param {Partial<TitleTokens>} [tokens]
 * @returns {TitleTokens}
 */
function cleanTokens(tokens = {}) {
  return {
    date: String(tokens.date || ''),
    time: String(tokens.time || ''),
    branch: String(tokens.branch || ''),
  };
}

/**
 * @param {{format: string, project: string, seq: number, padding: number, maxLength: number, tokens: Partial<TitleTokens>}} options
 */
function titleFormatKey({ format, project, seq, padding, maxLength, tokens }) {
  return JSON.stringify({
    format,
    project,
    seq,
    padding,
    maxLength,
    tokens: cleanTokens(tokens),
  });
}

/**
 * @param {string} value
 * @param {number} maxLength
 */
function truncateTitle(value, maxLength) {
  const contentLimit = Math.max(0, maxLength - 1);
  const segments = graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(value), item => item.segment)
    : Array.from(value);
  let content = '';
  for (const segment of segments) {
    if (content.length + segment.length > contentLimit) break;
    content += segment;
  }
  return `${content.trimEnd()}…`;
}

/**
 * @param {{format: string, project: string, seq: number, padding: number, maxLength: number, sourceTitle: string, tokens: Partial<TitleTokens>}} options
 */
function renderTitle({ format, project, seq, padding, maxLength, sourceTitle, tokens }) {
  const stableTokens = cleanTokens(tokens);
  const values = {
    project,
    seq: String(seq).padStart(padding, '0'),
    seqRaw: String(seq),
    title: String(sourceTitle || '').trim() || 'New thread',
    date: stableTokens.date,
    time: stableTokens.time,
    branch: stableTokens.branch,
  };
  let result = String(format).replace(
    /\{(project|seq|seqRaw|title|date|time|branch)\}/g,
    (_, key) => values[key],
  );
  result = result.replace(/\s+/g, ' ').trim();
  if (!result) result = values.title;
  if (result.length > maxLength) {
    result = truncateTitle(result, maxLength);
  }
  return result;
}

/**
 * @param {{currentTitle: string, thread?: ThreadState, projectKey: string, seq: number, project: string, format: string, padding: number, maxLength: number, freshTokens: Partial<TitleTokens>}} options
 * @returns {TitlePlan}
 */
function planTitleUpdate({
  currentTitle,
  thread,
  projectKey,
  seq,
  project,
  format,
  padding,
  maxLength,
  freshTokens,
}) {
  const current = String(currentTitle || '').trim();
  const next = { ...(thread || {}), projectKey, seq };
  const suppliedTokens = cleanTokens(freshTokens);

  if (next.pendingTitle && current === next.pendingTitle) {
    next.lastAppliedTitle = current;
    next.appliedFormatKey = next.pendingFormatKey || next.appliedFormatKey || null;
    next.pendingTitle = null;
    next.pendingFormatKey = null;
    delete next.pendingNameKind;
  }

  if (next.legacy) {
    const expectedPrefix = `[${project} #${String(seq).padStart(padding, '0')}] `;
    const knownDefault = format === LEGACY_DEFAULT_FORMAT && current.startsWith(expectedPrefix);
    const stripped = knownDefault ? current.slice(expectedPrefix.length).trim() : current;
    next.legacy = false;
    next.titleTokens = suppliedTokens;
    next.lastAppliedTitle = current;
    if (knownDefault) {
      next.sourceTitle = stripped || 'New thread';
      next.legacyOpaque = false;
    } else {
      // A v1 custom format cannot be reversed safely. Preserve it until an external rename
      // supplies a new authoritative source title instead of guessing and nesting it again.
      next.sourceTitle = current || 'New thread';
      next.legacyOpaque = true;
    }
  }

  const pending = next.pendingTitle;
  const knownCurrent = current === next.lastAppliedTitle
    || current === pending
    || current === next.sourceTitle;
  if (!next.sourceTitle || (!knownCurrent && thread)) {
    next.sourceTitle = current || 'New thread';
    next.titleTokens = suppliedTokens;
    next.lastAppliedTitle = null;
    next.appliedFormatKey = null;
    next.pendingTitle = null;
    next.pendingFormatKey = null;
    delete next.pendingNameKind;
    next.legacyOpaque = false;
  }

  if (!next.titleTokens) next.titleTokens = suppliedTokens;
  const formatKey = titleFormatKey({
    format,
    project,
    seq,
    padding,
    maxLength,
    tokens: next.titleTokens,
  });

  if (next.legacyOpaque && current === next.lastAppliedTitle) {
    next.appliedFormatKey = next.appliedFormatKey || formatKey;
    return {
      thread: next,
      desiredTitle: current,
      formatKey,
      shouldWrite: false,
    };
  }

  const desiredTitle = renderTitle({
    format,
    project,
    seq,
    padding,
    maxLength,
    sourceTitle: next.sourceTitle,
    tokens: next.titleTokens,
  });
  if (current === desiredTitle) {
    next.lastAppliedTitle = desiredTitle;
    next.appliedFormatKey = formatKey;
    next.pendingTitle = null;
    next.pendingFormatKey = null;
    delete next.pendingNameKind;
  }

  return {
    thread: next,
    desiredTitle,
    formatKey,
    shouldWrite: current !== desiredTitle,
  };
}

/**
 * @param {ThreadState} thread
 * @param {TitlePlan} plan
 * @returns {ThreadState}
 */
function stageTitleUpdate(thread, plan) {
  return {
    ...thread,
    pendingTitle: plan.desiredTitle,
    pendingFormatKey: plan.formatKey,
    pendingNameKind: 'automatic',
  };
}

/**
 * @param {ThreadState} thread
 * @param {{desiredTitle: string, formatKey: string | null}} plan
 * @returns {ThreadState}
 */
function completeTitleUpdate(thread, plan) {
  const next = {
    ...thread,
    lastAppliedTitle: plan.desiredTitle,
    appliedFormatKey: plan.formatKey,
    pendingTitle: null,
    pendingFormatKey: null,
    legacyOpaque: false,
  };
  delete next.pendingNameKind;
  return next;
}

module.exports = {
  completeTitleUpdate,
  planTitleUpdate,
  renderTitle,
  stageTitleUpdate,
  titleFormatKey,
};
