// Full-screen photo and video viewer: swipe, pinch / wheel / double-tap zoom,
// swipe down to close, keyboard, slideshow, info panel, share and download.

import { readExif, exifDate } from './exif.js';
import { config, extOf } from './source.js';
import { el, icon, fmtBytes, fmtDate, toast, prefersReducedMotion, finePointer } from './util.js';

// Buttons show their label as a tooltip too, so keep both in step.
function setLabel(b, text) {
  b.setAttribute('aria-label', text);
  b.title = text;
}

const GAP = 24; // px between slides while swiping
const MAX_ZOOM = 8;
const SWIPE_ANIM_MS = 260;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class Viewer {
  constructor(root, { onChange, onClose, getShuffle }) {
    this.root = root;
    this.onChange = onChange;
    this.onClose = onClose;
    this.getShuffle = getShuffle || (() => false);
    this.items = [];
    this.index = 0;
    this.isOpen = false;
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.pointers = new Map();
    this.gesture = null;
    this.playing = false;
    this.lastTap = null;
    this.build();
  }

  // ---- DOM ----------------------------------------------------------------

  build() {
    const r = this.root;
    r.innerHTML = '';
    this.backdrop = el('div', { class: 'v-backdrop' });
    this.track = el('div', { class: 'v-track' });
    this.stage = el('div', { class: 'v-stage' }, this.track);
    this.slides = [0, 1, 2].map(() => {
      const s = el('div', { class: 'v-slide' });
      this.track.append(s);
      return { el: s, idx: -1, media: null };
    });

    const btn = (name, label, cls = '') =>
      el('button', { type: 'button', class: `icon-btn ${cls}`, 'aria-label': label, title: label, html: icon(name) });

    this.btnClose = btn('close', 'Close (Esc)');
    this.nameEl = el('span', { class: 'v-name' });
    this.subEl = el('span', { class: 'v-sub' });
    this.countEl = el('span', { class: 'v-count', 'aria-live': 'polite' });
    this.btnPlay = btn('play', 'Slideshow (Space)');
    this.btnZoom = btn('zoomIn', 'Zoom (double-tap)', 'v-only-fine');
    this.btnInfo = btn('info', 'Info (I)');
    this.btnShare = btn('share', 'Share');
    this.btnDownload = el('a', { class: 'icon-btn', 'aria-label': 'Download (D)', title: 'Download (D)', html: icon('download') });
    this.btnFull = btn('fullscreen', 'Full screen (F)');
    if (!navigator.share) this.btnShare.hidden = true;
    if (!document.fullscreenEnabled) this.btnFull.hidden = true;

    this.top = el(
      'div',
      { class: 'v-bar v-top' },
      this.btnClose,
      el('div', { class: 'v-title' }, this.nameEl, this.subEl),
      this.countEl,
      el('div', { class: 'v-tools' }, this.btnPlay, this.btnZoom, this.btnInfo, this.btnShare, this.btnDownload, this.btnFull)
    );
    this.prevBtn = el('button', { type: 'button', class: 'v-nav v-prev', 'aria-label': 'Previous (Left arrow)', title: 'Previous (Left arrow)', html: icon('prev') });
    this.nextBtn = el('button', { type: 'button', class: 'v-nav v-next', 'aria-label': 'Next (Right arrow)', title: 'Next (Right arrow)', html: icon('next') });
    this.info = el('aside', { class: 'v-info', 'aria-label': 'Photo details', hidden: true });
    this.progress = el('div', { class: 'v-progress' }, el('i'));

    r.append(this.backdrop, this.stage, this.top, this.prevBtn, this.nextBtn, this.info, this.progress);

    this.btnClose.addEventListener('click', () => this.requestClose());
    this.prevBtn.addEventListener('click', () => this.go(-1));
    this.nextBtn.addEventListener('click', () => this.go(1));
    this.btnPlay.addEventListener('click', () => (this.playing ? this.pause() : this.play()));
    this.btnInfo.addEventListener('click', () => this.toggleInfo());
    this.btnZoom.addEventListener('click', () => this.toggleZoom());
    this.btnShare.addEventListener('click', () => this.share());
    this.btnFull.addEventListener('click', () => this.toggleFullscreen());
    document.addEventListener('fullscreenchange', () => {
      const on = document.fullscreenElement === this.root;
      this.btnFull.innerHTML = icon(on ? 'exitFullscreen' : 'fullscreen');
      setLabel(this.btnFull, on ? 'Exit full screen (F)' : 'Full screen (F)');
    });

    const s = this.stage;
    s.addEventListener('pointerdown', (e) => this.onDown(e));
    s.addEventListener('pointermove', (e) => this.onMove(e));
    s.addEventListener('pointerup', (e) => this.onUp(e, false));
    s.addEventListener('pointercancel', (e) => this.onUp(e, true));
    s.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    s.addEventListener('dblclick', (e) => {
      if (e.target.tagName === 'VIDEO') return;
      this.toggleZoom(e.clientX, e.clientY);
    });
    s.addEventListener('click', (e) => {
      // Desktop: clicking the dark area around the photo closes the viewer.
      if (this.suppressClick || !finePointer() || this.scale > 1) return;
      const m = this.cur.media;
      if (!m || m.tagName === 'VIDEO') return;
      const r2 = this.contentRect(m);
      if (r2 && (e.clientX < r2.left || e.clientX > r2.right || e.clientY < r2.top || e.clientY > r2.bottom)) {
        this.requestClose();
      }
    });
    r.addEventListener('mousemove', () => this.poke());
    this.keyHandler = (e) => this.onKey(e);
    window.addEventListener('resize', () => this.isOpen && this.layout());
  }

  get cur() {
    return this.slides[1];
  }

  // ---- Open / close -------------------------------------------------------

  open(items, index, returnFocus) {
    this.items = items;
    this.returnFocus = returnFocus || document.activeElement;
    this.root.hidden = false;
    document.documentElement.classList.add('viewer-open');
    this.root.classList.toggle('reduced', prefersReducedMotion());
    if (!this.isOpen) {
      this.isOpen = true;
      document.addEventListener('keydown', this.keyHandler);
      this.root.classList.remove('closing');
      this.root.classList.add('opening');
      setTimeout(() => this.root.classList.remove('opening'), 250);
    }
    this.jump(index, false);
    this.btnClose.focus({ preventScroll: true });
    this.poke();
  }

  // Swap the list while open (e.g. the folder was refreshed).
  setItems(items, index) {
    this.items = items;
    this.jump(clamp(index, 0, items.length - 1), false);
  }

  requestClose() {
    this.onClose();
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.pause();
    document.removeEventListener('keydown', this.keyHandler);
    if (document.fullscreenElement === this.root) document.exitFullscreen().catch(() => {});
    for (const s of this.slides) this.unload(s);
    this.root.hidden = true;
    this.root.classList.remove('ui-hidden', 'dragging');
    this.backdrop.style.opacity = '';
    document.documentElement.classList.remove('viewer-open');
    const f = this.returnFocus;
    if (f && f.isConnected) f.focus({ preventScroll: false });
  }

  // ---- Slides -------------------------------------------------------------

  unload(slide) {
    const v = slide.el.querySelector('video');
    if (v) {
      v.pause();
      v.removeAttribute('src');
      v.load();
    }
    slide.el.innerHTML = '';
    slide.media = null;
    slide.idx = -1;
  }

  load(slide, idx) {
    if (slide.idx === idx && slide.media) return;
    this.unload(slide);
    slide.idx = idx;
    const item = this.items[idx];
    if (!item) return;
    const frame = el('div', { class: 'v-frame' });
    slide.el.append(frame);
    if (item.type === 'video') {
      const v = el('video', {
        class: 'v-media',
        controls: true,
        playsinline: true,
        preload: 'metadata',
        poster: item.thumb || null,
      });
      v.src = item.url;
      v.addEventListener('ended', () => this.playing && this.advance());
      v.addEventListener('error', () => this.showError(slide, item));
      frame.append(v);
      slide.media = v;
      return;
    }
    if (item.thumb) frame.append(el('img', { class: 'v-ph', src: item.thumb, alt: '', draggable: 'false' }));
    const spin = el('div', { class: 'v-spin', 'aria-hidden': 'true' });
    frame.append(spin);
    const img = el('img', { class: 'v-media', alt: item.name, draggable: 'false', decoding: 'async' });
    img.addEventListener('load', () => {
      spin.remove();
      img.classList.add('ready');
      const ph = frame.querySelector('.v-ph');
      if (ph) setTimeout(() => ph.remove(), 300);
      this.sizeImage(img);
      if (slide === this.cur && this.infoOpen) this.renderInfo();
    });
    img.addEventListener('error', () => this.showError(slide, item));
    img.src = item.url;
    frame.append(img);
    slide.media = img;
  }

  showError(slide, item) {
    if (!slide.el.isConnected || this.items[slide.idx] !== item) return;
    const ext = extOf(item.name).toUpperCase();
    slide.el.innerHTML = '';
    slide.media = null;
    slide.el.append(
      el(
        'div',
        { class: 'v-error' },
        el('div', { class: 'v-error-ico', html: icon(item.type === 'video' ? 'video' : 'photo') }),
        el('p', { text: `This browser can't show ${ext || 'this'} files.` }),
        el('a', { class: 'btn', href: item.url, download: item.name, text: `Download ${item.name}` })
      )
    );
  }

  // Small photos are shown at their real size instead of being blown up.
  sizeImage(img) {
    const sw = this.stage.clientWidth;
    const sh = this.stage.clientHeight;
    const small = img.naturalWidth && img.naturalWidth <= sw && img.naturalHeight <= sh;
    img.classList.toggle('natural', !!small);
  }

  // The visible picture inside an object-fit: contain box.
  contentRect(media) {
    const b = media.getBoundingClientRect();
    const nw = media.naturalWidth || media.videoWidth;
    const nh = media.naturalHeight || media.videoHeight;
    if (!nw || !nh || !b.width) return null;
    // Bounding box already includes the zoom transform.
    const fit = Math.min(b.width / nw, b.height / nh);
    const w = nw * fit;
    const h = nh * fit;
    const left = b.left + (b.width - w) / 2;
    const top = b.top + (b.height - h) / 2;
    return { left, top, right: left + w, bottom: top + h, width: w, height: h };
  }

  baseContentSize() {
    const m = this.cur.media;
    if (!m || m.tagName !== 'IMG' || !m.naturalWidth) return null;
    const bw = m.offsetWidth;
    const bh = m.offsetHeight;
    const fit = Math.min(bw / m.naturalWidth, bh / m.naturalHeight);
    return { w: m.naturalWidth * fit, h: m.naturalHeight * fit, fit };
  }

  positionSlides() {
    this.slides.forEach((s, k) => {
      s.el.style.transform = `translateX(calc(${(k - 1) * 100}% + ${(k - 1) * GAP}px))`;
      s.el.setAttribute('aria-hidden', k === 1 ? 'false' : 'true');
    });
  }

  setTrack(x, animate) {
    this.track.classList.toggle('anim', !!animate);
    this.track.style.transform = x ? `translateX(${x}px)` : '';
  }

  jump(index, fade = true) {
    this.finishSlide();
    this.resetZoom(false);
    this.index = clamp(index, 0, this.items.length - 1);
    this.load(this.slides[1], this.index);
    this.load(this.slides[0], this.index - 1);
    this.load(this.slides[2], this.index + 1);
    this.positionSlides();
    this.setTrack(0, false);
    if (fade && !prefersReducedMotion()) {
      this.cur.el.classList.remove('fade-in');
      void this.cur.el.offsetWidth;
      this.cur.el.classList.add('fade-in');
    }
    this.afterChange();
  }

  go(delta) {
    if (!this.items.length) return;
    const target = this.index + delta;
    if (target < 0 || target >= this.items.length) {
      if (this.playing && target >= this.items.length) return this.jump(0);
      this.bounce(delta);
      return;
    }
    this.finishSlide();
    this.resetZoom(false);
    const w = this.stage.clientWidth + GAP;
    if (prefersReducedMotion()) {
      this.commitSlide(delta);
      return;
    }
    this.setTrack(-delta * w, true);
    this.pendingSlide = delta;
    this.slideTimer = setTimeout(() => this.finishSlide(), SWIPE_ANIM_MS + 20);
  }

  finishSlide() {
    if (this.pendingSlide == null) return;
    clearTimeout(this.slideTimer);
    const d = this.pendingSlide;
    this.pendingSlide = null;
    this.commitSlide(d);
  }

  commitSlide(delta) {
    const [p, c, n] = this.slides;
    if (delta > 0) {
      this.slides = [c, n, p];
      this.index++;
      this.pauseMedia(c);
      this.load(p, this.index + 1);
    } else {
      this.slides = [n, p, c];
      this.index--;
      this.pauseMedia(c);
      this.load(n, this.index - 1);
    }
    this.positionSlides();
    this.setTrack(0, false);
    this.afterChange();
  }

  bounce(delta) {
    if (prefersReducedMotion()) return;
    this.setTrack(-delta * 40, true);
    setTimeout(() => this.setTrack(0, true), 140);
  }

  pauseMedia(slide) {
    const v = slide.el.querySelector('video');
    if (v && !v.paused) v.pause();
  }

  afterChange() {
    const item = this.items[this.index];
    if (!item) return;
    this.nameEl.textContent = item.name;
    this.subEl.textContent = item.folder ? item.folder.replace(/\//g, ' / ') : '';
    this.subEl.hidden = !this.showFolder;
    this.countEl.textContent = `${this.index + 1} / ${this.items.length}`;
    this.prevBtn.disabled = this.index === 0;
    this.nextBtn.disabled = this.index === this.items.length - 1;
    this.btnDownload.href = item.url;
    this.btnDownload.setAttribute('download', item.name);
    this.btnZoom.hidden = item.type !== 'image';
    for (const s of this.slides) if (s !== this.cur) this.pauseMedia(s);
    const v = this.cur.el.querySelector('video');
    if (v) {
      v.muted = false;
      const p = v.play();
      if (p && p.catch) p.catch(() => {
        // Autoplay with sound was blocked; try muted so it at least moves.
        v.muted = true;
        v.play().catch(() => {});
      });
    }
    if (this.infoOpen) this.renderInfo();
    if (this.playing) this.scheduleNext();
    this.onChange(this.index, item);
  }

  layout() {
    this.resetZoom(false);
    for (const s of this.slides) {
      const m = s.media;
      if (m && m.tagName === 'IMG' && m.naturalWidth) this.sizeImage(m);
    }
    this.positionSlides();
  }

  // ---- Zoom ---------------------------------------------------------------

  applyZoom(animate) {
    const m = this.cur.media;
    if (!m || m.tagName !== 'IMG') return;
    m.classList.toggle('anim', !!animate);
    m.style.transform = this.scale === 1 && !this.tx && !this.ty ? '' : `translate(${this.tx}px, ${this.ty}px) scale(${this.scale})`;
    this.root.classList.toggle('zoomed', this.scale > 1.01);
  }

  bounds(scale = this.scale) {
    const c = this.baseContentSize();
    if (!c) return { x: 0, y: 0 };
    return {
      x: Math.max(0, (c.w * scale - this.stage.clientWidth) / 2),
      y: Math.max(0, (c.h * scale - this.stage.clientHeight) / 2),
    };
  }

  maxZoom() {
    const c = this.baseContentSize();
    if (!c) return 4;
    // Allow at least 4x, and enough to see real pixels at 2x.
    return clamp(2 / c.fit, 4, MAX_ZOOM);
  }

  clampPan(animate) {
    if (this.scale < 1) this.scale = 1;
    const b = this.bounds();
    this.tx = clamp(this.tx, -b.x, b.x);
    this.ty = clamp(this.ty, -b.y, b.y);
    if (this.scale <= 1.01) {
      this.scale = 1;
      this.tx = this.ty = 0;
    }
    this.applyZoom(animate);
  }

  resetZoom(animate) {
    this.scale = 1;
    this.tx = this.ty = 0;
    this.applyZoom(animate);
    for (const s of this.slides) {
      if (s !== this.cur && s.media && s.media.tagName === 'IMG') s.media.style.transform = '';
    }
  }

  // Zoom so the point under (px, py) stays put.
  zoomAt(newScale, px, py, animate) {
    const m = this.cur.media;
    if (!m || m.tagName !== 'IMG' || !m.naturalWidth) return;
    const r = this.stage.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const s = clamp(newScale, 0.5, this.maxZoom());
    const k = s / this.scale;
    this.tx = px - cx - (px - cx - this.tx) * k;
    this.ty = py - cy - (py - cy - this.ty) * k;
    this.scale = s;
    this.clampPan(animate);
  }

  toggleZoom(x, y) {
    const r = this.stage.getBoundingClientRect();
    if (x == null) {
      x = r.left + r.width / 2;
      y = r.top + r.height / 2;
    }
    if (this.scale > 1.01) {
      this.scale = 1;
      this.tx = this.ty = 0;
      this.applyZoom(true);
    } else {
      this.zoomAt(2.5, x, y, true);
    }
  }

  // ---- Pointer gestures ---------------------------------------------------

  onDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.tagName === 'VIDEO' && e.pointerType === 'mouse') return;
    if (e.target.closest('.v-error')) return;
    this.finishSlide();
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      this.stage.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (this.pointers.size === 1) {
      this.suppressClick = false;
      this.gesture = {
        mode: null,
        type: e.pointerType,
        onVideo: e.target.tagName === 'VIDEO',
        x0: e.clientX,
        y0: e.clientY,
        t0: performance.now(),
        tx0: this.tx,
        ty0: this.ty,
        lastX: e.clientX,
        lastY: e.clientY,
        lastT: performance.now(),
        vx: 0,
        vy: 0,
      };
    } else if (this.pointers.size === 2) {
      const m = this.cur.media;
      if (!m || m.tagName !== 'IMG') return;
      if (this.gesture && this.gesture.mode === 'swipe') this.setTrack(0, true);
      if (this.gesture && this.gesture.mode === 'dismiss') this.resetDismiss();
      const [a, b] = [...this.pointers.values()];
      this.gesture = {
        mode: 'pinch',
        d0: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        s0: this.scale,
        mx0: (a.x + b.x) / 2,
        my0: (a.y + b.y) / 2,
        tx0: this.tx,
        ty0: this.ty,
      };
    }
  }

  onMove(e) {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = this.gesture;
    if (!g) return;
    if (g.mode === 'pinch') {
      if (this.pointers.size < 2) return;
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const r = this.stage.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const s = clamp((g.s0 * d) / g.d0, 0.6, this.maxZoom() * 1.3);
      // Keep the content point that started under the fingers under them.
      const qx = (g.mx0 - cx - g.tx0) / g.s0;
      const qy = (g.my0 - cy - g.ty0) / g.s0;
      this.scale = s;
      this.tx = mx - cx - qx * s;
      this.ty = my - cy - qy * s;
      this.applyZoom(false);
      return;
    }
    const now = performance.now();
    const dt = Math.max(1, now - g.lastT);
    g.vx = (e.clientX - g.lastX) / dt;
    g.vy = (e.clientY - g.lastY) / dt;
    g.lastX = e.clientX;
    g.lastY = e.clientY;
    g.lastT = now;
    const dx = e.clientX - g.x0;
    const dy = e.clientY - g.y0;

    if (!g.mode) {
      if (Math.hypot(dx, dy) < 8) return;
      if (this.scale > 1.01) g.mode = 'pan';
      else if (Math.abs(dx) > Math.abs(dy)) g.mode = 'swipe';
      else if (dy > 0 && !(g.onVideo && g.type === 'mouse')) g.mode = 'dismiss';
      else g.mode = 'none';
      if (g.mode !== 'none') this.root.classList.add('dragging');
      this.suppressClick = true;
    }
    if (g.mode === 'pan') {
      const b = this.bounds();
      // Rubber-band past the edges.
      const soft = (v, lim) => (v > lim ? lim + (v - lim) * 0.35 : v < -lim ? -lim + (v + lim) * 0.35 : v);
      this.tx = soft(g.tx0 + dx, b.x);
      this.ty = soft(g.ty0 + dy, b.y);
      this.applyZoom(false);
    } else if (g.mode === 'swipe') {
      const atEdge = (dx > 0 && this.index === 0) || (dx < 0 && this.index === this.items.length - 1);
      this.setTrack(atEdge ? dx * 0.3 : dx, false);
    } else if (g.mode === 'dismiss') {
      const y = Math.max(0, dy);
      this.cur.el.style.transform = `translateY(${y}px) scale(${1 - Math.min(y / 2000, 0.15)})`;
      this.backdrop.style.opacity = String(clamp(1 - y / 450, 0.15, 1));
    }
  }

  resetDismiss() {
    const c = this.cur.el;
    c.classList.add('anim');
    this.positionSlides();
    this.backdrop.style.opacity = '';
    setTimeout(() => c.classList.remove('anim'), 260);
  }

  onUp(e, cancelled) {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    const g = this.gesture;
    if (!g) return;
    if (g.mode === 'pinch') {
      if (this.pointers.size === 1) {
        // Lift one finger: carry on panning with the other.
        const [p] = [...this.pointers.values()];
        if (this.scale < 1) this.clampPan(true);
        this.gesture = { mode: this.scale > 1.01 ? 'pan' : 'none', x0: p.x, y0: p.y, tx0: this.tx, ty0: this.ty, lastX: p.x, lastY: p.y, lastT: performance.now(), vx: 0, vy: 0 };
      } else if (this.pointers.size === 0) {
        this.gesture = null;
        this.clampPan(true);
      }
      this.suppressClick = true;
      return;
    }
    if (this.pointers.size) return;
    this.gesture = null;
    this.root.classList.remove('dragging');
    const dx = e.clientX - g.x0;
    const dy = e.clientY - g.y0;

    if (!g.mode) {
      if (!cancelled && performance.now() - g.t0 < 350) this.onTap(e, g);
      return;
    }
    if (g.mode === 'pan') {
      // A little momentum (only if the finger was still moving), then settle inside the edges.
      if (performance.now() - g.lastT < 80) {
        this.tx += clamp(g.vx, -3, 3) * 120;
        this.ty += clamp(g.vy, -3, 3) * 120;
      }
      this.clampPan(true);
    } else if (g.mode === 'swipe') {
      const w = this.stage.clientWidth;
      const fast = Math.abs(g.vx) > 0.45;
      if (!cancelled && (Math.abs(dx) > w * 0.18 || fast) && Math.sign(dx || -g.vx)) {
        const delta = dx < 0 ? 1 : -1;
        const target = this.index + delta;
        if (target >= 0 && target < this.items.length) {
          this.resetZoom(false);
          this.setTrack(-delta * (w + GAP), true);
          this.pendingSlide = delta;
          this.slideTimer = setTimeout(() => this.finishSlide(), SWIPE_ANIM_MS + 20);
          if (this.playing) this.scheduleNext();
          return;
        }
      }
      this.setTrack(0, true);
    } else if (g.mode === 'dismiss') {
      if (!cancelled && (dy > 110 || g.vy > 0.6)) {
        this.root.classList.add('closing');
        this.requestClose();
        setTimeout(() => {
          this.root.classList.remove('closing');
          this.positionSlides();
          this.backdrop.style.opacity = '';
        }, 10);
      } else this.resetDismiss();
    }
  }

  onTap(e, g) {
    if (g.type === 'mouse') return; // mouse uses click / dblclick
    if (g.onVideo) return; // let the video controls have it
    const now = performance.now();
    const last = this.lastTap;
    if (last && now - last.t < 320 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 40) {
      clearTimeout(this.tapTimer);
      this.lastTap = null;
      this.toggleZoom(e.clientX, e.clientY);
      return;
    }
    this.lastTap = { t: now, x: e.clientX, y: e.clientY };
    clearTimeout(this.tapTimer);
    this.tapTimer = setTimeout(() => {
      this.lastTap = null;
      this.root.classList.toggle('ui-hidden');
    }, 320);
  }

  onWheel(e) {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
    const dx = e.deltaX * unit;
    const dy = e.deltaY * unit;
    const m = this.cur.media;
    const isImg = m && m.tagName === 'IMG';
    if (Math.abs(dx) > Math.abs(dy) && this.scale <= 1.01) {
      // Sideways trackpad swipe moves between photos.
      this.wheelX = (this.wheelX || 0) + dx;
      clearTimeout(this.wheelReset);
      this.wheelReset = setTimeout(() => (this.wheelX = 0), 200);
      if (Math.abs(this.wheelX) > 80 && !this.wheelLock) {
        this.go(this.wheelX > 0 ? 1 : -1);
        this.wheelX = 0;
        this.wheelLock = true;
        setTimeout(() => (this.wheelLock = false), 450);
      }
      return;
    }
    if (!isImg) return;
    if (this.scale > 1.01 && !e.ctrlKey && Math.abs(dx) > 0) {
      // Two-finger pan on a trackpad while zoomed.
      this.tx -= dx;
      this.ty -= dy;
      this.clampPan(false);
      return;
    }
    const factor = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018));
    this.zoomAt(this.scale * factor, e.clientX, e.clientY, false);
  }

  // ---- Keyboard -----------------------------------------------------------

  onKey(e) {
    if (e.altKey || e.metaKey || (e.ctrlKey && !['+', '=', '-', '0'].includes(e.key))) return;
    const t = e.target;
    if (t && t.tagName === 'VIDEO' && [' ', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    switch (e.key) {
      case 'Escape':
        if (this.scale > 1.01) this.resetZoom(true);
        else this.requestClose();
        break;
      case 'ArrowLeft':
      case 'PageUp':
        this.go(-1);
        break;
      case 'ArrowRight':
      case 'PageDown':
        this.go(1);
        break;
      case 'Home':
        this.jump(0);
        break;
      case 'End':
        this.jump(this.items.length - 1);
        break;
      case ' ':
        // Space is always play/pause here (Enter still presses a focused button).
        this.playing ? this.pause() : this.play();
        break;
      case 'i':
      case 'I':
        this.toggleInfo();
        break;
      case 'f':
      case 'F':
        this.toggleFullscreen();
        break;
      case '+':
      case '=':
        this.zoomBy(1.5);
        break;
      case '-':
        this.zoomBy(1 / 1.5);
        break;
      case '0':
        this.resetZoom(true);
        break;
      case 'd':
      case 'D':
        this.btnDownload.click();
        break;
      case 'Tab':
        this.trapFocus(e);
        return;
      default:
        return;
    }
    e.preventDefault();
    this.poke();
  }

  zoomBy(f) {
    const r = this.stage.getBoundingClientRect();
    this.zoomAt(this.scale * f, r.left + r.width / 2, r.top + r.height / 2, true);
  }

  trapFocus(e) {
    const focusables = [...this.root.querySelectorAll('button:not([disabled]):not([hidden]), a[href]:not([hidden]), video, [tabindex="0"]')].filter(
      (n) => n.offsetParent !== null
    );
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      last.focus();
      e.preventDefault();
    } else if (!e.shiftKey && document.activeElement === last) {
      first.focus();
      e.preventDefault();
    } else if (!this.root.contains(document.activeElement)) {
      first.focus();
      e.preventDefault();
    }
  }

  // Show the toolbars on mouse movement, hide them again when idle.
  poke() {
    if (!finePointer()) return;
    this.root.classList.remove('ui-hidden');
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.isOpen && !this.root.querySelector('.v-bar:hover, .v-nav:hover, .v-info:hover') && !this.infoOpen) {
        this.root.classList.add('ui-hidden');
      }
    }, 2800);
  }

  // ---- Slideshow ----------------------------------------------------------

  play() {
    if (!this.items.length) return;
    this.playing = true;
    this.root.classList.add('playing');
    this.btnPlay.innerHTML = icon('pause');
    setLabel(this.btnPlay, 'Pause slideshow (Space)');
    if (this.getShuffle()) {
      this.order = this.items.map((_, i) => i).filter((i) => i !== this.index);
      for (let i = this.order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [this.order[i], this.order[j]] = [this.order[j], this.order[i]];
      }
    } else this.order = null;
    if (navigator.wakeLock) navigator.wakeLock.request('screen').then((l) => (this.wakeLock = l)).catch(() => {});
    if (!finePointer()) this.root.classList.add('ui-hidden');
    this.scheduleNext();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    clearTimeout(this.playTimer);
    this.root.classList.remove('playing');
    this.progress.firstChild.style.animation = 'none';
    this.btnPlay.innerHTML = icon('play');
    setLabel(this.btnPlay, 'Slideshow (Space)');
    if (this.wakeLock) this.wakeLock.release().catch(() => {});
    this.wakeLock = null;
  }

  scheduleNext() {
    clearTimeout(this.playTimer);
    const bar = this.progress.firstChild;
    bar.style.animation = 'none';
    const item = this.items[this.index];
    if (item && item.type === 'video') return; // waits for "ended"
    const ms = Math.max(1, Number(config.slideshowSeconds) || 4) * 1000;
    void bar.offsetWidth;
    bar.style.animation = `v-progress ${ms}ms linear forwards`;
    this.playTimer = setTimeout(() => this.advance(), ms);
  }

  advance() {
    if (!this.playing) return;
    if (this.order) {
      if (!this.order.length) {
        this.play(); // reshuffle and keep going
        return;
      }
      this.jump(this.order.shift());
      return;
    }
    if (this.index >= this.items.length - 1) this.jump(0);
    else this.go(1);
  }

  // ---- Info, share, full screen -------------------------------------------

  toggleInfo() {
    this.infoOpen = !this.infoOpen;
    this.info.hidden = !this.infoOpen;
    this.root.classList.toggle('info-open', this.infoOpen);
    this.btnInfo.classList.toggle('on', this.infoOpen);
    if (this.infoOpen) this.renderInfo();
    this.layout();
  }

  renderInfo() {
    const item = this.items[this.index];
    if (!item) return;
    const m = this.cur.media;
    const w = (m && (m.naturalWidth || m.videoWidth)) || item.w;
    const h = (m && (m.naturalHeight || m.videoHeight)) || item.h;
    const rows = [
      ['Name', item.name],
      ['Folder', item.folder ? item.folder.replace(/\//g, ' / ') : 'Top folder'],
      ['Size', fmtBytes(item.size)],
      ['Dimensions', w && h ? `${w} × ${h}${w * h >= 1e6 ? ` (${(w * h / 1e6).toFixed(1)} MP)` : ''}` : ''],
      ['Date taken', item.taken ? fmtDate(item.taken) : ''],
      ['Modified', fmtDate(item.mtime)],
    ];
    const dl = el('dl', { class: 'v-dl' });
    const addRows = (list) => {
      for (const [k, v] of list) if (v) dl.append(el('dt', { text: k }), el('dd', { text: v }));
    };
    addRows(rows);
    const exifBox = el('div', { class: 'v-exif' });
    this.info.replaceChildren(
      el('div', { class: 'v-info-head' }, el('h2', { text: 'Details' }), el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close details', html: icon('close'), onclick: () => this.toggleInfo() })),
      dl,
      exifBox
    );
    const ext = extOf(item.name);
    if (item.type !== 'image' || !['jpg', 'jpeg', 'jfif'].includes(ext)) return;
    exifBox.textContent = 'Reading camera details…';
    const forIdx = this.index;
    readExif(item.url).then((x) => {
      if (forIdx !== this.index || !this.infoOpen) return;
      exifBox.textContent = '';
      if (!x) return;
      const taken = exifDate(x.taken);
      const camera = [x.make, x.model && x.make && x.model.startsWith(x.make) ? x.model.slice(x.make.length).trim() : x.model].filter(Boolean).join(' ');
      const exposure = typeof x.exposure === 'number' && x.exposure > 0 ? (x.exposure >= 1 ? `${+x.exposure.toFixed(1)} s` : `1/${Math.round(1 / x.exposure)} s`) : '';
      const settings = [
        typeof x.fNumber === 'number' && x.fNumber ? `f/${+x.fNumber.toFixed(1)}` : '',
        exposure,
        typeof x.focalLength === 'number' && x.focalLength ? `${+x.focalLength.toFixed(1)} mm${x.focal35 ? ` (${x.focal35} mm equiv.)` : ''}` : '',
        x.iso ? `ISO ${Array.isArray(x.iso) ? x.iso[0] : x.iso}` : '',
      ].filter(Boolean).join(' · ');
      const extra = [];
      if (taken && !item.taken) extra.push(['Date taken', fmtDate(taken)]);
      extra.push(['Camera', camera], ['Lens', typeof x.lens === 'string' ? x.lens : ''], ['Settings', settings]);
      if (typeof x.flash === 'number') extra.push(['Flash', x.flash & 1 ? 'Fired' : 'Off']);
      extra.push(['Software', typeof x.software === 'string' ? x.software : '']);
      addRows(extra);
      if (typeof x.lat === 'number') {
        const lat = x.lat.toFixed(5);
        const lon = x.lon.toFixed(5);
        dl.append(
          el('dt', { text: 'Location' }),
          el('dd', {}, el('a', { href: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=15/${lat}/${lon}`, target: '_blank', rel: 'noopener noreferrer', html: `${icon('map')} ${lat}, ${lon}` }))
        );
      }
    });
  }

  async share() {
    const item = this.items[this.index];
    if (!item || !navigator.share) return;
    try {
      // Share the photo itself where the device allows it (phones), else the link.
      if (navigator.canShare && item.type === 'image' && (item.size == null || item.size < 30e6)) {
        const blob = await (await fetch(item.url)).blob();
        const file = new File([blob], item.name, { type: blob.type || 'image/jpeg' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: item.name });
          return;
        }
      }
      await navigator.share({ title: item.name, url: item.url });
    } catch (e) {
      if (e && e.name !== 'AbortError') toast('Sharing did not work on this device.');
    }
  }

  toggleFullscreen() {
    if (!document.fullscreenEnabled) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else this.root.requestFullscreen().catch(() => toast('Full screen is not available.'));
  }
}
