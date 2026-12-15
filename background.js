// IconBro background service worker — the single source of truth.
// Scanning, the visit queue, persistence/resume, pause/stop and the heartbeat.

import { MSG, PORT_NAME, APP_PORT_NAME, STATUS } from './lib/messages.js';
import * as store from './lib/storage.js';
import { DEFAULT_SETTINGS } from './lib/storage.js';
import { getTree, flatten, classify, dedupe, isSignificantRedirect } from './lib/bookmarks.js';
import { checkMany, isMissing } from './lib/favicon.js';

const SCAN_PARALLEL = 20;
const BROADCAST_INTERVAL_MS = 250; // ≈4 updates per second
const SETTLE_MS = 750;             // after a favIconUrl shows up, give Chrome time to store it
const RECHECK_RETRY_MS = 1000;     // second re-check if the tab reported an icon but it isn't stored yet
const HEARTBEAT_ALARM = 'iconbro-heartbeat';

// ---------------------------------------------------------------------------
// State

const live = {
  scan: { status: 'idle', done: 0, total: 0, error: null },
  summary: null, // last scan summary
};
let scanPromise = null;
let settings = { ...DEFAULT_SETTINGS };

/**
 * The run, persisted in storage after every change.
 * { id, status: running|paused|stopped|done, pausedReason, windowId, keeperTabId,
 *   startedAt, resumedAt, activeMs, rev, entries: [{ url, state: queued|inflight|done,
 *   result?, finalUrl?, redirected?, error?, tabId? }] }
 */
let run = null;

const inflight = new Map(); // tabId -> watch context
let active = 0;             // visits in progress (including tabs still being created)

const ready = init();

async function init() {
  settings = await store.getSettings();
  live.summary = await store.loadScanSummary();
  run = await store.loadRun();
  if (run) await recoverRun();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
});

// Waking up (browser start, install/update) runs init() above; these just make sure we wake.
chrome.runtime.onStartup.addListener(() => ready);
chrome.runtime.onInstalled.addListener(() => ready);

// ---------------------------------------------------------------------------
// Ports and throttled broadcasting

const ports = new Map(); // port -> { wantsEntries, sentKey }
let lastBroadcast = 0;
let broadcastTimer = null;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME && port.name !== APP_PORT_NAME) return;
  ports.set(port, { wantsEntries: port.name === APP_PORT_NAME, sentKey: undefined });
  port.onDisconnect.addListener(() => ports.delete(port));
  port.onMessage.addListener((msg) => {
    handleMessage(msg, port).catch((err) => console.error('[IconBro] message failed', msg, err));
  });
  ready.then(() => sendState(port));
});

async function handleMessage(msg, port) {
  await ready;
  switch (msg?.type) {
    case MSG.GET_STATE:
      ports.get(port) && (ports.get(port).sentKey = undefined);
      return sendState(port);
    case MSG.SCAN:
      return runScan();
    case MSG.START:
      return startRun();
    case MSG.PAUSE:
      return pauseRun('user');
    case MSG.RESUME:
      return resumeRun();
    case MSG.STOP:
      return stopRun();
    case MSG.RETRY_FAILED:
      return retryFailed();
    case MSG.SAVE_SETTINGS:
      settings = await store.saveSettings(msg.settings || {});
      return;
    default:
      console.warn('[IconBro] unknown message', msg);
  }
}

function runSummary() {
  if (!run) return null;
  const counts = { total: run.entries.length, queued: 0, inflight: 0, done: 0 };
  for (const r of [STATUS.FIXED, STATUS.NO_ICON, STATUS.FAILED, STATUS.REDIRECTED]) counts[r] = 0;
  for (const e of run.entries) {
    counts[e.state]++;
    if (e.result) counts[e.result]++;
  }
  return {
    id: run.id,
    status: run.status,
    pausedReason: run.pausedReason || null,
    counts,
    startedAt: run.startedAt,
    activeMs: run.activeMs + (run.status === 'running' ? Date.now() - run.resumedAt : 0),
    rev: run.rev,
  };
}

function sendState(port) {
  const meta = ports.get(port);
  if (!meta) return;
  const state = { scan: { ...live.scan }, summary: live.summary, run: runSummary() };
  if (meta.wantsEntries) {
    const key = run ? `${run.id}:${run.rev}` : 'none';
    if (key !== meta.sentKey) {
      state.entries = run ? run.entries.map(({ tabId, ...e }) => e) : [];
      meta.sentKey = key;
    }
  }
  try {
    port.postMessage({ type: MSG.STATE_UPDATE, state });
  } catch {
    ports.delete(port);
  }
}

