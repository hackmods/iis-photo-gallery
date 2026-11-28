// Gallery page: routing, folder view, album cards, photo grid, options.

import { config, listFolder, crawl, folderPreview, clearCache, clearPreviews, loadManifest, baseName, parentOf } from './source.js';
import { Viewer } from './viewer.js';
import { el, icon, collator, fmtDate, fmtMonth, plural, toast } from './util.js';

// ---- Preferences ----------------------------------------------------------

const PREF_KEY = 'gallery.prefs';
const SORTS = ['name', 'name-desc', 'newest', 'oldest', 'largest'];
const prefs = (() => {
  const d = {
    sort: SORTS.includes(config.defaultSort) ? config.defaultSort : 'name',
    size: ['s', 'm', 'l'].includes(config.defaultTileSize) ? config.defaultTileSize : 'm',
    theme: 'auto',
    recursive: !!config.defaultRecursive,
    crop: config.defaultCrop !== false,
    group: config.defaultGroupByMonth !== false,
    shuffle: false,
    tipDismissed: false,
  };
  try {
    Object.assign(d, JSON.parse(localStorage.getItem(PREF_KEY) || '{}'));
  } catch {
    /* private mode or bad JSON: use defaults */
  }
  return d;
})();

function savePrefs() {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable: prefs last for this visit only */
  }
}

// ---- Elements & state -----------------------------------------------------

const $ = (id) => document.getElementById(id);
const ui = {
  brandTitle: $('brand-title'),
  crumbs: $('crumbs'),
  status: $('status'),
  tip: $('tip'),
  albumsSection: $('albums-section'),
  albums: $('albums'),
  photosSection: $('photos-section'),
  photosTitle: $('photos-title'),
  grid: $('grid'),
  sentinel: $('sentinel'),
  empty: $('empty'),
  search: $('search'),
  options: $('options'),
  optionsBackdrop: $('options-backdrop'),
  optionsBtn: $('btn-options'),
  optNote: $('opt-note'),
};

const state = {
  path: null, // folder currently shown ('' = top)
  loadedKey: null,
  loading: 0,
  scanAbort: null,
  data: null, // { folders, items, hasManifest }
  view: [], // items after search + sort (what the grid and viewer show)
  rendered: 0,
  viewerPushed: false,
  openFromClick: false,
  playOnOpen: false,
  error: null,
};
const scrollMemory = new Map();

const viewer = new Viewer($('viewer'), {
  onChange: (index, item) => {
    history.replaceState(history.state, '', hashFor(state.path, item.path));
    document.title = `${item.name} – ${config.title}`;
  },
  onClose: () => closeViewer(),
  getShuffle: () => prefs.shuffle,
});

// ---- Routing --------------------------------------------------------------

const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

function hashFor(path, photo) {
  return '#/' + (path ? enc(path) : '') + (photo ? '?p=' + encodeURIComponent(photo) : '');
}

