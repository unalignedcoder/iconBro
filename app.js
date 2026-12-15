import { MSG, APP_PORT_NAME, STATUS } from './lib/messages.js';
import { t, applyI18n, formatNumber } from './lib/i18n.js';
import { getTree, flatten } from './lib/bookmarks.js';
import { faviconUrl } from './lib/favicon.js';
import * as store from './lib/storage.js';

applyI18n();

const $ = (id) => document.getElementById(id);
const PAGE_SIZE = 300;

// Display-only statuses on top of STATUS (a missing bookmark that is waiting / being loaded).
const QUEUED = 'queued';
const VISITING = 'visiting';
const STILL_MISSING = new Set([STATUS.MISSING, QUEUED, VISITING]);

const FILTERS = [
  { id: 'all', label: 'filterAll', match: () => true },
  { id: STATUS.MISSING, label: 'filterMissing', match: (s) => STILL_MISSING.has(s) },
  { id: STATUS.FIXED, label: 'filterFixed', match: (s) => s === STATUS.FIXED, hideIfEmpty: true },
  { id: STATUS.NO_ICON, label: 'filterNoIcon', match: (s) => s === STATUS.NO_ICON, hideIfEmpty: true },
  { id: STATUS.FAILED, label: 'filterFailed', match: (s) => s === STATUS.FAILED, hideIfEmpty: true },
  { id: STATUS.REDIRECTED, label: 'filterRedirected', match: (s) => s === STATUS.REDIRECTED, hideIfEmpty: true },
  { id: STATUS.OK, label: 'filterOk', match: (s) => s === STATUS.OK },
  { id: STATUS.SKIPPED, label: 'filterSkipped', match: (s) => s === STATUS.SKIPPED },
  { id: STATUS.ERROR, label: 'filterError', match: (s) => s === STATUS.ERROR, hideIfEmpty: true },
];

const ui = {
  items: [],            // scan results
  loadedScanAt: null,   // summary.scannedAt of the loaded items
  entries: new Map(),   // url -> run entry
  scan: { status: 'idle' },
  run: null,            // run summary from the worker
  runReceivedAt: 0,
  folders: [],
  children: new Map(),  // folderId -> child folder ids
  unchecked: new Set(),
  concurrency: store.DEFAULT_SETTINGS.concurrency,
  filter: 'all',
  query: '',
  limit: PAGE_SIZE,
};

const freshIcons = new Map(); // url -> blob URL, for rows fixed during this session

// ---------------------------------------------------------------------------
// Wiring

const port = chrome.runtime.connect({ name: APP_PORT_NAME });
const send = (type) => port.postMessage({ type });
port.onMessage.addListener((msg) => {
  if (msg.type === MSG.STATE_UPDATE) onState(msg.state);
});

$('scanBtn').addEventListener('click', () => send(MSG.SCAN));
$('fixBtn').addEventListener('click', () => send(MSG.START));
$('pauseBtn').addEventListener('click', () => send(MSG.PAUSE));
$('resumeBtn').addEventListener('click', () => send(MSG.RESUME));
$('stopBtn').addEventListener('click', () => send(MSG.STOP));
$('retryBtn').addEventListener('click', () => send(MSG.RETRY_FAILED));
$('selAll').addEventListener('click', () => setAllFolders(true));
$('selNone').addEventListener('click', () => setAllFolders(false));
$('search').addEventListener('input', (e) => {
  ui.query = e.target.value.trim().toLowerCase();
  ui.limit = PAGE_SIZE;
  renderResults();
});
$('moreBtn').addEventListener('click', () => {
  ui.limit += PAGE_SIZE;
  renderResults();
});

setInterval(renderRunClock, 1000);
init();

async function init() {
  ui.unchecked = await store.getUncheckedFolders();
  ui.concurrency = (await store.getSettings()).concurrency;
  await loadFolders();
  // Re-read the last scan and run from storage so the page works even before the worker answers.
  const summary = await store.loadScanSummary();
  if (summary) await loadScan(summary);
  const run = await store.loadRun();
  if (run) setEntries(run.entries);
  renderSummary(summary);
  renderAll();
}

async function loadFolders() {
  const { folders } = flatten(await getTree());
  ui.folders = folders;
  ui.children = new Map();
  for (const f of folders) {
    if (!ui.children.has(f.parentId)) ui.children.set(f.parentId, []);
    ui.children.get(f.parentId).push(f.id);
  }
}