function broadcast(immediate = false) {
  if (immediate) {
    clearTimeout(broadcastTimer);
    broadcastTimer = null;
    flushBroadcast();
    return;
  }
  if (broadcastTimer) return;
  const wait = Math.max(0, BROADCAST_INTERVAL_MS - (Date.now() - lastBroadcast));
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    flushBroadcast();
  }, wait);
}

function flushBroadcast() {
  lastBroadcast = Date.now();
  for (const port of ports.keys()) sendState(port);
}

// ---------------------------------------------------------------------------
// Scan

function isRunActive() {
  return !!run && (run.status === 'running' || run.status === 'paused');
}

function runScan() {
  if (scanPromise) return scanPromise;
  if (isRunActive()) return Promise.resolve(); // the UI disables Re-scan during a run
  scanPromise = doScan().finally(() => {
    scanPromise = null;
  });
  return scanPromise;
}

async function doScan() {
  live.scan = { status: 'scanning', done: 0, total: 0, error: null };
  broadcast(true);

  try {
    const t0 = performance.now();
    const { items } = flatten(await getTree());

    const counts = {
      bookmarks: items.length,
      checked: 0,       // bookmarks that were checked (not skipped)
      unique: 0,        // unique URLs among checked bookmarks
      duplicates: 0,    // checked bookmarks sharing a URL with another one
      ok: 0,
      missing: 0,
      missingUnique: 0, // what a run would actually visit
      error: 0,
      skipped: 0,
      skippedBy: {},
    };

    const toCheck = [];
    for (const it of items) {
      it.skip = classify(it.url, settings);
      if (it.skip) {
        counts.skipped++;
        counts.skippedBy[it.skip] = (counts.skippedBy[it.skip] || 0) + 1;
      } else {
        toCheck.push(it);
      }
    }
    const groups = dedupe(toCheck);
    counts.checked = toCheck.length;
    counts.unique = groups.size;
    counts.duplicates = toCheck.length - groups.size;
    live.scan.total = groups.size;
    broadcast();

    const { results, blank } = await checkMany([...groups.keys()], {
      parallel: SCAN_PARALLEL,
      onProgress: (done) => {
        live.scan.done = done;
        broadcast();
      },
    });

    for (const it of items) {
      if (it.skip) {
        it.status = STATUS.SKIPPED;
        continue;
      }
      const r = results.get(it.url);
      it.status = r === 'missing' ? STATUS.MISSING : r === 'ok' ? STATUS.OK : STATUS.ERROR;
      counts[it.status]++;
    }
    for (const r of results.values()) if (r === 'missing') counts.missingUnique++;

    const summary = {
      scannedAt: Date.now(),
      durationMs: Math.round(performance.now() - t0),
      blankHash: blank,
      counts,
    };
    await store.saveScan(summary, items);
    live.summary = summary;
    live.scan = { status: 'done', done: groups.size, total: groups.size, error: null };

    // A fresh scan reflects reality, so a finished/stopped run's results are no longer needed.
    if (run && !isRunActive()) {
      run = null;
      await store.saveRun(null);
      updateBadge();
    }
    console.info('[IconBro] scan done', summary);
  } catch (err) {
    console.error('[IconBro] scan failed', err);
    live.scan = { ...live.scan, status: 'error', error: String(err?.message || err) };
  }
  broadcast(true);
}

// ---------------------------------------------------------------------------
// Run lifecycle

async function startRun() {
  if (isRunActive()) return;
  await runScan(); // always queue from a fresh scan; it takes well under a second
  if (isRunActive() || live.scan.status !== 'done') return;

  const items = await store.loadScanItems();
  const unchecked = await store.getUncheckedFolders();
  const urls = new Set();
  for (const it of items) {
    if (it.status === STATUS.MISSING && !unchecked.has(it.folderIds[it.folderIds.length - 1])) urls.add(it.url);
  }
  if (!urls.size) return broadcast(true);

  const now = Date.now();
  run = {
    id: now,
    status: 'running',
    pausedReason: null,
    windowId: null,
    keeperTabId: null,
    workerTabIds: [],
    startedAt: now,
    resumedAt: now,
    activeMs: 0,
    rev: 0,
    entries: [...urls].map((url) => ({ url, state: 'queued' })),
  };
  await persist();
  startHeartbeat();
  updateBadge();
  broadcast(true);
  pump();
}