function parseHash() {
  let h = location.hash.replace(/^#/, '');
  let photo = null;
  const q = h.indexOf('?');
  if (q >= 0) {
    const params = new URLSearchParams(h.slice(q + 1));
    photo = params.get('p');
    h = h.slice(0, q);
  }
  const path = h
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .filter((s) => s !== '.' && s !== '..')
    .join('/');
  return { path, photo };
}

async function route() {
  const { path, photo } = parseHash();
  const key = `${path}|${prefs.recursive}`;
  if (key !== state.loadedKey) {
    if (state.path != null && state.path !== path) scrollMemory.set(state.path, scrollY);
    if (viewer.isOpen && path !== state.path) viewer.close();
    const ok = await loadFolder(path, key);
    if (!ok) return false;
  }
  applyPhoto(photo);
  return true;
}

function applyPhoto(photoPath) {
  if (!photoPath) {
    if (viewer.isOpen) {
      const idx = viewer.index;
      viewer.close();
      revealTile(idx);
    }
    document.title = titleFor(state.path);
    return;
  }
  let idx = state.view.findIndex((i) => i.path === photoPath);
  if (idx < 0 && state.data && state.data.items.some((i) => i.path === photoPath)) {
    // The photo is hidden by the search box: clear it so the photo can show.
    ui.search.value = '';
    render();
    idx = state.view.findIndex((i) => i.path === photoPath);
  }
  if (idx < 0 && parentOf(photoPath) !== state.path) {
    // A link made with "Include photos in subfolders" on, opened by someone who
    // has it off: show the photo in its own folder instead.
    history.replaceState(history.state, '', hashFor(parentOf(photoPath), photoPath));
    route();
    return;
  }
  if (idx < 0) {
    toast('That photo is not here any more.');
    history.replaceState(history.state, '', hashFor(state.path));
    return;
  }
  if (viewer.isOpen) {
    if (viewer.index !== idx) viewer.jump(idx);
    return;
  }
  state.viewerPushed = state.openFromClick;
  state.openFromClick = false;
  viewer.showFolder = prefs.recursive;
  viewer.open(state.view, idx, tileFor(idx));
  if (state.playOnOpen) {
    state.playOnOpen = false;
    viewer.play();
  }
}

function closeViewer() {
  if (state.viewerPushed) {
    // Opened from the grid: going back removes the photo from history too.
    state.viewerPushed = false;
    history.back();
  } else {
    history.replaceState(history.state, '', hashFor(state.path));
    applyPhoto(null);
  }
}

// ---- Loading --------------------------------------------------------------

async function loadFolder(path, key) {
  const token = ++state.loading;
  if (state.scanAbort) state.scanAbort.abort();
  state.scanAbort = new AbortController();
  const signal = state.scanAbort.signal;
  const isNewPath = path !== state.path;
  state.path = path;
  state.error = null;
  if (isNewPath) ui.search.value = '';
  renderCrumbs();
  document.title = titleFor(path);
  showLoading();

  try {
    const r = await listFolder(path);
    if (token !== state.loading) return false;
    let items = r.items;
    if (prefs.recursive) {
      // Show this folder right away, then fill in the subfolders as they are read.
      state.data = { folders: r.folders, items, hasManifest: r.hasManifest };
      if (r.folders.length) {
        render(isNewPath ? 0 : null);
        setStatus('Scanning subfolders…');
      }
      items = await crawl(path, {
        signal,
        onProgress: (folders, found) => {
          if (token === state.loading) setStatus(`Scanning subfolders… ${plural(folders, 'folder')} read, ${plural(found, 'item')} found`);
        },
      });
      if (token !== state.loading || signal.aborted) return false;
    }
    state.data = { folders: r.folders, items, hasManifest: r.hasManifest };
    state.loadedKey = key;
    const target = isNewPath ? scrollMemory.get(path) || 0 : state.restoreScroll;
    state.restoreScroll = null;
    render(target ?? null);
    return true;
  } catch (e) {
    if (token !== state.loading) return false;
    state.data = null;
    state.loadedKey = null;
    state.error = e;
    renderError(e);
    return false;
  }
}

function refresh() {
  const before = state.data ? new Set(state.data.items.map((i) => i.path)) : null;
  clearCache();
  clearPreviews();
  state.loadedKey = null;
  state.restoreScroll = scrollY;
  route().then((ok) => {
    if (!ok) return; // the error page already says what went wrong
    if (!before) return toast('Folder loaded');
    const after = state.data.items;
    const added = after.filter((i) => !before.has(i.path)).length;
    const removed = before.size - (after.length - added);
    const bits = [];
    if (added) bits.push(`${added} new`);
    if (removed) bits.push(`${removed} removed`);
    toast(bits.length ? `Folder refreshed: ${bits.join(', ')}` : 'Folder refreshed: nothing new');
  });
}

// ---- Rendering ------------------------------------------------------------

function titleFor(path) {
  return path ? `${baseName(path)} – ${config.title}` : config.title;
}

function setStatus(text) {
  ui.status.textContent = text;
}

function renderCrumbs() {
  const parts = state.path ? state.path.split('/') : [];
  const nodes = [el('a', { href: '#/', text: config.title, 'aria-current': parts.length ? null : 'page' })];
  parts.forEach((p, i) => {
    const sub = parts.slice(0, i + 1).join('/');
    nodes.push(el('span', { class: 'sep', 'aria-hidden': 'true', text: '/' }));
    nodes.push(el('a', { href: hashFor(sub), text: p, 'aria-current': i === parts.length - 1 ? 'page' : null }));
  });
  if (parts.length) {
    nodes.unshift(
      el('a', {
        class: 'up',
        href: hashFor(parts.slice(0, -1).join('/')),
        'aria-label': 'Up one folder',
        title: 'Up one folder',
        html: icon('prev'),
      })
    );
  }
  ui.crumbs.replaceChildren(...nodes);
}

function showLoading() {
  ui.empty.hidden = true;
  ui.tip.hidden = true;
  ui.albumsSection.hidden = true;
  ui.photosSection.hidden = false;
  ui.photosTitle.hidden = true;
  setStatus('Loading…');
  const sk = [];
  for (let i = 0; i < 18; i++) sk.push(el('div', { class: 'tile skeleton', 'aria-hidden': 'true' }));
  ui.grid.replaceChildren(...sk);
}

function sortItems(items) {
  const byName = (a, b) => collator.compare(prefs.recursive ? a.path : a.name, prefs.recursive ? b.path : b.name);
  const dated = (a, b, dir) => {
    if (a.date == null && b.date == null) return byName(a, b);
    if (a.date == null) return 1;
    if (b.date == null) return -1;
    return dir * (a.date - b.date) || byName(a, b);
  };
  const cmp = {
    name: byName,
    'name-desc': (a, b) => byName(b, a),
    newest: (a, b) => dated(a, b, -1),
    oldest: (a, b) => dated(a, b, 1),
    largest: (a, b) => (b.size ?? -1) - (a.size ?? -1) || byName(a, b),
  }[prefs.sort] || byName;
  return items.slice().sort(cmp);
}

function sortFolders(folders) {
  const byName = (a, b) => collator.compare(a.name, b.name);
  if (prefs.sort === 'name-desc') return folders.slice().sort((a, b) => byName(b, a));
  if (prefs.sort === 'newest' || prefs.sort === 'oldest') {
    const dir = prefs.sort === 'newest' ? -1 : 1;
    return folders.slice().sort((a, b) => (a.mtime != null && b.mtime != null ? dir * (a.mtime - b.mtime) : 0) || byName(a, b));
  }
  return folders.slice().sort(byName);
}

// scrollTarget: where to scroll after drawing (null = leave the scroll alone).
function render(scrollTarget = null) {
  if (!state.data) return;
  const q = ui.search.value.trim().toLowerCase();
  const match = (s) => !q || s.toLowerCase().includes(q);
  const folders = sortFolders(state.data.folders.filter((f) => match(f.name)));
  const items = sortItems(state.data.items.filter((i) => match(prefs.recursive ? i.path : i.name)));
  state.view = items;
  if (viewer.isOpen) {
    const cur = viewer.items[viewer.index];
    const idx = cur ? items.findIndex((i) => i.path === cur.path) : -1;
    if (idx >= 0) viewer.setItems(items, idx);
  }

  renderAlbums(folders);
  renderGrid();
  renderSummary(folders, items, q);
  renderEmpty(folders, items, q);
  updateTip();
  updateOptionNote();

  // Put the scroll back where it was for this folder, or start at the top.
  if (scrollTarget != null) {
    while (state.rendered < state.view.length && document.documentElement.scrollHeight < scrollTarget + innerHeight) renderMore();
    window.scrollTo(0, scrollTarget);
  }
}

function renderSummary(folders, items, q) {
  const photos = items.filter((i) => i.type === 'image').length;
  const videos = items.length - photos;
  const bits = [];
  if (folders.length) bits.push(plural(folders.length, 'album'));
  if (photos) bits.push(plural(photos, 'photo'));
  if (videos) bits.push(plural(videos, 'video'));
  let text = bits.join(' · ');
  if (q) {
    const total = state.data.items.length + state.data.folders.length;
    text = `${text || 'Nothing'} matching “${ui.search.value.trim()}” (of ${plural(total, 'item')})`;
  } else if (prefs.recursive && items.length && state.data.folders.length) text += ' · including subfolders';
  setStatus(text);
  ui.photosTitle.textContent = videos && !photos ? 'Videos' : videos ? 'Photos & videos' : 'Photos';
}

function renderEmpty(folders, items, q) {
  ui.albumsSection.hidden = !folders.length;
  ui.photosSection.hidden = !items.length;
  ui.photosTitle.hidden = !folders.length;
  if (folders.length || items.length) {
    ui.empty.hidden = true;
    return;
  }
  ui.empty.hidden = false;
  if (q) {
    ui.empty.replaceChildren(
      el('div', { class: 'empty-ico', html: icon('photo') }),
      el('h2', { text: `Nothing matches “${ui.search.value.trim()}”` }),
      el('p', { text: prefs.recursive ? 'Search looks at file and folder names.' : 'Search looks at names in this folder. Turn on “Include photos in subfolders” in View options to search everything below it.' }),
      el('button', {
        class: 'btn',
        type: 'button',
        text: 'Clear search',
        onclick: () => {
          ui.search.value = '';
          render();
          ui.search.focus();
        },
      })
    );
  } else {
    ui.empty.replaceChildren(
      el('div', { class: 'empty-ico', html: icon('folder') }),
      el('h2', { text: state.path ? 'This folder is empty' : 'No photos yet' }),
      el('p', { text: state.path ? 'There are no photos, videos or albums in here.' : 'Copy photos into the photo folder on the server, then press Refresh.' }),
      state.path ? el('a', { class: 'btn', href: '#/', text: 'Back to all albums' }) : null
    );
  }
}

function renderError(e) {
  ui.albumsSection.hidden = true;
  ui.photosSection.hidden = true;
  ui.tip.hidden = true;
  ui.empty.hidden = false;
  setStatus('');
  const photosUrl = new URL(config.photosUrl, location.href).pathname;
  const msgs = {
    forbidden: [
      'Directory Browsing is turned off',
      `The server would not list the files in ${photosUrl}. Whoever runs the server: in IIS Manager pick the photos folder, open Directory Browsing and click Enable, or keep the web.config that ships with this gallery next to index.html.`,
    ],
    notfound: state.path
      ? ['This folder is not here', 'It may have been renamed or moved.']
      : [
          'Photo folder not found',
          `Nothing is at ${photosUrl}. Whoever runs the server: put your photos in the photos folder next to index.html, or add an IIS virtual directory named "photos" that points at your photo folder (tools\\Install-Gallery.ps1 does this).`,
        ],
    'default-doc': [
      'The photo folder shows a web page instead of its files',
      'A default document (like index.html) is being served for the photo folder. Keep the web.config that ships with the gallery: it turns default documents off for photos/.',
    ],
    network: ['Can’t reach the server', 'Check your connection, then try again.'],
  };
  const [title, body] = msgs[e.code] || ['Something went wrong', e.message || String(e)];
  ui.empty.replaceChildren(
    el('div', { class: 'empty-ico', html: icon('folder') }),
    el('h2', { text: title }),
    el('p', { text: body }),
    el(
      'div',
      { class: 'row' },
      el('button', { class: 'btn', type: 'button', text: 'Try again', onclick: refresh }),
      state.path ? el('a', { class: 'btn ghost', href: '#/', text: 'Go to the top folder' }) : null
    )
  );
}

// ---- Albums ---------------------------------------------------------------

const albumObserver = new IntersectionObserver(
  (entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      albumObserver.unobserve(en.target);
      fillAlbum(en.target);
    }
  },
  { rootMargin: '400px' }
);

