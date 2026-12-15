// Status page shown as the first tab of IconBro's own window.
import { MSG, PORT_NAME } from './lib/messages.js';
import { t, applyI18n, formatNumber } from './lib/i18n.js';

applyI18n();
document.title = t('workingTitle');

const TITLE_INTERVAL_MS = 2000;
let lastTitleAt = 0;

const port = chrome.runtime.connect({ name: PORT_NAME });
port.onMessage.addListener((msg) => {
  if (msg.type !== MSG.STATE_UPDATE || !msg.state.run) return;
  const { status, counts } = msg.state.run;
  const done = formatNumber(counts.done);
  const total = formatNumber(counts.total);
  document.getElementById('fill').style.width = (counts.total ? (counts.done / counts.total) * 100 : 0) + '%';
  document.getElementById('progress').textContent = t('runStatus_' + status) + ' ' + t('runProgress', done, total);
  // Title changes are throttled: they're visible in the taskbar, so keep them calm.
  if (Date.now() - lastTitleAt >= TITLE_INTERVAL_MS || counts.done === counts.total) {
    lastTitleAt = Date.now();
    document.title = t('workingTitleProgress', done, total);
  }
});