async function pauseRun(reason) {
  if (!run || run.status !== 'running') return;
  run.status = 'paused';
  run.pausedReason = reason;
  run.activeMs += Date.now() - run.resumedAt;
  abortInflight();
  for (const id of run.workerTabIds || []) blankTab(id); // no site keeps running while paused
  stopHeartbeat();
  await persist();
  updateBadge();
  broadcast(true);
}

async function resumeRun() {
  if (!run || run.status !== 'paused') return;
  run.status = 'running';
  run.pausedReason = null;
  run.resumedAt = Date.now();
  try {
    await ensurePool(true); // re-create closed tabs / apply a changed concurrency setting
  } catch (err) {
    console.error('[IconBro] could not prepare the IconBro window', err);
  }
  await persist();
  startHeartbeat();
  updateBadge();
  broadcast(true);
  pump();
}

async function stopRun() {
  if (!isRunActive()) return;
  if (run.status === 'running') run.activeMs += Date.now() - run.resumedAt;
  run.status = 'stopped';
  run.pausedReason = null;
  abortInflight();
  closeRunWindow();
  stopHeartbeat();
  await persist();
  updateBadge();
  broadcast(true);
}

async function finishRun() {
  run.status = 'done';
  run.activeMs += Date.now() - run.resumedAt;
  closeRunWindow();
  stopHeartbeat();
  await persist();
  updateBadge();
  broadcast(true);
  console.info('[IconBro] run finished', runSummary());
}

async function retryFailed() {
  if (!run) return;
  let n = 0;
  for (const e of run.entries) {
    if (e.state === 'done' && e.result === STATUS.FAILED) {
      e.state = 'queued';
      delete e.result;
      delete e.error;
      delete e.finalUrl;
      delete e.redirected;
      n++;
    }
  }
  if (!n) return;
  run.rev++;
  if (run.status === 'done' || run.status === 'stopped') {
    run.status = 'running';
    run.resumedAt = Date.now();
    startHeartbeat();
  }
  await persist();
  updateBadge();
  broadcast(true);
  if (run.status === 'running') pump();
}

/** After a service-worker restart or browser start: reconcile the stored run with reality. */
async function recoverRun() {
  for (const e of run.entries) {
    if (e.state === 'inflight') {
      e.state = 'queued';
      delete e.tabId;
    }
  }
  if (run.windowId != null && (await windowExists(run.windowId))) {
    // Tab ids survive a worker restart; keep only the pool tabs that still exist.
    const alive = new Set((await chrome.tabs.query({ windowId: run.windowId })).map((t) => t.id));
    run.workerTabIds = (run.workerTabIds || []).filter((id) => alive.has(id));
  } else {
    run.windowId = null;
    run.keeperTabId = null;
    run.workerTabIds = [];
  }
  if (run.status === 'running' && run.windowId == null) {
    // Browser was restarted (or the window vanished): don't silently reopen pages — offer Resume.
    run.status = 'paused';
    run.pausedReason = 'interrupted';
    run.activeMs += Math.max(0, Date.now() - run.resumedAt);
  }
  run.rev++;
  await persist();
  updateBadge();
  if (run.status === 'running') {
    startHeartbeat();
    pump();
  } else {
    stopHeartbeat();
  }
}

// ---------------------------------------------------------------------------
// The visit queue

let pumping = false;
let pumpAgain = false;

async function pump() {
  if (pumping) {
    pumpAgain = true;
    return;
  }
  pumping = true;
  try {
    do {
      pumpAgain = false;
      await pumpOnce();
    } while (pumpAgain);
  } finally {
    pumping = false;
  }
}

const busyTabs = new Set(); // pool tabs currently loading a bookmark

function wantedPoolSize() {
  return Math.min(8, Math.max(1, Number(settings.concurrency) || 3));
}