function renderAlbums(folders) {
  albumObserver.disconnect();
  const cards = folders.map((f) =>
    el(
      'a',
      { class: 'album', href: hashFor(f.path), 'data-path': f.path },
      el('div', { class: 'cover', html: icon('folder', 'cover-ico') }),
      el('div', { class: 'album-meta' }, el('strong', { text: f.name }), el('span', { class: 'album-count', text: ' ' }))
    )
  );
  ui.albums.replaceChildren(...cards);
  for (const c of cards) albumObserver.observe(c);
}

function fillAlbum(card) {
  const path = card.dataset.path;
  folderPreview(path)
    .then((p) => {
      const bits = [];
      if (p.folders) bits.push(plural(p.folders, 'album'));
      if (p.photos) bits.push(plural(p.photos, 'photo'));
      if (p.videos) bits.push(plural(p.videos, 'video'));
      card.querySelector('.album-count').textContent = bits.join(' · ') || 'Empty';
      const c = p.cover;
      if (!c) return;
      const cover = card.querySelector('.cover');
      if (c.type === 'video' && !c.thumb) {
        const v = el('video', { muted: true, playsinline: true, preload: 'metadata', 'aria-hidden': 'true' });
        v.muted = true;
        v.src = c.url + '#t=0.5';
        v.addEventListener('loadeddata', () => cover.classList.add('loaded'));
        cover.append(v);
        return;
      }
      const img = el('img', { alt: '', loading: 'lazy', decoding: 'async' });
      img.addEventListener('load', () => cover.classList.add('loaded'));
      img.addEventListener('error', () => img.remove());
      img.src = c.thumb || c.url;
      cover.append(img);
    })
    .catch(() => {
      card.querySelector('.album-count').textContent = 'Can’t open';
      card.classList.add('broken');
    });
}

