'use strict';

const $ = (sel) => document.querySelector(sel);
const {
  formatDate: fmtDate,
  isWorktreeSession,
} = window.rendererUtils;

const state = {
  rows: [],
  filter: '',
  unarchivedThisSession: 0,
  editors: { vscode: false, notepadpp: false },
};

function errorText(error, fallback) {
  return error && typeof error.message === 'string' && error.message
    ? error.message
    : fallback;
}

function safeString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function safeHttpUrl(value) {
  if (typeof value !== 'string') return '';
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.href
      : '';
  } catch {
    return '';
  }
}

function normalizeRows(value) {
  if (!Array.isArray(value)) return [];

  return value.flatMap((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return [];

    const filePath = safeString(row.filePath);
    const sessionId = safeString(row.sessionId);
    if (!filePath || !sessionId) return [];

    const timestamp = Number(row.lastActivityAt);
    const prNumber = Number(row.prNumber);

    return [{
      filePath,
      sessionId,
      cliSessionId: safeString(row.cliSessionId),
      title: safeString(row.title) || '(untitled)',
      cwd: safeString(row.cwd),
      projectDir: safeString(row.projectDir),
      projectName: safeString(row.projectName),
      branch: safeString(row.branch),
      lastActivityAt: Number.isFinite(timestamp) ? timestamp : 0,
      prNumber: Number.isSafeInteger(prNumber) && prNumber > 0 ? prNumber : null,
      prRepository: safeString(row.prRepository),
      prUrl: safeHttpUrl(row.prUrl),
    }];
  });
}

function getRowMenuItems(row) {
  const items = [{ action: 'open-json', label: 'Open JSON' }];
  if (state.editors.vscode) items.push({ action: 'open-vscode', label: 'Open with VS Code' });
  if (state.editors.notepadpp) items.push({ action: 'open-notepadpp', label: 'Open with Notepad++' });
  items.push(
    { action: 'show-in-explorer', label: 'Show in folder' },
    { action: 'open-transcript', label: 'Open transcript' },
    { action: 'summarize', label: 'Summarize' }
  );
  if (isWorktreeSession(row)) {
    items.push({ action: 'restore-worktree', label: 'Restore worktree' });
  }
  return items;
}

function renderRows() {
  const tbody = $('#rows');
  const empty = $('#empty');
  const q = state.filter.trim().toLowerCase();

  const filtered = state.rows.filter((r) => {
    if (!q) return true;
    return (
      (r.title || '').toLowerCase().includes(q) ||
      (r.projectDir || '').toLowerCase().includes(q) ||
      (r.projectName || '').toLowerCase().includes(q) ||
      (r.branch || '').toLowerCase().includes(q)
    );
  });

  tbody.replaceChildren();

  if (filtered.length === 0) {
    empty.classList.remove('hidden');
    empty.textContent = state.rows.length === 0
      ? 'No archived sessions.'
      : 'No sessions match your filter.';
    return;
  }
  empty.classList.add('hidden');

  for (const row of filtered) {
    const tr = document.createElement('tr');

    const tdDate = document.createElement('td');
    tdDate.className = 'col-date';
    tdDate.textContent = fmtDate(row.lastActivityAt);
    tr.appendChild(tdDate);

    const tdTitle = document.createElement('td');
    tdTitle.className = 'col-title';
    const titleEl = document.createElement('div');
    titleEl.className = 'title';
    titleEl.textContent = row.title;
    tdTitle.appendChild(titleEl);
    tr.appendChild(tdTitle);

    const tdProject = document.createElement('td');
    tdProject.className = 'col-project';
    if (row.projectName) {
      tdProject.textContent = row.projectName;
      tdProject.title = row.projectDir || row.projectName;
    } else {
      tdProject.textContent = '—';
    }
    tr.appendChild(tdProject);

    const tdBranch = document.createElement('td');
    tdBranch.className = 'col-branch';
    tdBranch.textContent = row.branch || '—';
    tr.appendChild(tdBranch);

    const tdPr = document.createElement('td');
    tdPr.className = 'col-pr';
    if (row.prNumber && row.prUrl) {
      const a = document.createElement('a');
      a.href = row.prUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = `#${row.prNumber}`;
      if (row.prRepository) a.title = row.prRepository;
      tdPr.appendChild(a);
    } else if (row.prNumber) {
      tdPr.textContent = `#${row.prNumber}`;
    } else {
      tdPr.textContent = '—';
    }
    tr.appendChild(tdPr);

    const tdAction = document.createElement('td');
    tdAction.className = 'col-action';

    const unarchiveBtn = document.createElement('button');
    unarchiveBtn.type = 'button';
    unarchiveBtn.className = 'btn-unarchive';
    unarchiveBtn.textContent = 'Unarchive';
    unarchiveBtn.dataset.path = row.filePath;
    unarchiveBtn.dataset.sessionId = row.sessionId;
    tdAction.appendChild(unarchiveBtn);

    const wrap = document.createElement('div');
    wrap.className = 'kebab-wrap';

    const kebab = document.createElement('button');
    kebab.type = 'button';
    kebab.className = 'kebab';
    kebab.textContent = '⋯';
    kebab.setAttribute('aria-label', 'More actions');
    kebab.setAttribute('aria-haspopup', 'menu');
    kebab.setAttribute('aria-expanded', 'false');
    kebab.dataset.path = row.filePath;
    kebab.dataset.sessionId = row.sessionId;
    kebab.dataset.title = row.title;
    kebab.dataset.cwd = row.cwd || '';
    kebab.dataset.cliSessionId = row.cliSessionId || '';

    const menu = document.createElement('div');
    menu.className = 'kebab-menu hidden';
    menu.setAttribute('role', 'menu');
    for (const item of getRowMenuItems(row)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.textContent = item.label;
      b.dataset.action = item.action;
      menu.appendChild(b);
    }

    wrap.appendChild(kebab);
    wrap.appendChild(menu);
    tdAction.appendChild(wrap);

    tr.appendChild(tdAction);
    tbody.appendChild(tr);
  }
}