async function loadScan(summary) {
  ui.items = await store.loadScanItems();
  ui.loadedScanAt = summary.scannedAt;
  ui.limit = PAGE_SIZE;
}

function setEntries(entries) {
  const next = new Map();
  for (const e of entries) {
    next.set(e.url, e);
    const prev = ui.entries.get(e.url);
    if (e.result === STATUS.FIXED && prev?.result !== STATUS.FIXED) freshIcons.delete(e.url); // refetch
  }
  ui.entries = next;
}

let scanChanged = false;

async function onState(state) {
  const prevRunKey = ui.run ? `${ui.run.id}:${ui.run.status}` : '';
  const runKey = state.run ? `${state.run.id}:${state.run.status}` : '';
  if (runKey !== prevRunKey) scanChanged = true; // status changes affect checkboxes and row statuses
  ui.scan = state.scan;
  ui.run = state.run;
  ui.runReceivedAt = Date.now();
  if (state.entries) setEntries(state.entries);

  if (state.summary && state.summary.scannedAt !== ui.loadedScanAt) {
    await loadFolders();
    await loadScan(state.summary);
    renderSummary(state.summary);
    scanChanged = true;
  }
  renderScanProgress();
  renderRun();
  if (state.entries || scanChanged) {
    scanChanged = false;
    renderAll();
  } else {
    renderFixButton();
  }
}

// ---------------------------------------------------------------------------
// Status helpers

function statusOf(it) {
  if (it.status !== STATUS.MISSING) return it.status;
  const e = ui.entries.get(it.url);
  if (!e) return STATUS.MISSING;
  if (e.state === 'done') return e.result;
  if (e.state === 'inflight') return VISITING;
  return isRunActive() ? QUEUED : STATUS.MISSING;
}

function isRunActive() {
  return !!ui.run && (ui.run.status === 'running' || ui.run.status === 'paused');
}

// A bookmark is included when its own (immediate) folder is checked.
function inSelectedFolders(it) {
  return !ui.unchecked.has(it.folderIds[it.folderIds.length - 1]);
}

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// ---------------------------------------------------------------------------
// Top bar, run panel, scan progress

function renderFixButton() {
  const active = isRunActive();
  const scanning = ui.scan.status === 'scanning';
  const urls = new Set();
  for (const it of ui.items) if (statusOf(it) === STATUS.MISSING && inSelectedFolders(it)) urls.add(it.url);

  $('fixBtn').hidden = active;
  $('fixHint').hidden = active; // the run panel carries the same explanation during a run
  $('fixHint').textContent = t('fixHint', ui.concurrency);
  $('fixBtn').disabled = scanning || urls.size === 0;
  $('fixBtn').textContent = urls.size ? t('btnFixCount', formatNumber(urls.size)) : t('btnFix');
  $('fixBtn').title = urls.size ? '' : t('nothingSelected');

  $('pauseBtn').hidden = ui.run?.status !== 'running';
  $('resumeBtn').hidden = ui.run?.status !== 'paused';
  $('stopBtn').hidden = !active;

  const failed = ui.run?.counts[STATUS.FAILED] || 0;
  $('retryBtn').hidden = !failed;
  $('retryBtn').textContent = t('btnRetryFailed', formatNumber(failed));

  $('scanBtn').disabled = scanning || active;
  $('scanBtn').textContent = t(scanning ? 'btnScanning' : ui.loadedScanAt ? 'btnRescan' : 'btnScan');
}

function renderScanProgress() {
  const { scan } = ui;
  const scanning = scan.status === 'scanning';
  $('scanProgress').hidden = !scanning && scan.status !== 'error';
  if (scanning) {
    $('scanFill').style.width = (scan.total ? (scan.done / scan.total) * 100 : 0) + '%';
    $('scanText').textContent = t('scanProgress', formatNumber(scan.done), formatNumber(scan.total));
  } else if (scan.status === 'error') {
    $('scanFill').style.width = '0';
    $('scanText').textContent = t('scanError', scan.error);
  }
}

function renderRun() {
  const run = ui.run;
  $('runPanel').hidden = !run;
  renderFixButton();
  if (!run) return;
  const c = run.counts;
  $('runStatus').textContent = t('runStatus_' + run.status);
  $('runProgressText').textContent = t('runProgress', formatNumber(c.done), formatNumber(c.total));
  $('runFill').style.width = (c.total ? (c.done / c.total) * 100 : 0) + '%';
  $('runCounts').textContent = t(
    'runCounts',
    formatNumber(c[STATUS.FIXED]),
    formatNumber(c[STATUS.NO_ICON]),
    formatNumber(c[STATUS.FAILED]),
    formatNumber(c[STATUS.REDIRECTED]),
  );
  const note = run.status === 'paused' && run.pausedReason && run.pausedReason !== 'user'
    ? t('pausedReason_' + run.pausedReason.replace('-', '_'))
    : '';
  $('runNote').hidden = !note;
  $('runNote').textContent = note;
  renderRunClock();
}

