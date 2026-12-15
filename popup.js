import { MSG, PORT_NAME, STATUS } from './lib/messages.js';
import { t, applyI18n, formatNumber } from './lib/i18n.js';

applyI18n();

const $ = (id) => document.getElementById(id);
const port = chrome.runtime.connect({ name: PORT_NAME });
const send = (type) => port.postMessage({ type });

port.onMessage.addListener((msg) => {
  if (msg.type === MSG.STATE_UPDATE) render(msg.state);
});

$('scanBtn').addEventListener('click', () => send(MSG.SCAN));
$('openBtn').addEventListener('click', openApp);
$('pauseBtn').addEventListener('click', () => send(MSG.PAUSE));
$('resumeBtn').addEventListener('click', () => send(MSG.RESUME));
$('stopBtn').addEventListener('click', () => send(MSG.STOP));

function render({ scan, summary, run }) {
  const scanning = scan.status === 'scanning';
  const runActive = !!run && (run.status === 'running' || run.status === 'paused');

  // Summary
  if (!summary) $('summary').textContent = t('popupNoScan');
  else if (!summary.counts.missing && !run) $('summary').textContent = t('popupNothingMissing');
  else $('summary').textContent = t('popupSummary', formatNumber(summary.counts.bookmarks), formatNumber(summary.counts.missing));

  // Progress: run takes precedence over scan
  const showProgress = runActive || scanning || scan.status === 'error';
  $('progress').hidden = !showProgress;
  if (runActive) {
    const c = run.counts;
    setBar(c.done, c.total);
    $('progressText').textContent =
      t('runStatus_' + run.status) + ' ' + t('runProgress', formatNumber(c.done), formatNumber(c.total)) +
      ' · ' + t('runCounts', formatNumber(c[STATUS.FIXED]), formatNumber(c[STATUS.NO_ICON]), formatNumber(c[STATUS.FAILED]), formatNumber(c[STATUS.REDIRECTED]));
  } else if (scanning) {
    setBar(scan.done, scan.total);
    $('progressText').textContent = t('scanProgress', formatNumber(scan.done), formatNumber(scan.total));
  } else if (scan.status === 'error') {
    setBar(0, 0);
    $('progressText').textContent = t('scanError', scan.error);
  }

  // Buttons
  $('runActions').hidden = !runActive;
  $('pauseBtn').hidden = run?.status !== 'running';
  $('resumeBtn').hidden = run?.status !== 'paused';

  $('scanBtn').hidden = runActive;
  $('scanBtn').disabled = scanning;
  $('scanBtn').textContent = t(scanning ? 'btnScanning' : summary ? 'btnRescan' : 'btnScan');

  // "Review & fix" only makes sense once a scan found something (or a run exists to look at).
  $('openBtn').textContent = t(runActive ? 'btnShowProgress' : 'btnReviewFix');
  $('openBtn').disabled = !run && !(summary && summary.counts.missingUnique > 0);
}

function setBar(done, total) {
  $('progressFill').style.width = (total ? (done / total) * 100 : 0) + '%';
}

async function openApp() {
  const url = chrome.runtime.getURL('app.html');
  const [existing] = await chrome.tabs.query({ url });
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
  window.close();
}
