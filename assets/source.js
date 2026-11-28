// Reads the photo folder through IIS Directory Browsing and merges in the
// optional thumbnail manifest written by tools\Build-Thumbnails.ps1.

const DEFAULTS = {
  title: 'Photos',
  photosUrl: 'photos/',
  thumbsUrl: 'thumbs/',
  imageExtensions: ['jpg', 'jpeg', 'jfif', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg', 'heic', 'heif', 'tif', 'tiff'],
  videoExtensions: ['mp4', 'm4v', 'webm', 'mov', 'ogv'],
  hiddenFolders: ['@eaDir', '$RECYCLE.BIN', 'System Volume Information', '.thumbnails', 'thumbs'],
  defaultSort: 'name',
  defaultTileSize: 'm',
  defaultRecursive: false,
  defaultCrop: true,
  defaultGroupByMonth: true,
  slideshowSeconds: 4,
  scanConcurrency: 4,
};

export const config = Object.assign({}, DEFAULTS, window.GALLERY_CONFIG || {});

const withSlash = (u) => (u.endsWith('/') ? u : u + '/');
const ROOT = new URL(withSlash(config.photosUrl), location.href);
const THUMBS = config.thumbsUrl ? new URL(withSlash(config.thumbsUrl), location.href) : null;
const IMAGE_EXT = new Set(config.imageExtensions.map((e) => e.toLowerCase().replace(/^\./, '')));
const VIDEO_EXT = new Set(config.videoExtensions.map((e) => e.toLowerCase().replace(/^\./, '')));
const HIDDEN = new Set(config.hiddenFolders.map((f) => f.toLowerCase()));

export class ListingError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code; // forbidden | notfound | default-doc | network | http
    this.status = status;
  }
}

export function extOf(name) {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
}

export function kindOf(name) {
  const e = extOf(name);
  if (IMAGE_EXT.has(e)) return 'image';
  if (VIDEO_EXT.has(e)) return 'video';
  return null;
}

const encPath = (rel) => rel.split('/').map(encodeURIComponent).join('/');
export const joinPath = (a, b) => (a ? a + '/' + b : b);
export const parentOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
export const baseName = (rel) => rel.slice(rel.lastIndexOf('/') + 1);

export function fileUrl(rel) {
  return new URL(encPath(rel), ROOT).href;
}
function folderUrl(rel) {
  return rel ? new URL(encPath(rel) + '/', ROOT).href : ROOT.href;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ---- Listing parser -------------------------------------------------------

// IIS short dates follow the server's regional format: 11/28/2026, 28/11/2026,
// 2026-11-28, 28.11.2026 ... with "2:15 PM" or "14:15".
const DATE_RE = /(\d{1,4})[\/.\-](\d{1,2})[\/.\-](\d{1,4})\.?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp]\.?[Mm]\.?)?/;

export function parseListingDate(text) {
  const m = DATE_RE.exec(text);
  if (m) {
    let [a, b, c] = [m[1], m[2], m[3]].map(Number);
    let y, mo, d;
    if (m[1].length === 4) [y, mo, d] = [a, b, c];
    else if (a > 12) [d, mo, y] = [a, b, c];
    else [mo, d, y] = [a, b, c];
    if (y < 100) y += 2000;
    let h = Number(m[4]);
    const ap = m[7] && m[7][0].toLowerCase();
    if (ap === 'p' && h < 12) h += 12;
    if (ap === 'a' && h === 12) h = 0;
    const t = new Date(y, mo - 1, d, h, Number(m[5]), Number(m[6] || 0)).getTime();
    if (!Number.isNaN(t)) return t;
  }
  // Long dates ("Saturday, November 28, 2026 2:15 PM") and other servers.
  const t = Date.parse(text.replace(/\s+/g, ' ').trim());
  return Number.isNaN(t) ? null : t;
}

function metaNear(a) {
  // IIS: "11/28/2026  2:15 PM        12345 <A HREF=...>" (text before the link).
  // nginx/Apache-style: "<a href=...>name</a>   28-Nov-2026 14:15   12345" (after).
  for (const node of [a.previousSibling, a.nextSibling]) {
    if (!node || node.nodeType !== Node.TEXT_NODE) continue;
    const line = node.textContent.split('\n').filter((l) => l.trim()).pop() || node.textContent;
    const m = /^\s*(.*?)\s+(<dir>|-|\d+)\s*$/i.exec(line);
    if (m) {
      const date = parseListingDate(m[1]);
      const size = /^\d+$/.test(m[2]) ? Number(m[2]) : null;
      if (date !== null || size !== null) return { date, size, dir: /dir/i.test(m[2]) };
    }
  }
  return { date: null, size: null, dir: false };
}

export function parseListing(html, url) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (doc.querySelector('meta[name="photo-gallery-app"]')) {
    throw new ListingError('default-doc', 'The photo folder returned this gallery page instead of a file list.');
  }
  const base = new URL(url);
  const basePath = safeDecode(base.pathname).toLowerCase();
  const folders = [];
  const files = [];
  const seen = new Set();
  for (const a of doc.querySelectorAll('a[href]')) {
    let u;
    try {
      u = new URL(a.getAttribute('href'), base);
    } catch {
      continue;
    }
    if (u.origin !== base.origin || u.search) continue;
    const full = safeDecode(u.pathname);
    if (!full.toLowerCase().startsWith(basePath)) continue; // parent link, other places
    let rest = full.slice(basePath.length);
    const isDir = rest.endsWith('/');
    if (isDir) rest = rest.slice(0, -1);
    if (!rest || rest.includes('/')) continue;
    const key = rest.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const meta = metaNear(a);
    if (isDir || meta.dir) folders.push({ name: rest, mtime: meta.date });
    else files.push({ name: rest, size: meta.size, mtime: meta.date });
  }
  return { folders, files };
}