function renderRunClock() {
  const run = ui.run;
  if (!run) return;
  const elapsed = run.activeMs + (run.status === 'running' ? Date.now() - ui.runReceivedAt : 0);
  $('runElapsed').textContent = t('runElapsed', formatDuration(elapsed));
  const { done, total } = run.counts;
  const showEta = run.status === 'running' && done > 0 && done < total;
  $('runEta').hidden = !showEta;
  if (showEta) $('runEta').textContent = t('runEta', formatDuration((elapsed / done) * (total - done)));
}

// ---------------------------------------------------------------------------
// Summary + skip explanation

const SKIP_ORDER = ['scheme', 'local', 'excluded', 'invalid'];

function renderSummary(summary) {
  if (!summary) {
    $('summaryLine').textContent = t('emptyNoScan');
    $('scanMeta').textContent = '';
    $('skipDetails').hidden = true;
    return;
  }
  const c = summary.counts;
  $('summaryLine').textContent = t(
    'summaryLine',
    formatNumber(c.bookmarks),
    formatNumber(c.missing),
    formatNumber(c.missingUnique),
    formatNumber(c.ok),
    formatNumber(c.skipped),
    formatNumber(c.duplicates),
  );
  $('scanMeta').textContent = t(
    'scanMeta',
    new Date(summary.scannedAt).toLocaleString(chrome.i18n.getUILanguage()),
    (summary.durationMs / 1000).toFixed(1),
    summary.blankHash.slice(0, 12),
  );

  $('skipDetails').hidden = !c.skipped;
  $('skipSummary').textContent = t('skipHeading', formatNumber(c.skipped));
  const frag = document.createDocumentFragment();
  for (const reason of SKIP_ORDER) {
    const n = c.skippedBy?.[reason];
    if (!n) continue;
    const li = document.createElement('li');
    li.textContent = t('skipHint_' + reason, formatNumber(n));
    frag.append(li);
  }
  $('skipList').replaceChildren(frag);
}

function renderAll() {
  renderFixButton();
  renderFolders();
  renderResults();
}

// ---------------------------------------------------------------------------
// Folder picker

function renderFolders() {
  const counts = new Map();
  for (const it of ui.items) {
    if (!STILL_MISSING.has(statusOf(it))) continue;
    for (const fid of it.folderIds) counts.set(fid, (counts.get(fid) || 0) + 1);
  }

  const frag = document.createDocumentFragment();
  for (const f of ui.folders) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    label.style.paddingLeft = 12 + f.depth * 16 + 'px';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !ui.unchecked.has(f.id);
    cb.disabled = isRunActive(); // the queue is fixed once a run starts
    cb.addEventListener('change', () => toggleFolder(f.id, cb.checked));

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = f.title || '—';
    name.title = f.title;

    label.append(cb, name);
    const n = counts.get(f.id);
    if (n) {
      const badge = document.createElement('span');
      badge.className = 'count';
      badge.textContent = formatNumber(n);
      label.append(badge);
    }
    li.append(label);
    frag.append(li);
  }
  $('folderList').replaceChildren(frag);
}

function descendants(id, out = []) {
  for (const c of ui.children.get(id) || []) {
    out.push(c);
    descendants(c, out);
  }
  return out;
}

function toggleFolder(id, checked) {
  for (const fid of [id, ...descendants(id)]) {
    if (checked) ui.unchecked.delete(fid);
    else ui.unchecked.add(fid);
  }
  store.saveUncheckedFolders(ui.unchecked);
  ui.limit = PAGE_SIZE;
  renderAll();
}

function setAllFolders(checked) {
  if (isRunActive()) return;
  ui.unchecked = checked ? new Set() : new Set(ui.folders.map((f) => f.id));
  store.saveUncheckedFolders(ui.unchecked);
  ui.limit = PAGE_SIZE;
  renderAll();
}

// ---------------------------------------------------------------------------
// Results table