async function pumpOnce() {
  while (run && run.status === 'running') {
    const entry = run.entries.find((e) => e.state === 'queued');
    if (!entry) {
      if (active === 0) await finishRun();
      return;
    }

    try {
      await ensurePool(false);
    } catch (err) {
      console.error('[IconBro] could not create the IconBro window', err);
      await pauseRun('window-error');
      return;
    }
    if (!run || run.status !== 'running') return;

    const limit = Math.min(wantedPoolSize(), run.workerTabIds.length);
    if (active >= limit) return;
    const tabId = run.workerTabIds.find((id) => !busyTabs.has(id));
    if (tabId == null) return;

    entry.state = 'inflight';
    entry.tabId = tabId;
    run.rev++;
    persistSoon();
    broadcast();
    busyTabs.add(tabId);
    active++;
    visit(entry, run.id, tabId)
      .catch((err) => console.error('[IconBro] visit failed', entry.url, err))
      .finally(() => {
        busyTabs.delete(tabId);
        active--;
        pump();
      });

    const delay = Number(settings.delayMs) || 0;
    if (delay > 0) await sleep(delay);
  }
}

/**
 * Makes sure IconBro's window and its pool of worker tabs exist.
 * All tabs are created together with the window, so the tab strip doesn't change during the run
 * (on Windows, tab strip changes can pull an inactive window to the front). Tabs are only added
 * later if the pool is empty, or on resume (`grow`) when tabs were closed or concurrency raised.
 */
async function ensurePool(grow) {
  const want = wantedPoolSize();
  if (run.windowId != null && (await windowExists(run.windowId))) {
    const have = run.workerTabIds.length;
    if (have >= want || (have > 0 && !grow)) return;
    startWindowIntro();
    for (let i = have; i < want; i++) {
      noteOp('tabs.create');
      const tab = await chrome.tabs.create({ windowId: run.windowId, url: 'about:blank', active: false });
      run.workerTabIds.push(tab.id);
      chrome.tabs.update(tab.id, { muted: true }).catch(() => {});
    }
    await persist();
    return;
  }

  // One dedicated, unfocused window, half the size of the user's window and centered on it.
  // The first tab is a status page; the others are the worker tabs.
  startWindowIntro();
  noteOp('windows.create');
  const win = await chrome.windows.create({
    url: [chrome.runtime.getURL('working.html'), ...Array(want).fill('about:blank')],
    type: 'normal',
    focused: false,
    ...(await windowGeometry()),
  });
  run.windowId = win.id;
  run.keeperTabId = win.tabs?.[0]?.id ?? null;
  run.workerTabIds = (win.tabs || []).slice(1).map((t) => t.id);
  for (const id of run.workerTabIds) chrome.tabs.update(id, { muted: true }).catch(() => {});
  await persist();
}

async function windowGeometry() {
  try {
    const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (w.width && w.height) {
      const width = Math.max(520, Math.round(w.width / 2));
      const height = Math.max(400, Math.round(w.height / 2));
      return {
        width,
        height,
        left: Math.round(w.left + (w.width - width) / 2),
        top: Math.round(w.top + (w.height - height) / 2),
      };
    }
  } catch {
    // no normal window to measure: fall through
  }
  return { width: 800, height: 600 };
}

function closeRunWindow() {
  if (run?.windowId == null) return;
  const id = run.windowId;
  run.windowId = null; // clear first so onRemoved doesn't treat it as "closed by the user"
  run.keeperTabId = null;
  run.workerTabIds = [];
  chrome.windows.remove(id).catch(() => {});
}

function blankTab(tabId) {
  noteOp('tabs.update(about:blank)');
  chrome.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
}

function stillCurrent(runId, entry) {
  return run && run.id === runId && entry.state === 'inflight';
}

function requeue(entry) {
  entry.state = 'queued';
  delete entry.tabId;
  run.rev++;
  persistSoon();
  broadcast();
}