// ---- Photo grid -----------------------------------------------------------

const BATCH = 240;
const dateSorted = () => prefs.group && (prefs.sort === 'newest' || prefs.sort === 'oldest');

const videoObserver = new IntersectionObserver(
  (entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      videoObserver.unobserve(en.target);
      en.target.src = en.target.dataset.src;
    }
  },
  { rootMargin: '300px' }
);

const moreObserver = new IntersectionObserver(
  (entries) => {
    if (entries.some((e) => e.isIntersecting)) renderMore();
  },
  { rootMargin: '1200px' }
);
moreObserver.observe(ui.sentinel);

function renderGrid() {
  videoObserver.disconnect();
  ui.grid.replaceChildren();
  ui.grid.dataset.size = prefs.size;
  ui.grid.classList.toggle('fit', !prefs.crop);
  state.rendered = 0;
  state.lastGroup = null;
  renderMore();
}

function renderMore() {
  const end = Math.min(state.view.length, state.rendered + BATCH);
  if (state.rendered >= end) return;
  const frag = document.createDocumentFragment();
  const grouped = dateSorted();
  for (let i = state.rendered; i < end; i++) {
    const item = state.view[i];
    if (grouped) {
      const g = item.date == null ? 'none' : fmtMonth(item.date);
      if (g !== state.lastGroup) {
        state.lastGroup = g;
        frag.append(el('h3', { class: 'group', text: g === 'none' ? 'No date' : g }));
      }
    }
    frag.append(tile(item, i));
  }
  state.rendered = end;
  ui.grid.append(frag);
  // Keep going if the sentinel is still on screen (very tall screens, small tiles).
  requestAnimationFrame(() => {
    const r = ui.sentinel.getBoundingClientRect();
    if (state.rendered < state.view.length && r.top < innerHeight + 1200) renderMore();
  });
}

