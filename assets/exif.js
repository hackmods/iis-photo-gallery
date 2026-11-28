// Small EXIF reader for the photo info panel. Reads only the start of a JPEG
// (where EXIF lives), so it never downloads the whole photo twice.

const HEAD_BYTES = 192 * 1024;
const cache = new Map();

async function readHead(url) {
  const res = await fetch(url, { headers: { Range: `bytes=0-${HEAD_BYTES - 1}` } });
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
  if (!res.body || !res.body.getReader) return new Uint8Array(await res.arrayBuffer()).slice(0, HEAD_BYTES);
  // If the server ignores Range, stop reading once we have enough.
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (total < HEAD_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  reader.cancel().catch(() => {});
  const out = new Uint8Array(Math.min(total, HEAD_BYTES));
  let off = 0;
  for (const c of chunks) {
    const n = Math.min(c.length, out.length - off);
    out.set(c.subarray(0, n), off);
    off += n;
    if (off >= out.length) break;
  }
  return out;
}

const TAGS = {
  0x010f: 'make',
  0x0110: 'model',
  0x0112: 'orientation',
  0x0131: 'software',
  0x0132: 'modified',
  0x8769: 'exifIfd',
  0x8825: 'gpsIfd',
  0x829a: 'exposure',
  0x829d: 'fNumber',
  0x8827: 'iso',
  0x9003: 'taken',
  0x9209: 'flash',
  0x920a: 'focalLength',
  0xa002: 'pixelX',
  0xa003: 'pixelY',
  0xa405: 'focal35',
  0xa434: 'lens',
};
const GPS_TAGS = { 1: 'latRef', 2: 'lat', 3: 'lonRef', 4: 'lon', 5: 'altRef', 6: 'alt' };
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

function parseTiff(view, start, len) {
  const little = view.getUint16(start) === 0x4949;
  const u16 = (o) => view.getUint16(start + o, little);
  const u32 = (o) => view.getUint32(start + o, little);
  const i32 = (o) => view.getInt32(start + o, little);
  if (u16(2) !== 42) return null;

  const readValue = (type, count, valueOff) => {
    const size = (TYPE_SIZE[type] || 1) * count;
    const at = size <= 4 ? valueOff : u32(valueOff);
    if (at + size > len) return undefined;
    const one = (k) => {
      const o = at + k * (TYPE_SIZE[type] || 1);
      switch (type) {
        case 1: case 7: return view.getUint8(start + o);
        case 3: return u16(o);
        case 4: return u32(o);
        case 9: return i32(o);
        case 5: { const d = u32(o + 4); return d ? u32(o) / d : 0; }
        case 10: { const d = i32(o + 4); return d ? i32(o) / d : 0; }
        default: return undefined;
      }
    };
    if (type === 2) {
      let s = '';
      for (let k = 0; k < count; k++) {
        const c = view.getUint8(start + at + k);
        if (!c) break;
        s += String.fromCharCode(c);
      }
      return s.trim();
    }
    if (count === 1) return one(0);
    const arr = [];
    for (let k = 0; k < Math.min(count, 16); k++) arr.push(one(k));
    return arr;
  };

  const readIfd = (off, names, out) => {
    if (!off || off + 2 > len) return;
    const n = u16(off);
    for (let k = 0; k < n; k++) {
      const e = off + 2 + k * 12;
      if (e + 12 > len) break;
      const name = names[u16(e)];
      if (!name) continue;
      try {
        out[name] = readValue(u16(e + 2), u32(e + 4), e + 8);
      } catch {
        /* skip bad tag */
      }
    }
  };

  const tags = {};
  readIfd(u32(4), TAGS, tags);
  if (tags.exifIfd) readIfd(tags.exifIfd, TAGS, tags);
  if (tags.gpsIfd) {
    const gps = {};
    readIfd(tags.gpsIfd, GPS_TAGS, gps);
    const dms = (v) => (Array.isArray(v) ? v[0] + (v[1] || 0) / 60 + (v[2] || 0) / 3600 : null);
    const lat = dms(gps.lat);
    const lon = dms(gps.lon);
    if (lat != null && lon != null && (lat || lon)) {
      tags.lat = gps.latRef === 'S' ? -lat : lat;
      tags.lon = gps.lonRef === 'W' ? -lon : lon;
      if (typeof gps.alt === 'number') tags.alt = gps.altRef === 1 ? -gps.alt : gps.alt;
    }
  }
  delete tags.exifIfd;
  delete tags.gpsIfd;
  return tags;
}

export function parseExif(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return null;
  let off = 2;
  while (off + 4 <= view.byteLength) {
    if (view.getUint8(off) !== 0xff) return null;
    const marker = view.getUint8(off + 1);
    if (marker === 0xda || marker === 0xd9) return null; // image data starts, no EXIF
    const size = view.getUint16(off + 2);
    if (marker === 0xe1 && off + 10 <= view.byteLength && view.getUint32(off + 4) === 0x45786966) {
      const start = off + 10;
      const len = Math.min(size - 8, view.byteLength - start);
      return parseTiff(view, start, len);
    }
    off += 2 + size;
  }
  return null;
}

// "2025:07:01 12:34:56" -> Date
export function exifDate(s) {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s || '');
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function readExif(url) {
  if (!cache.has(url)) {
    cache.set(
      url,
      readHead(url)
        .then(parseExif)
        .catch(() => null)
    );
  }
  return cache.get(url);
}
