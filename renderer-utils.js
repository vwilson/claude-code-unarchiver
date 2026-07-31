'use strict';

(function exposeRendererUtils(globalObject) {
  const dateFormatter = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  function formatDate(value, formatter = dateFormatter) {
    if (value === null || value === undefined || value === '' || value === 0) return '—';

    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '—';

    try {
      return formatter.format(date);
    } catch {
      return '—';
    }
  }

  function isWorktreeSession(row) {
    return Boolean(
      row &&
      typeof row === 'object' &&
      typeof row.branch === 'string' &&
      row.branch &&
      typeof row.cwd === 'string' &&
      /[\\/][.]claude[\\/]worktrees[\\/]/i.test(row.cwd)
    );
  }

  const api = { formatDate, isWorktreeSession };

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    globalObject.rendererUtils = Object.freeze(api);
  }
})(globalThis);
