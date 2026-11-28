// Minimal HLS (.m3u8) parser shared by the service worker and the offscreen page.

export function parseAttrs(s) {
  const out = {};
  for (const m of s.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    out[m[1]] = m[2].replace(/^"|"$/g, '');
  }
  return out;
}

// "len@offset" -> {start, end} (inclusive). Without offset, continues from prevEnd.
function parseRange(spec, prevEnd) {
  const [len, off] = spec.split('@').map(Number);
  const start = Number.isFinite(off) ? off : prevEnd + 1;
  return { start, end: start + len - 1 };
}

// Encryption kinds:
//   'aes-128' — whole segments encrypted with a key the playlist links to; any player may fetch it. Decryptable.
//   'drm'     — Widevine / PlayReady / FairPlay, or SAMPLE-AES. Not downloadable (Video DownloadHelper refuses these too).
const DRM_KEYFORMAT = /streamingkeydelivery|widevine|playready|edef8ba9|9a04f079/i;
function keyKind(a) {
  if (!a.METHOD || a.METHOD === 'NONE') return 'none';
  const keyformat = a.KEYFORMAT || 'identity';
  if (a.METHOD === 'AES-128' && keyformat === 'identity' && a.URI && !/^skd:/i.test(a.URI)) return 'aes-128';
  return 'drm';
}
const RANK = { none: 0, 'aes-128': 1, drm: 2 };

// baseUrl must be the playlist's final URL (after redirects): relative links resolve against it.
export function parsePlaylist(text, baseUrl) {
  text = text.replace(/^\ufeff/, '');
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('Not an HLS playlist');
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const abs = u => new URL(u, baseUrl).href;

  const pl = {
    master: false, variants: [], audio: [], iframesOnly: false,
    segments: [], init: null, encryption: 'none', encrypted: false, live: true, duration: 0,
  };
  let map = null;   // the EXT-X-MAP (init section) in force; a stream may switch maps part-way
  let pendingInf = null, pendingRange = null, segDur = 0, lastEnd = -1;
  let key = null;   // {url, iv} while an AES-128 key is in force, {drm: true} under DRM
  let keyAlt = false; // the previous line was also a KEY line
  let seq = 0;      // media sequence number (the default IV)
  const note = kind => { if (RANK[kind] > RANK[pl.encryption]) pl.encryption = kind; };

  for (const line of lines) {
    if (!line.startsWith('#EXT-X-KEY:')) keyAlt = false;
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pl.master = true;
      pendingInf = parseAttrs(line.slice(18));
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(line.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) pl.audio.push({ group: a['GROUP-ID'], name: a.NAME, url: abs(a.URI) });
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      seq = parseInt(line.slice(22), 10) || 0;
    } else if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      const a = parseAttrs(line.slice(19));
      note(keyKind(a));
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(line.slice(11));
      const kind = keyKind(a);
      // Several KEY lines in a row can offer alternatives; a plain AES-128 key among them is enough.
      if (kind === 'aes-128') key = { url: abs(a.URI), iv: a.IV || null };
      else if (kind === 'none') key = null;
      else if (!(key?.url && keyAlt && DRM_KEYFORMAT.test(a.KEYFORMAT || ''))) key = { drm: true };
      keyAlt = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(line.slice(11));
      if (a.URI) {
        map = { url: abs(a.URI), range: a.BYTERANGE ? parseRange(a.BYTERANGE, -1) : null, key: key ? { ...key, seq } : null, isMap: true };
        pl.init ??= map;
      }
    } else if (line === '#EXT-X-I-FRAMES-ONLY') {
      pl.iframesOnly = true;   // a trick-play index of keyframes, not a watchable stream
    } else if (line.startsWith('#EXTINF:')) {
      segDur = parseFloat(line.slice(8)) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = line.slice(17);
    } else if (line === '#EXT-X-ENDLIST') {
      pl.live = false;
    } else if (!line.startsWith('#')) {
      if (pendingInf) {
        const res = pendingInf.RESOLUTION || '';
        pl.variants.push({
          url: abs(line),
          bandwidth: Number(pendingInf.BANDWIDTH) || 0,
          resolution: res,
          height: Number(res.split(/x/i)[1]) || 0,
          audioGroup: pendingInf.AUDIO || null,
        });
        pendingInf = null;
      } else {
        const seg = { url: abs(line), range: null, key: key ? { ...key, seq } : null, map, seq };
        if (pendingRange) { seg.range = parseRange(pendingRange, lastEnd); lastEnd = seg.range.end; pendingRange = null; }
        pl.segments.push(seg);
        pl.duration += segDur;
        segDur = 0;
        seq++;
      }
    }
  }
  // What the segments actually use decides it (a master playlist only has its session keys to go on).
  for (const s of downloadParts(pl)) note(!s.key ? 'none' : s.key.drm ? 'drm' : 'aes-128');
  // Only DRM blocks a download; AES-128 is decrypted while downloading.
  pl.encrypted = pl.encryption === 'drm';
  // A variant whose audio group points at separate audio playlists has no sound of its own.
  for (const v of pl.variants) {
    v.separateAudio = !!v.audioGroup && pl.audio.some(a => a.group === v.audioGroup);
  }
  pl.variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  return pl;
}

// Everything to fetch, in order: each init section right before the first segment that uses it.
export function downloadParts(pl) {
  const parts = [];
  let last = null;
  for (const s of pl.segments) {
    if (s.map && s.map !== last) { parts.push(s.map); last = s.map; }
    parts.push(s);
  }
  return parts;
}

// Every host a download will talk to (for the Referer / Origin rule).
export function playlistHosts(pl, playlistUrl) {
  const hosts = new Set([new URL(playlistUrl).hostname]);
  for (const p of downloadParts(pl)) {
    hosts.add(new URL(p.url).hostname);
    if (p.key?.url) hosts.add(new URL(p.key.url).hostname);
  }
  return [...hosts];
}

// The 16-byte IV for a segment: the IV attribute if given, else its media sequence number (big-endian).
export function segmentIv(key) {
  const iv = new Uint8Array(16);
  if (key.iv) {
    const hex = key.iv.replace(/^0x/i, '').padStart(32, '0').slice(-32);
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  } else {
    new DataView(iv.buffer).setUint32(12, key.seq >>> 0);
    new DataView(iv.buffer).setUint32(8, Math.floor(key.seq / 2 ** 32));
  }
  return iv;
}
