'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  completeTitleUpdate,
  planTitleUpdate,
  renderTitle,
  stageTitleUpdate,
} = require('../lib/title-policy');

const firstTokens = {
  date: '2026-08-30',
  time: '16:03',
  branch: 'main',
};

function plan(currentTitle, thread, overrides = {}) {
  return planTitleUpdate({
    currentTitle,
    thread,
    projectKey: '/workspace/demo-project',
    seq: 1,
    project: 'demo-project',
    format: '[{project} #{seq}] {title}',
    padding: 2,
    maxLength: 120,
    freshTokens: firstTokens,
    ...overrides,
  });
}

test('default format is idempotent after the first applied title', () => {
  const initial = plan('Fix cache');
  assert.equal(initial.desiredTitle, '[demo-project #01] Fix cache');
  assert.equal(initial.shouldWrite, true);

  const staged = stageTitleUpdate(initial.thread, initial);
  const applied = completeTitleUpdate(staged, initial);
  const repeated = plan(initial.desiredTitle, applied);

  assert.equal(repeated.shouldWrite, false);
  assert.equal(repeated.desiredTitle, initial.desiredTitle);
  assert.equal(repeated.thread.sourceTitle, 'Fix cache');
});

test('documented custom format without a sequence remains idempotent', () => {
  const options = { format: '[{project}] {date} {time} — {title}' };
  const initial = plan('Fix cache', undefined, options);
  const applied = completeTitleUpdate(stageTitleUpdate(initial.thread, initial), initial);
  const repeated = plan(initial.desiredTitle, applied, {
    ...options,
    freshTokens: { date: '2026-08-31', time: '09:00', branch: 'other' },
  });

  assert.equal(initial.desiredTitle, '[demo-project] 2026-08-30 16:03 — Fix cache');
  assert.equal(repeated.shouldWrite, false);
  assert.equal(repeated.desiredTitle, initial.desiredTitle);
});

test('natural project and sequence text is not mistaken for an owned prefix', () => {
  const result = plan('Investigate demo-project issue #01');

  assert.equal(result.shouldWrite, true);
  assert.equal(result.desiredTitle, '[demo-project #01] Investigate demo-project issue #01');
});

test('format changes re-render from the stored source title', () => {
  const initial = plan('Fix cache');
  const applied = completeTitleUpdate(stageTitleUpdate(initial.thread, initial), initial);
  const changed = plan(initial.desiredTitle, applied, {
    format: '[{project}] {title}',
  });

  assert.equal(changed.shouldWrite, true);
  assert.equal(changed.desiredTitle, '[demo-project] Fix cache');
});

test('a format that renders empty preserves the source title', () => {
  const result = plan('Fix cache', undefined, {
    format: '{branch}',
    freshTokens: { date: '', time: '', branch: '' },
  });

  assert.equal(result.shouldWrite, false);
  assert.equal(result.desiredTitle, 'Fix cache');
  assert.equal(result.thread.sourceTitle, 'Fix cache');
});

test('pending state recovers both sides of an interrupted thread-name update', () => {
  const initial = plan('Fix cache');
  const staged = stageTitleUpdate(initial.thread, initial);
  assert.equal(staged.pendingNameKind, 'automatic');

  const beforeAppend = plan('Fix cache', staged);
  assert.equal(beforeAppend.shouldWrite, true);
  assert.equal(beforeAppend.desiredTitle, initial.desiredTitle);

  const afterAppend = plan(initial.desiredTitle, staged);
  assert.equal(afterAppend.shouldWrite, false);
  assert.equal(afterAppend.thread.pendingTitle, null);
  assert.equal(afterAppend.thread.pendingNameKind, undefined);
  assert.equal(afterAppend.thread.lastAppliedTitle, initial.desiredTitle);
});

test('truncation preserves Unicode grapheme boundaries and the configured length cap', () => {
  const result = renderTitle({
    format: '{title}',
    project: 'demo',
    seq: 1,
    padding: 2,
    maxLength: 30,
    sourceTitle: `${'a'.repeat(28)}😀 trailing`,
    tokens: firstTokens,
  });

  assert.equal(result, `${'a'.repeat(28)}…`);
  assert.ok(result.length <= 30);
  assert.equal(Buffer.from(result, 'utf8').toString('utf8'), result);
});

test('known v1 default prefixes migrate without another prefix', () => {
  const result = plan('[demo-project #01] Fix cache', {
    projectKey: '/workspace/demo-project',
    seq: 1,
    legacy: true,
  });

  assert.equal(result.shouldWrite, false);
  assert.equal(result.thread.sourceTitle, 'Fix cache');
  assert.equal(result.thread.lastAppliedTitle, '[demo-project #01] Fix cache');
});

test('v1 custom formats preserve natural default-looking title text', () => {
  const result = plan('[Release #7] Fix cache', {
    projectKey: '/workspace/demo-project',
    seq: 1,
    legacy: true,
  }, {
    format: '{title}',
  });

  assert.equal(result.shouldWrite, false);
  assert.equal(result.thread.sourceTitle, '[Release #7] Fix cache');
  assert.equal(result.thread.lastAppliedTitle, '[Release #7] Fix cache');
  assert.equal(result.thread.legacyOpaque, true);
});
