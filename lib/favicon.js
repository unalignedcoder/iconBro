// Missing-icon detection through Chrome's built-in _favicon endpoint.
//
// For a URL with no cached icon, Chrome returns its default "blank" icon. We hash the icon of a URL
// that can never have one and compare every bookmark's icon hash against it. The reference hash is
// computed at runtime because the default icon can change between Chrome versions and themes.

const BLANK_PROBE_URL = 'https://iconbro-no-icon.invalid/';

export function faviconUrl(pageUrl, size = 16) {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', pageUrl);
  u.searchParams.set('size', String(size));
  return u.toString();
}

function toHex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hashOf(pageUrl) {
  // no-store: a re-check after a visit must not be served from the HTTP cache.
  const res = await fetch(faviconUrl(pageUrl), { cache: 'no-store' });
  if (!res.ok) throw new Error(`_favicon HTTP ${res.status}`);
  return toHex(await crypto.subtle.digest('SHA-256', await res.arrayBuffer()));
}

let blankPromise = null;

export function getBlankHash(refresh = false) {
  if (refresh || !blankPromise) {
    blankPromise = hashOf(BLANK_PROBE_URL).catch((err) => {
      blankPromise = null;
      throw err;
    });
  }
  return blankPromise;
}

/** true if the page currently has no cached icon. */
export async function isMissing(pageUrl) {
  const [blank, hash] = await Promise.all([getBlankHash(), hashOf(pageUrl)]);
  return hash === blank;
}

/**
 * Checks many URLs with a pool of `parallel` concurrent fetches.
 * Returns { results: Map<url, 'ok'|'missing'|'error'>, blank }.
 */
export async function checkMany(urls, { parallel = 20, onProgress } = {}) {
  const blank = await getBlankHash(true);
  const results = new Map();
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < urls.length) {
      const url = urls[next++];
      let r;
      try {
        r = (await hashOf(url)) === blank ? 'missing' : 'ok';
      } catch {
        r = 'error';
      }
      results.set(url, r);
      done++;
      onProgress?.(done, urls.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, urls.length) }, worker));
  return { results, blank };
}
