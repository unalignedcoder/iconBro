// Tiny i18n helpers on top of chrome.i18n (strings live in _locales/<lang>/messages.json).

export function t(key, ...subs) {
  return chrome.i18n.getMessage(key, subs.map(String)) || key;
}

/** Fills elements marked with data-i18n, data-i18n-title and data-i18n-placeholder. */
export function applyI18n(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = t(el.dataset.i18nPlaceholder);
  document.documentElement.lang = chrome.i18n.getUILanguage();
}

export function formatNumber(n) {
  return Number(n || 0).toLocaleString(chrome.i18n.getUILanguage());
}
