'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatDate, isWorktreeSession } = require('../renderer-utils');

test('formatDate returns a placeholder for missing and invalid timestamps', () => {
  for (const value of [null, undefined, '', 0, 'not-a-date', Number.NaN, Infinity, -Infinity, 9e20]) {
    assert.equal(formatDate(value), '—');
  }
});

test('formatDate formats valid timestamps through the supplied formatter', () => {
  const formatter = {
    format(date) {
      assert.equal(date.getTime(), 1_700_000_000_000);
      return 'formatted';
    },
  };

  assert.equal(formatDate(1_700_000_000_000, formatter), 'formatted');
});

test('formatDate contains formatter failures', () => {
  const formatter = {
    format() {
      throw new RangeError('bad date');
    },
  };

  assert.equal(formatDate(1, formatter), '—');
});

test('isWorktreeSession requires a branch and a Claude worktree cwd', () => {
  assert.equal(isWorktreeSession({
    branch: 'feature/test',
    cwd: 'C:\\repo\\.claude\\worktrees\\feature-test',
  }), true);
  assert.equal(isWorktreeSession({
    branch: 'feature/test',
    cwd: '/repo/.claude/worktrees/feature-test',
  }), true);

  for (const value of [
    null,
    {},
    { branch: '', cwd: '/repo/.claude/worktrees/test' },
    { branch: 'feature/test', cwd: '/repo/worktrees/test' },
    { branch: 'feature/test', cwd: null },
  ]) {
    assert.equal(isWorktreeSession(value), false);
  }
});
