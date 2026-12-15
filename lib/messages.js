// Message types exchanged between the UI pages (popup, app) and the background worker.
export const PORT_NAME = 'iconbro';         // popup: summary state only
export const APP_PORT_NAME = 'iconbro:app'; // app page: also receives per-URL run results

export const MSG = Object.freeze({
  // UI -> background
  SCAN: 'SCAN',
  START: 'START',
  PAUSE: 'PAUSE',
  RESUME: 'RESUME',
  STOP: 'STOP',
  RETRY_FAILED: 'RETRY_FAILED',
  GET_STATE: 'GET_STATE',
  SAVE_SETTINGS: 'SAVE_SETTINGS',
  // background -> UI
  STATE_UPDATE: 'STATE_UPDATE',
});

// Per-bookmark status values.
export const STATUS = Object.freeze({
  OK: 'ok',             // icon present at scan time
  MISSING: 'missing',   // icon missing at scan time
  SKIPPED: 'skipped',   // filtered out, never opened
  ERROR: 'error',       // the _favicon check itself failed
  FIXED: 'fixed',
  NO_ICON: 'no-icon',
  FAILED: 'failed',
  REDIRECTED: 'redirected',
});