function renderResults() {
  const selected = [];
  for (const it of ui.items) if (inSelectedFolders(it)) selected.push({ it, status: statusOf(it) });
  renderChips(selected);

  const filter = FILTERS.find((f) => f.id === ui.filter) || FILTERS[0];
  const q = ui.query;
  const rows = selected.filter(
    ({ it, status }) => filter.match(status) && (!q || it.title.toLowerCase().includes(q) || it.url.toLowerCase().includes(q)),
  );

  const shown = rows.slice(0, ui.limit);
  const frag = document.createDocumentFragment();
  for (const r of shown) frag.append(renderRow(r.it, r.status));
  $('rows').replaceChildren(frag);

  $('empty').hidden = rows.length > 0;
  $('empty').textContent = ui.loadedScanAt ? t('emptyNoRows') : t('emptyNoScan');
  $('rowsInfo').textContent = rows.length ? t('rowsShown', formatNumber(shown.length), formatNumber(rows.length)) : '';

  const remaining = rows.length - shown.length;
  $('moreBtn').hidden = remaining <= 0;
  if (remaining > 0) $('moreBtn').textContent = t('showMore', formatNumber(remaining));
}

function renderChips(selected) {
  const frag = document.createDocumentFragment();
  for (const f of FILTERS) {
    const n = selected.reduce((acc, r) => acc + (f.match(r.status) ? 1 : 0), 0);
    if (f.hideIfEmpty && !n && ui.filter !== f.id) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(ui.filter === f.id));
    b.textContent = t(f.label);
    const count = document.createElement('span');
    count.className = 'n';
    count.textContent = formatNumber(n);
    b.append(count);
    b.addEventListener('click', () => {
      ui.filter = f.id;
      ui.limit = PAGE_SIZE;
      renderResults();
    });
    frag.append(b);
  }
  $('chips').replaceChildren(frag);
}

function setIcon(img, url, fresh) {
  if (!fresh) {
    img.src = faviconUrl(url, 32);
    return;
  }
  // The <img> cache would keep showing the old blank icon, so fetch a fresh copy once.
  const cached = freshIcons.get(url);
  if (cached) {
    img.src = cached;
    return;
  }
  fetch(faviconUrl(url, 32), { cache: 'no-store' })
    .then((r) => r.blob())
    .then((blob) => {
      const obj = URL.createObjectURL(blob);
      freshIcons.set(url, obj);
      img.src = obj;
    })
    .catch(() => {
      img.src = faviconUrl(url, 32);
    });
}

function renderRow(it, status) {
  const tr = document.createElement('tr');
  const entry = ui.entries.get(it.url);

  const tdIcon = document.createElement('td');
  const img = document.createElement('img');
  img.loading = 'lazy';
  img.alt = '';
  setIcon(img, it.url, status === STATUS.FIXED);
  tdIcon.append(img);

  const tdTitle = document.createElement('td');
  tdTitle.textContent = it.title || it.url;
  tdTitle.title = it.title;

  const tdUrl = document.createElement('td');
  tdUrl.className = 'url';
  tdUrl.title = it.url;
  if (/^https?:/i.test(it.url)) {
    const a = document.createElement('a');
    a.href = it.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = it.url;
    tdUrl.append(a);
  } else {
    tdUrl.textContent = it.url; // never make javascript:/data: URLs clickable
  }

  const tdFolder = document.createElement('td');
  tdFolder.textContent = it.folderPath;
  tdFolder.title = it.folderPath;

  const tdStatus = document.createElement('td');
  const pill = document.createElement('span');
  pill.className = 'status ' + status;
  pill.textContent = t('status_' + status.replace('-', '_'));
  tdStatus.append(pill);

  let reason = '';
  let tip = '';
  if (it.skip) {
    reason = tip = t('skip_' + it.skip);
  } else if (status === STATUS.FAILED && entry?.error) {
    reason = entry.error === 'timeout' || entry.error === 'closed' ? t('reason_' + entry.error) : entry.error.replace(/^net::/, '');
    tip = entry.error;
  } else if (status === STATUS.NO_ICON) {
    tip = t('hint_no_icon');
  }
  if (entry?.redirected && entry.finalUrl) {
    tip = t('redirectedTo', entry.finalUrl);
    if (status === STATUS.FIXED) reason = '↪';
    else if (!reason) reason = safeHost(entry.finalUrl);
  }
  if (reason) {
    const span = document.createElement('span');
    span.className = 'reason';
    span.textContent = reason;
    tdStatus.append(span);
  }
  if (tip) tdStatus.title = tip;

  tr.append(tdIcon, tdTitle, tdUrl, tdFolder, tdStatus);
  return tr;
}

function safeHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}
