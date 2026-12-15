// Settings and persisted state helpers (chrome.storage.local).

export const DEFAULT_SETTINGS = Object.freeze({
  concurrency: 3,       // 1–8 tabs at a time
  timeoutMs: 15000,     // hard limit per tab
  graceMs: 2000,        // wait after 'complete' for an icon to show up
  delayMs: 0,           // pause between tabs
  skipLocal: true,      // skip localhost, private IPs, .local
  excludedDomains: [],  // user-defined, matches the domain and its subdomains
  cleanHistory: false,  // remove IconBro's visits from history (optional permission)
});

const KEYS = Object.freeze({
  settings: 'settings',
  scanSummary: 'scanSummary',
  scanItems: 'scanItems',
  run: 'run',
  uncheckedFolders: 'uncheckedFolders',
});

async function get(key) {
  const r = await chrome.storage.local.get(key);
  return r[key];
}

export async function getSettings() {
  return { ...DEFAULT_SETTINGS, ...((await get(KEYS.settings)) || {}) };
}

export async function saveSettings(patch) {
  const s = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ [KEYS.settings]: s });
  return s;
}

// The scan is stored in two keys so the popup can read the small summary cheaply.
export async function loadScanSummary() {
  return (await get(KEYS.scanSummary)) || null;
}

export async function loadScanItems() {
  return (await get(KEYS.scanItems)) || [];
}

export async function saveScan(summary, items) {
  await chrome.storage.local.set({ [KEYS.scanSummary]: summary, [KEYS.scanItems]: items });
}

// Folder picker: we store the folders the user unchecked, so new folders default to checked.
export async function getUncheckedFolders() {
  return new Set((await get(KEYS.uncheckedFolders)) || []);
}

export async function saveUncheckedFolders(set) {
  await chrome.storage.local.set({ [KEYS.uncheckedFolders]: [...set] });
}

export async function loadRun() {
  return (await get(KEYS.run)) || null;
}

export async function saveRun(run) {
  await chrome.storage.local.set({ [KEYS.run]: run });
}