function tile(item, i) {
  const label = `${item.type === 'video' ? 'Video' : 'Photo'}: ${item.name}${item.date ? ', ' + fmtDate(item.date) : ''}`;
  const a = el('a', { class: `tile ${item.type}`, href: hashFor(state.path, item.path), 'data-i': i, 'aria-label': label, title: item.name });
  if (item.type === 'video' && !item.thumb) {
    const v = el('video', { muted: true, playsinline: true, preload: 'metadata', 'aria-hidden': 'true', tabindex: '-1' });
    v.muted = true;
    v.dataset.src = item.url + '#t=0.5';
    v.addEventListener('loadeddata', () => a.classList.add('loaded'));
    v.addEventListener('error', () => broken(a, item));
    a.append(v);
    videoObserver.observe(v);
  } else {
    const img = el('img', { alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' });
    if (item.w && item.h) {
      img.width = item.w;
      img.height = item.h;
    }
    img.addEventListener('load', () => a.classList.add('loaded'));
    img.addEventListener('error', () => {
      // A bad thumbnail falls back to the photo itself before giving up.
      if (item.thumb && img.src === item.thumb) img.src = item.url;
      else broken(a, item);
    });
    img.src = item.thumb || item.url;
    a.append(img);
  }
  if (item.type === 'video') a.append(el('span', { class: 'badge', html: icon('play') }));
  return a;
}

function broken(a, item) {
  a.classList.add('broken', 'loaded');
  a.replaceChildren(el('span', { class: 'broken-label' }, el('span', { html: icon(item.type === 'video' ? 'video' : 'photo') }), el('span', { text: item.name })));
}

function tileFor(i) {
  return ui.grid.querySelector(`.tile[data-i="${i}"]`);
}

function revealTile(i) {
  if (i == null || i < 0) return;
  while (state.rendered <= i && state.rendered < state.view.length) renderMore();
  const t = tileFor(i);
  if (!t) return;
  const r = t.getBoundingClientRect();
  if (r.top < 70 || r.bottom > innerHeight) t.scrollIntoView({ block: 'center' });
  t.focus({ preventScroll: true });
}

ui.grid.addEventListener('click', (e) => {
  const a = e.target.closest('a.tile');
  if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
  state.openFromClick = true;
});

// ---- Tip about thumbnails -------------------------------------------------

function updateTip() {
  const d = state.data;
  ui.tip.hidden = !(d && config.thumbsUrl && !d.hasManifest && !prefs.tipDismissed && d.items.filter((i) => i.type === 'image').length >= 40);
}
$('tip-close').addEventListener('click', () => {
  prefs.tipDismissed = true;
  savePrefs();
  ui.tip.hidden = true;
});

// ---- Options sheet --------------------------------------------------------

function applyTheme() {
  const root = document.documentElement;
  if (prefs.theme === 'light' || prefs.theme === 'dark') root.setAttribute('data-theme', prefs.theme);
  else root.removeAttribute('data-theme');
  const dark = prefs.theme === 'dark' || (prefs.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelector('meta[name="theme-color"]').setAttribute('content', dark ? '#111214' : '#f6f6f4');
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

function syncOptions() {
  for (const seg of ui.options.querySelectorAll('.seg')) {
    const key = seg.dataset.pref;
    for (const b of seg.querySelectorAll('button')) b.setAttribute('aria-pressed', String(prefs[key] === b.dataset.value));
  }
  for (const box of ui.options.querySelectorAll('input[type=checkbox]')) box.checked = !!prefs[box.dataset.pref];
}

function updateOptionNote() {
  loadManifest().then((m) => {
    ui.optNote.textContent = m
      ? `Thumbnails built ${m.generated ? fmtDate(m.generated) : ''}. New photos show up right away; run Build-Thumbnails again to give them thumbnails.`
      : 'No thumbnails built yet, so the grid loads full-size photos. Run tools\\Build-Thumbnails.ps1 on the server to speed it up.';
  });
}

function setPref(key, value) {
  if (prefs[key] === value) return;
  prefs[key] = value;
  savePrefs();
  syncOptions();
  if (key === 'theme') applyTheme();
  else if (key === 'size' || key === 'crop') {
    ui.grid.dataset.size = prefs.size;
    ui.grid.classList.toggle('fit', !prefs.crop);
  } else if (key === 'recursive') route();
  else if (key === 'sort' || key === 'group') render();
}

ui.options.addEventListener('click', (e) => {
  const b = e.target.closest('.seg button');
  if (b) setPref(b.parentElement.dataset.pref, b.dataset.value);
});
ui.options.addEventListener('change', (e) => {
  if (e.target.matches('input[type=checkbox]')) setPref(e.target.dataset.pref, e.target.checked);
});

function openOptions() {
  syncOptions();
  ui.options.hidden = false;
  ui.optionsBackdrop.hidden = false;
  ui.optionsBtn.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => {
    ui.options.classList.add('open');
    ui.optionsBackdrop.classList.add('open');
  });
  ui.options.querySelector('button[aria-pressed="true"]')?.focus();
}

function closeOptions() {
  if (ui.options.hidden) return;
  ui.options.classList.remove('open');
  ui.optionsBackdrop.classList.remove('open');
  ui.optionsBtn.setAttribute('aria-expanded', 'false');
  setTimeout(() => {
    ui.options.hidden = true;
    ui.optionsBackdrop.hidden = true;
  }, 200);
  ui.optionsBtn.focus();
}

ui.optionsBtn.addEventListener('click', () => (ui.options.hidden ? openOptions() : closeOptions()));
$('options-close').addEventListener('click', closeOptions);
ui.optionsBackdrop.addEventListener('click', closeOptions);

// ---- Top bar --------------------------------------------------------------

let searchTimer = 0;
ui.search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    render();
    window.scrollTo(0, 0);
  }, 120);
});
ui.search.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (ui.search.value) {
      ui.search.value = '';
      render();
    } else ui.search.blur();
    e.stopPropagation();
  } else if (e.key === 'Enter') {
    // Enter opens the only match / first match.
    const first = ui.albums.querySelector('.album') || ui.grid.querySelector('.tile');
    if (first) first.click();
  }
});

$('btn-refresh').addEventListener('click', refresh);
$('btn-play').addEventListener('click', () => {
  if (!state.view.length) {
    toast('No photos here to show.');
    return;
  }
  const start = prefs.shuffle ? Math.floor(Math.random() * state.view.length) : 0;
  state.playOnOpen = true;
  state.openFromClick = true;
  location.hash = hashFor(state.path, state.view[start].path);
});

document.addEventListener('keydown', (e) => {
  if (viewer.isOpen) return;
  if (e.key === 'Escape' && !ui.options.hidden) {
    closeOptions();
    return;
  }
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') {
    e.preventDefault();
    ui.search.focus();
    ui.search.select();
  } else if (e.key === 'Backspace' && state.path) {
    e.preventDefault();
    location.hash = hashFor(state.path.split('/').slice(0, -1).join('/'));
  }
});

// ---- Start ----------------------------------------------------------------

if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
ui.brandTitle.textContent = config.title;
document.querySelector('.brand img').alt = '';
applyTheme();
syncOptions();
window.addEventListener('hashchange', route);
route();
