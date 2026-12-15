// Bookmark tree walk, filtering and de-duplication.

export const SKIP = Object.freeze({
  INVALID: 'invalid',   // URL can't be parsed
  SCHEME: 'scheme',     // javascript:, data:, file:, chrome://, about:, ...
  LOCAL: 'local',       // localhost, private IPs, .local
  EXCLUDED: 'excluded', // user-defined excluded domains
});

export function getTree() {
  return chrome.bookmarks.getTree();
}

/**
 * Flattens the bookmark tree.
 * items:   { id, title, url, folderPath, folderIds } — folderIds = ancestor folder ids, root-most first
 * folders: { id, title, parentId, depth } in display (pre-)order
 */
export function flatten(tree) {
  const items = [];
  const folders = [];
  const walk = (node, path, ancestors) => {
    if (node.url !== undefined) {
      items.push({
        id: node.id,
        title: node.title || '',
        url: node.url,
        folderPath: path.join(' / '),
        folderIds: ancestors,
      });
      return;
    }
    const isRoot = !node.parentId; // the invisible root node (id "0")
    const nextPath = isRoot ? path : [...path, node.title || ''];
    const nextAnc = isRoot ? ancestors : [...ancestors, node.id];
    if (!isRoot) {
      folders.push({ id: node.id, title: node.title || '', parentId: node.parentId, depth: ancestors.length });
    }
    for (const child of node.children || []) walk(child, nextPath, nextAnc);
  };
  for (const root of tree) walk(root, [], []);
  return { items, folders };
}

/** Returns a SKIP reason, or null if the URL should be checked/visited. */
export function classify(url, settings) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return SKIP.INVALID;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return SKIP.SCHEME;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (settings.skipLocal && isLocalHost(host)) return SKIP.LOCAL;
  if (isExcluded(host, settings.excludedDomains)) return SKIP.EXCLUDED;
  return null;
}

export function isLocalHost(host) {
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (/\.(local|lan|internal|home\.arpa)$/.test(host)) return true;

  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = +v4[1], b = +v4[2];
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 169 && b === 254) ||          // link-local
      (a === 100 && b >= 64 && b <= 127)   // carrier-grade NAT (e.g. Tailscale)
    );
  }
  if (host.includes(':')) {
    // IPv6: loopback, unspecified, unique-local (fc00::/7), link-local (fe80::/10)
    return host === '::1' || host === '::' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
  }
  // Single-label intranet names like "nas" or "router"
  return !host.includes('.');
}

export function normalizeDomain(d) {
  return String(d || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^\*?\./, '');
}

export function isExcluded(host, domains) {
  if (!domains || !domains.length) return false;
  for (const raw of domains) {
    const d = normalizeDomain(raw);
    if (d && (host === d || host.endsWith('.' + d))) return true;
  }
  return false;
}

const LOGIN_PATH = /\/(log[-_]?in|sign[-_]?in|auth|sso|oauth2?|session|account\/login)(\/|$|\?|\.)/i;

/**
 * A redirect "differs a lot" when the host changes (ignoring a leading www.), or when the page
 * stays on the same host but lands on a login-like address. http→https and path changes are fine.
 */
export function isSignificantRedirect(fromUrl, toUrl) {
  let a, b;
  try {
    a = new URL(fromUrl);
    b = new URL(toUrl);
  } catch {
    return false;
  }
  const host = (u) => u.hostname.toLowerCase().replace(/^www\./, '');
  if (host(a) !== host(b)) return true;
  // (Login hosts like accounts.example.com are already covered by the host change above.)
  const wasLogin = LOGIN_PATH.test(a.pathname + '/');
  return !wasLogin && LOGIN_PATH.test(b.pathname + '/');
}

/** Groups items by exact URL (Chrome stores favicons per page URL). Returns Map<url, item[]>. */
export function dedupe(items) {
  const groups = new Map();
  for (const it of items) {
    const g = groups.get(it.url);
    if (g) g.push(it);
    else groups.set(it.url, [it]);
  }
  return groups;
}