function setStatus(msg) {
  $('#status').textContent = msg;
}

let toastTimer = null;
function toast(message, kind = 'info') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast toast-${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add('hidden');
  }, 4500);
}

function showBanner(message) {
  $('#banner-text').textContent = message;
  $('#banner').classList.remove('hidden');
}

function hideBanner() {
  $('#banner').classList.add('hidden');
}

async function loadSessions() {
  setStatus('Loading…');
  let result;
  try {
    result = await window.api.listArchived();
  } catch (error) {
    state.rows = [];
    renderRows();
    setStatus('Unable to load archived sessions.');
    toast(errorText(error, 'Failed to load archived sessions.'), 'error');
    return;
  }

  if (!result || result.ok !== true) {
    state.rows = [];
    renderRows();
    setStatus('Unable to load archived sessions.');
    toast(safeString(result && result.error, 'Failed to load archived sessions.'), 'error');
    return;
  }

  state.rows = normalizeRows(result.rows);
  const count = state.rows.length;
  const root = safeString(result.root, 'unknown location');
  setStatus(`${count} archived session${count === 1 ? '' : 's'} · ${root}`);
  renderRows();
}

async function unarchive(filePath, sessionId) {
  const btn = document.querySelector(
    `button.btn-unarchive[data-session-id="${CSS.escape(sessionId)}"]`
  );
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Working…';
  }

  let result;
  try {
    result = await window.api.unarchive(filePath);
  } catch (error) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Unarchive';
    }
    toast(errorText(error, 'Unarchive failed.'), 'error');
    return;
  }

  if (!result || result.ok !== true) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Unarchive';
    }
    toast(safeString(result && result.error, 'Unarchive failed.'), 'error');
    return;
  }

  state.unarchivedThisSession += 1;
  if (state.unarchivedThisSession === 1) {
    showBanner('Restart Claude Desktop to see un-archived sessions in the sidebar.');
  }
  toast(result.alreadyUnarchived ? 'Already unarchived.' : 'Unarchived.');
  await loadSessions();
}

// ------------------------- row menu -------------------------

function closeAllMenus() {
  for (const m of document.querySelectorAll('.kebab-menu:not(.hidden)')) {
    m.classList.add('hidden');
  }
  for (const k of document.querySelectorAll('.kebab[aria-expanded="true"]')) {
    k.setAttribute('aria-expanded', 'false');
  }
}

function toggleMenu(kebab) {
  const wrap = kebab.closest('.kebab-wrap');
  const menu = wrap.querySelector('.kebab-menu');
  const isOpen = !menu.classList.contains('hidden');
  closeAllMenus();
  if (!isOpen) {
    menu.classList.remove('hidden');
    kebab.setAttribute('aria-expanded', 'true');
  }
}