async function visit(entry, runId, tabId) {
  // Register the watch first, then navigate the existing tab (no new tab, no tab strip change).
  const watching = watchTab(tabId, entry.url);
  try {
    guardFocus();
    noteOp('tabs.update(url)');
    await chrome.tabs.update(tabId, { url: entry.url });
  } catch {
    inflight.get(tabId)?.finish('aborted');
    dropWorker(tabId); // the tab is gone
    if (stillCurrent(runId, entry)) requeue(entry);
    return;
  }

  const outcome = await watching;
  if (outcome.reason === 'aborted') {
    if (stillCurrent(runId, entry)) requeue(entry);
    return;
  }
  if (!stillCurrent(runId, entry)) return;

  // The tab stays open (it's reused for the next bookmark); re-check the stored icon now.
  let present = await checkPresent(entry.url);
  if (!present && outcome.gotIcon) {
    await sleep(RECHECK_RETRY_MS);
    present = await checkPresent(entry.url);
  }
  if (!stillCurrent(runId, entry)) return;

  const finalUrl = outcome.finalUrl && outcome.finalUrl !== entry.url ? outcome.finalUrl : undefined;
  const redirected = !!finalUrl && isSignificantRedirect(entry.url, finalUrl);

  let result;
  if (present) result = STATUS.FIXED;
  else if (outcome.reason === 'error' || outcome.reason === 'timeout') result = STATUS.FAILED;
  else if (redirected) result = STATUS.REDIRECTED;
  else result = STATUS.NO_ICON;

  entry.state = 'done';
  entry.result = result;
  delete entry.tabId;
  if (finalUrl) entry.finalUrl = finalUrl;
  if (redirected) entry.redirected = true;
  if (result === STATUS.FAILED) entry.error = outcome.error || outcome.reason;
  run.rev++;
  await persist();
  updateBadge();
  broadcast();
}

async function checkPresent(url) {
  try {
    return !(await isMissing(url));
  } catch {
    return false;
  }
}

function dropWorker(tabId) {
  if (!run?.workerTabIds?.includes(tabId)) return;
  run.workerTabIds = run.workerTabIds.filter((id) => id !== tabId);
  persistSoon();
}

// ---------------------------------------------------------------------------
// Watching a tab until it is "finished"

function watchTab(tabId, url) {
  return new Promise((resolve) => {
    const ctx = { tabId, url, startedAt: Date.now(), started: false, finalUrl: null, gotIcon: false, done: false, timers: {} };
    ctx.finish = (reason, error) => {
      if (ctx.done) return;
      ctx.done = true;
      for (const t of Object.values(ctx.timers)) clearTimeout(t);
      inflight.delete(tabId);
      resolve({ reason, error, finalUrl: ctx.finalUrl, gotIcon: ctx.gotIcon });
    };
    ctx.timers.timeout = setTimeout(() => ctx.finish('timeout', 'timeout'), Number(settings.timeoutMs) || 15000);
    inflight.set(tabId, ctx);
  });
}

const isWebUrl = (u) => typeof u === 'string' && /^https?:/i.test(u);

function applyTabState(ctx, info, tab) {
  // A reused tab still reports events from its previous page (or its initial about:blank).
  // Ignore everything until our navigation has started.
  if (!ctx.started) {
    if (info.status === 'loading' && isWebUrl(tab?.pendingUrl || tab?.url)) ctx.started = true;
    else return;
  }
  if (isWebUrl(tab?.url)) ctx.finalUrl = tab.url;
  if (info.favIconUrl && !ctx.gotIcon) {
    // Success: an icon arrived. Give Chrome a moment to store it, then move on.
    ctx.gotIcon = true;
    clearTimeout(ctx.timers.grace);
    ctx.timers.settle = setTimeout(() => ctx.finish('icon'), SETTLE_MS);
    return;
  }
  if (ctx.gotIcon) return;
  if (info.status === 'loading') {
    clearTimeout(ctx.timers.grace); // e.g. a JS redirect started a new navigation
  } else if (info.status === 'complete') {
    clearTimeout(ctx.timers.grace);
    ctx.timers.grace = setTimeout(() => ctx.finish('complete'), Number(settings.graceMs) || 0);
  }
}

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  const ctx = inflight.get(tabId);
  if (ctx) applyTabState(ctx, info, tab);
});

chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId !== 0 || !isWebUrl(details.url)) return;
  const ctx = inflight.get(details.tabId);
  if (ctx) ctx.started = true;
});

chrome.webNavigation.onErrorOccurred.addListener((details) => {
  if (details.frameId !== 0) return;
  const ctx = inflight.get(details.tabId);
  // ERR_ABORTED happens when a navigation is replaced (redirects, downloads): not a failure by itself.
  if (ctx && ctx.started && details.error !== 'net::ERR_ABORTED') ctx.finish('error', details.error);
});

