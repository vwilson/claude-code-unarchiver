'use strict';

const $ = (sel) => document.querySelector(sel);

const state = {
  rows: [],
  filter: '',
  unarchivedThisSession: 0,
};

const dateFmt = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

function fmtDate(ms) {
  if (!ms) return '—';
  return dateFmt.format(new Date(ms));
}

function renderRows() {
  const tbody = $('#rows');
  const empty = $('#empty');
  const q = state.filter.trim().toLowerCase();

  const filtered = state.rows.filter((r) => {
    if (!q) return true;
    return (
      (r.title || '').toLowerCase().includes(q) ||
      (r.cwd || '').toLowerCase().includes(q) ||
      (r.cwdShort || '').toLowerCase().includes(q) ||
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
    if (row.cwdShort) {
      const subEl = document.createElement('div');
      subEl.className = 'subtitle';
      subEl.textContent = row.cwdShort;
      subEl.title = row.cwd || row.cwdShort;
      tdTitle.appendChild(subEl);
    }
    tr.appendChild(tdTitle);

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
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-unarchive';
    btn.textContent = 'Unarchive';
    btn.dataset.path = row.filePath;
    btn.dataset.sessionId = row.sessionId;
    tdAction.appendChild(btn);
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
  const banner = $('#banner');
  banner.textContent = message;
  banner.classList.remove('hidden');
}

async function loadSessions() {
  setStatus('Loading…');
  const result = await window.api.listArchived();
  if (!result.ok) {
    state.rows = [];
    renderRows();
    setStatus('');
    toast(result.error, 'error');
    return;
  }
  state.rows = result.rows;
  const count = state.rows.length;
  setStatus(`${count} archived session${count === 1 ? '' : 's'} · ${result.root}`);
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

  const result = await window.api.unarchive(filePath);

  if (!result.ok) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Unarchive';
    }
    toast(result.error || 'Unarchive failed.', 'error');
    return;
  }

  state.unarchivedThisSession += 1;
  if (state.unarchivedThisSession === 1) {
    showBanner('Restart Claude Desktop to see un-archived sessions in the sidebar.');
  }
  toast(result.alreadyUnarchived ? 'Already unarchived.' : 'Unarchived.');
  await loadSessions();
}

document.addEventListener('DOMContentLoaded', () => {
  $('#search').addEventListener('input', (e) => {
    state.filter = e.target.value;
    renderRows();
  });
  $('#refresh').addEventListener('click', loadSessions);
  $('#rows').addEventListener('click', (e) => {
    const btn = e.target.closest('button.btn-unarchive');
    if (!btn) return;
    unarchive(btn.dataset.path, btn.dataset.sessionId);
  });
  loadSessions();
});