// ---- Thumbnail manifest ---------------------------------------------------

let manifestPromise = null;

export function loadManifest() {
  if (!THUMBS) return Promise.resolve(null);
  if (!manifestPromise) {
    manifestPromise = fetch(new URL('manifest.json', THUMBS), { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => {
        if (!m || !m.photos) return null;
        const lower = new Map();
        for (const k of Object.keys(m.photos)) lower.set(k.toLowerCase(), m.photos[k]);
        return { exact: m.photos, lower, generated: m.generated };
      })
      .catch(() => null);
  }
  return manifestPromise;
}

function manifestEntry(manifest, rel) {
  if (!manifest) return null;
  return manifest.exact[rel] || manifest.lower.get(rel.toLowerCase()) || null;
}

// ---- Folder reading -------------------------------------------------------

const cache = new Map();

export function clearCache() {
  cache.clear();
  manifestPromise = null;
}

function hiddenFolder(name) {
  return name.startsWith('.') || HIDDEN.has(name.toLowerCase());
}

async function fetchFolder(rel) {
  const url = folderUrl(rel);
  let res;
  try {
    res = await fetch(url, { cache: 'no-cache', headers: { Accept: 'text/html' } });
  } catch (e) {
    throw new ListingError('network', 'Could not reach the server.');
  }
  if (res.status === 403) throw new ListingError('forbidden', 'Directory Browsing is off for this folder.', 403);
  if (res.status === 404) throw new ListingError('notfound', 'This folder does not exist.', 404);
  if (!res.ok) throw new ListingError('http', `The server answered ${res.status} ${res.statusText}.`, res.status);
  const type = res.headers.get('content-type') || '';
  if (type && !type.includes('html')) {
    throw new ListingError('http', `The folder URL returned ${type} instead of a file list.`);
  }
  const [html, manifest] = await Promise.all([res.text(), loadManifest()]);
  const listing = parseListing(html, res.url || url);

  const folders = listing.folders
    .filter((f) => !hiddenFolder(f.name))
    .map((f) => ({ type: 'folder', name: f.name, path: joinPath(rel, f.name), mtime: f.mtime }));

  const items = [];
  for (const f of listing.files) {
    const kind = kindOf(f.name);
    if (!kind) continue;
    const path = joinPath(rel, f.name);
    const m = manifestEntry(manifest, path);
    // A thumbnail only counts if it was made from this exact file.
    const fresh = m && (f.size == null || m.s == null || m.s === f.size);
    const taken = fresh && m.t ? Date.parse(m.t) : null;
    items.push({
      type: kind,
      name: f.name,
      path,
      folder: rel,
      url: fileUrl(path),
      size: f.size ?? (fresh ? m.s : null),
      mtime: f.mtime,
      taken: Number.isNaN(taken) ? null : taken,
      date: (Number.isNaN(taken) ? null : taken) ?? f.mtime ?? null,
      thumb: fresh && m.th && THUMBS ? new URL(encPath(m.th), THUMBS).href + (m.v ? `?v=${m.v}` : '') : null,
      w: fresh ? m.w || null : null,
      h: fresh ? m.h || null : null,
    });
  }
  return { path: rel, folders, items, hasManifest: !!manifest };
}

export function listFolder(rel) {
  if (!cache.has(rel)) {
    const p = fetchFolder(rel);
    cache.set(rel, p);
    p.catch(() => cache.delete(rel));
  }
  return cache.get(rel);
}

// Reads a folder and every folder under it. onProgress(foldersRead, itemsFound).
export async function crawl(rel, { onProgress, signal } = {}) {
  const queue = [rel];
  const all = [];
  let done = 0;
  let firstError = null;
  let active = 0;
  const limit = Math.max(1, config.scanConcurrency | 0);

  await new Promise((resolve) => {
    const pump = () => {
      if (signal && signal.aborted) return resolve();
      while (active < limit && queue.length) {
        const next = queue.shift();
        active++;
        listFolder(next)
          .then((r) => {
            all.push(...r.items);
            for (const f of r.folders) queue.push(f.path);
          })
          .catch((e) => {
            // The starting folder failing is fatal; a broken subfolder is skipped.
            if (next === rel) firstError = e;
          })
          .finally(() => {
            active--;
            done++;
            if (onProgress) onProgress(done, all.length);
            if (!queue.length && !active) resolve();
            else pump();
          });
      }
    };
    pump();
  });
  if (firstError) throw firstError;
  return all;
}

// Cover photo and counts for an album card. Looks a few levels down when a
// folder only holds other folders.
const previews = new Map();

export function folderPreview(rel) {
  if (!previews.has(rel)) {
    const p = (async () => {
      const r = await listFolder(rel);
      let cover = r.items.find((i) => i.type === 'image' && i.thumb) || r.items.find((i) => i.type === 'image') || r.items[0] || null;
      if (!cover) {
        for (const f of r.folders.slice(0, 6)) {
          try {
            const sub = await folderPreview(f.path);
            if (sub.cover) {
              cover = sub.cover;
              break;
            }
          } catch {
            /* skip unreadable folder */
          }
        }
      }
      return {
        cover,
        photos: r.items.filter((i) => i.type === 'image').length,
        videos: r.items.filter((i) => i.type === 'video').length,
        folders: r.folders.length,
      };
    })();
    previews.set(rel, p);
    p.catch(() => previews.delete(rel));
  }
  return previews.get(rel);
}

export function clearPreviews() {
  previews.clear();
}