async function handleMenuAction(action, data) {
  try {
    switch (action) {
      case 'open-json': {
        const r = await window.api.openInEditor(data.path);
        if (!r || r.ok !== true) {
          toast(safeString(r && r.error, 'Failed to open file.'), 'error');
        }
        break;
      }
      case 'show-in-explorer': {
        const r = await window.api.showInExplorer(data.path);
        if (!r || r.ok !== true) {
          toast(safeString(r && r.error, 'Failed to reveal file.'), 'error');
        }
        break;
      }
      case 'open-vscode': {
        const r = await window.api.openWithEditor('vscode', data.path);
        if (!r || r.ok !== true) {
          toast(safeString(r && r.error, 'Failed to open in VS Code.'), 'error');
        }
        break;
      }
      case 'open-notepadpp': {
        const r = await window.api.openWithEditor('notepadpp', data.path);
        if (!r || r.ok !== true) {
          toast(safeString(r && r.error, 'Failed to open in Notepad++.'), 'error');
        }
        break;
      }
      case 'open-transcript': {
        const r = await window.api.openTranscript(data.cwd, data.cliSessionId);
        if (!r || r.ok !== true) {
          toast(safeString(r && r.error, 'Failed to open transcript.'), 'error');
        }
        break;
      }
      case 'summarize': {
        await summarizeRow(data);
        break;
      }
      case 'restore-worktree': {
        await restoreWorktree(data);
        break;
      }
    }
  } catch (error) {
    toast(errorText(error, 'The requested action failed.'), 'error');
  }
}

async function restoreWorktree(data) {
  toast('Restoring worktree…');
  const r = await window.api.restoreWorktree(data.path);
  if (!r || r.ok !== true) {
    toast(safeString(r && r.error, 'Restore failed.'), 'error');
    return;
  }
  const restoredPath = safeString(r.worktreePath);
  toast(restoredPath ? `Worktree restored at ${restoredPath}.` : 'Worktree restored.');
}

// ------------------------- summary modal -------------------------

let summaryRequestId = 0;

async function summarizeRow(data) {
  const modal = $('#summary-modal');
  const titleEl = $('#summary-title');
  const loadingEl = modal.querySelector('.summary-loading');
  const contentEl = modal.querySelector('.summary-content');
  const footerEl = modal.querySelector('.summary-footer');

  titleEl.textContent = data.title || 'Summary';
  loadingEl.classList.remove('hidden');
  contentEl.classList.add('hidden');
  contentEl.textContent = '';
  footerEl.classList.add('hidden');

  modal.showModal();

  const id = ++summaryRequestId;
  let result;
  try {
    result = await window.api.summarize(data.cwd, data.cliSessionId);
  } catch (error) {
    if (id !== summaryRequestId || !modal.open) return;
    modal.close();
    toast(errorText(error, 'Summarization failed.'), 'error');
    return;
  }

  // If a newer request started or the user closed the modal, drop this result.
  if (id !== summaryRequestId || !modal.open) return;

  if (!result || result.ok !== true) {
    modal.close();
    toast(safeString(result && result.error, 'Summarization failed.'), 'error');
    return;
  }

  const summary = safeString(result.summary);
  if (!summary) {
    modal.close();
    toast('Summarization returned an invalid response.', 'error');
    return;
  }

  loadingEl.classList.add('hidden');
  contentEl.textContent = summary;
  contentEl.classList.remove('hidden');
  footerEl.classList.remove('hidden');
}

// ------------------------- wireup -------------------------

document.addEventListener('DOMContentLoaded', async () => {
  $('#search').addEventListener('input', (e) => {
    state.filter = e.target.value;
    renderRows();
  });
  $('#refresh').addEventListener('click', () => {
    hideBanner();
    void loadSessions();
  });
  $('#banner-close').addEventListener('click', hideBanner);

  // Single delegated handler for table-area clicks: unarchive button, kebab toggle, or menu item.
  $('#rows').addEventListener('click', (e) => {
    const unarchiveBtn = e.target.closest('button.btn-unarchive');
    if (unarchiveBtn) {
      void unarchive(unarchiveBtn.dataset.path, unarchiveBtn.dataset.sessionId);
      return;
    }

    const kebab = e.target.closest('button.kebab');
    if (kebab) {
      toggleMenu(kebab);
      return;
    }

    const menuItem = e.target.closest('.kebab-menu button[data-action]');
    if (menuItem) {
      const wrap = menuItem.closest('.kebab-wrap');
      const kebabBtn = wrap.querySelector('.kebab');
      const data = { ...kebabBtn.dataset };
      closeAllMenus();
      void handleMenuAction(menuItem.dataset.action, data);
      return;
    }
  });

  // Click anywhere outside the table area closes any open menu.
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.kebab-wrap')) closeAllMenus();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllMenus();
  });

  const modal = $('#summary-modal');
  modal.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'close') {
      modal.close();
      return;
    }
    if (action === 'copy') {
      const text = modal.querySelector('.summary-content').textContent;
      navigator.clipboard.writeText(text).then(
        () => toast('Copied to clipboard.'),
        () => toast('Copy failed.', 'error')
      );
    }
  });

  try {
    const editors = await window.api.detectEditors();
    state.editors = {
      vscode: editors && editors.vscode === true,
      notepadpp: editors && editors.notepadpp === true,
    };
  } catch (error) {
    state.editors = { vscode: false, notepadpp: false };
    toast(errorText(error, 'Editor detection failed.'), 'error');
  }

  await loadSessions();
});