chrome.tabs.onRemoved.addListener(async (tabId, info) => {
  inflight.get(tabId)?.finish('aborted'); // its bookmark goes back to the queue
  await ready;
  if (!run || info.isWindowClosing || info.windowId !== run.windowId) return;
  if (tabId === run.keeperTabId) run.keeperTabId = null;
  dropWorker(tabId);
  // The user closed every worker tab but left the window open: pause rather than re-open them.
  if (run.status === 'running' && run.workerTabIds.length === 0) await pauseRun('tabs-closed');
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  await ready;
  if (!run || windowId !== run.windowId) return;
  // The user closed the IconBro window: pause instead of failing everything.
  run.windowId = null;
  run.keeperTabId = null;
  run.workerTabIds = [];
  abortInflight();
  if (run.status === 'running') await pauseRun('window-closed');
  else await persist();
});

// ---------------------------------------------------------------------------
// Focus guard (backstop). The window may come to the front when it is first created; after
// that, if focus jumps to it right after one of *our* tab operations while the user was
// elsewhere, send it back. Also logs what preceded each focus change, for diagnosis.

const FOCUS_GUARD_MS = 1500;
const WINDOW_INTRO_MS = 2000;
let focusGuardUntil = 0;
let windowIntroUntil = 0;
let lastFocusedWindow = chrome.windows.WINDOW_ID_NONE; // where the user was (another app = NONE)
let lastOp = { name: 'none', at: 0 };

function noteOp(name) {
  lastOp = { name, at: Date.now() };
}

function startWindowIntro() {
  windowIntroUntil = Date.now() + WINDOW_INTRO_MS;
  focusGuardUntil = 0;
}

function guardFocus() {
  if (Date.now() < windowIntroUntil) return;
  focusGuardUntil = Date.now() + FOCUS_GUARD_MS;
}

chrome.windows.onFocusChanged.addListener((windowId) => {
  const ours = run?.windowId;
  if (ours != null && windowId === ours) {
    // TEMP diagnostics: what did IconBro do right before its window got focus?
    console.info('[IconBro] focus → IconBro window', {
      lastOp: lastOp.name,
      msAfterLastOp: Date.now() - lastOp.at,
      intro: Date.now() < windowIntroUntil,
      userWasIn: lastFocusedWindow,
    });
  }
  if (ours != null && windowId === ours && lastFocusedWindow !== ours && Date.now() < focusGuardUntil) {
    const back = lastFocusedWindow;
    if (back !== chrome.windows.WINDOW_ID_NONE) {
      chrome.windows.update(back, { focused: true }).catch(() => {});
    } else {
      // The user was in another application: just push our window back down.
      chrome.windows.update(ours, { focused: false }).catch(() => {});
    }
    return; // keep lastFocusedWindow pointing at where the user really is
  }
  lastFocusedWindow = windowId;
});

function abortInflight() {
  for (const ctx of [...inflight.values()]) {
    ctx.finish('aborted');
    blankTab(ctx.tabId);
  }
}

// ---------------------------------------------------------------------------
// Heartbeat: keeps a long run moving even if the worker was stopped in between.

function startHeartbeat() {
  chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 0.5 });
}

function stopHeartbeat() {
  chrome.alarms.clear(HEARTBEAT_ALARM);
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== HEARTBEAT_ALARM) return;
  await ready;
  if (!run || run.status !== 'running') return stopHeartbeat();
  // Watchdog for tabs that somehow never finished.
  const limit = (Number(settings.timeoutMs) || 15000) + 15000;
  for (const ctx of [...inflight.values()]) {
    if (Date.now() - ctx.startedAt > limit) ctx.finish('timeout', 'timeout');
  }
  pump();
});

// ---------------------------------------------------------------------------
// Badge, persistence, helpers

function updateBadge() {
  if (!isRunActive()) {
    chrome.action.setBadgeText({ text: '' });
    return;
  }
  const remaining = run.entries.reduce((n, e) => n + (e.state !== 'done' ? 1 : 0), 0);
  const text = remaining > 9999 ? '9k+' : remaining > 999 ? Math.floor(remaining / 1000) + 'k' : String(remaining);
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: run.status === 'paused' ? '#6b7280' : '#4f46e5' });
}

let persistTimer = null;

function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persist();
  }, 250);
}

async function persist() {
  clearTimeout(persistTimer);
  persistTimer = null;
  await store.saveRun(run);
}

async function windowExists(id) {
  if (id == null) return false;
  try {
    await chrome.windows.get(id);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
