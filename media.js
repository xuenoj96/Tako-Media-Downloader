// Shared URL, network-safety, and filename helpers used by background.js, popup.js, and tests.

export const MEDIA_EXT = /\.(mp4|m4v|webm|mov|mkv|ogv|mp3|m4a|aac|ogg|oga|opus|flac|wav)(?:[?#]|$)/i;
export const SEGMENT_EXT = /\.(ts|m4s|m2ts|cmfv|cmfa)(?:[?#]|$)/i;
export const MIN_FILE_BYTES = 200 * 1024; // skip UI sounds and tiny clips

export const CTYPE_EXT = {
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
  'video/ogg': 'ogv', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
  'audio/ogg': 'ogg', 'audio/webm': 'weba', 'audio/flac': 'flac', 'audio/wav': 'wav',
};

export const hostOf = url => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
export const isYouTube = url => { const h = hostOf(url); return /(^|\.)youtube(-nocookie)?\.com$/.test(h) || h === 'youtu.be'; };

// Canonical page URLs for sites yt-dlp knows well.
export function ytdlpPage(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (u.pathname === '/watch' && u.searchParams.get('v')) return `https://www.youtube.com/watch?v=${u.searchParams.get('v')}`;
      const embed = u.pathname.match(/^\/embed\/([\w-]+)/);
      if (embed) return `https://www.youtube.com/watch?v=${embed[1]}`;
      if (/^\/(shorts|live)\/[\w-]+/.test(u.pathname)) return `https://www.youtube.com${u.pathname}`;
    }
    if (host === 'youtu.be') {
      const id = u.pathname.slice(1).split('/')[0];
      if (id) return `https://www.youtube.com/watch?v=${id}`;
    }
    if (host === 'vimeo.com' && /^\/\d+/.test(u.pathname)) return u.origin + u.pathname;
  } catch { /* not a URL */ }
  return null;
}

// Video pages yt-dlp should read in yt-dlp mode (YouTube: only real video pages, not the home page or search).
export function ytdlpTarget(url) {
  if (!/^https?:/.test(url || '')) return null;
  return ytdlpPage(url) || (isYouTube(url) ? null : url);
}

// The whole playlist or channel tab behind a YouTube page.
// Auto-generated mixes (RD…) are endless, and Liked / Watch later are private unless YouTube cookies are on.
export function youtubePlaylist(url, { allowCookies = false, allowChannels = true } = {}) {
  if (!isYouTube(url)) return null;
  try {
    const u = new URL(url);
    const list = u.searchParams.get('list');
    if (list) {
      if (/^(RD|UL)/.test(list)) return null;
      if (/^(LL|WL)$/.test(list) && !allowCookies) return null;
      return `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}`;
    }
    if (allowChannels && /^\/(@[^/]+|(?:channel|c|user)\/[^/]+)\/(videos|shorts|streams)\/?$/i.test(u.pathname)) {
      return `https://www.youtube.com${u.pathname.replace(/\/$/, '')}`;
    }
  } catch { /* ignore */ }
  return null;
}

// Companion domains whose cookies yt-dlp needs when redirected or calling API subdomains.
export function cookieUrlsFor(urls) {
  const out = new Set();
  for (const raw of urls || []) {
    if (!/^https?:/.test(raw || '')) continue;
    out.add(raw);
    const h = hostOf(raw);
    if (h === 'youtu.be' || /(^|\.)youtube(-nocookie)?\.com$/.test(h)) {
      out.add('https://www.youtube.com/');
    } else if (h === 'x.com' || h.endsWith('.x.com') || h === 'twitter.com' || h.endsWith('.twitter.com')) {
      out.add('https://x.com/');
      out.add('https://twitter.com/');
    } else if (h === 'v.redd.it' || h.endsWith('.reddit.com') || h === 'reddit.com') {
      out.add('https://www.reddit.com/');
    }
  }
  return [...out];
}

// Loopback, private-network and link-local addresses, and intranet names (no dots, .local, .lan, …).
// Used so a web page can't aim cookie-carrying probes at your local network. (A public name that resolves
// to a private address isn't caught; the browser's own fetches have that gap too.) IPv4 forms like 0x7f.1
// are already normalised by URL() before they get here.
export function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (/(^|\.)(localhost|local|lan|internal|intranet|home\.arpa)$/.test(h)) return true;
  if (!h.includes('.') && !h.includes(':')) return true;
  const v4 = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return h.includes(':') && (h === '::1' || h === '::' || /^f[cd]|^fe[89ab]|^::ffff:/.test(h));
}

// The site a host belongs to: its last two labels, or three under country-code ones like co.uk / com.au.
// An approximation of the public-suffix list, enough to tell the page's own links from links elsewhere.
export function siteOf(host) {
  if (/^[\d.]+$|:/.test(host)) return host;
  const p = host.split('.');
  const n = p.length > 2 && p.at(-1).length === 2 && p.at(-2).length <= 3 ? 3 : 2;
  return p.slice(-n).join('.');
}

// Pieces of a stream, not whole videos: numbered segments/fragments/chunks.
const FRAGMENT_PATH = /(^|[/_.-])(seg|segment|frag|fragment|chunk)[-_]?\d+[^/]*$|\/range\/\d+-\d+/i;
// Query parameters that ask for one byte range of a file; without them the same URL is the whole file.
const RANGE_PARAMS = ['range', 'bytestart', 'byteend', 'bytes'];
// Content types servers use when they don't say what it is.
const GENERIC_TYPE = /^(application\/(octet-stream|binary|force-download)|binary\/octet-stream|text\/plain|)$/;
// Content types that are never downloadable media, even if the URL ends in .mp4 / .m3u8.
const NON_MEDIA_TYPE =/^(text\/(html|css|javascript)|application\/(json|javascript|xhtml\+xml)|image\/)/;

export function classify(url, ctype = '') {
  const ct = String(ctype || '').toLowerCase().split(';')[0].trim();
  if (ct && NON_MEDIA_TYPE.test(ct)) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  const path = u.pathname;
  if (/mpegurl/.test(ct) || /\.m3u8$/i.test(path)) return 'hls';
  if (/dash\+xml/.test(ct) || /\.mpd$/i.test(path)) return 'dash';
  if (GENERIC_TYPE.test(ct) && /\.m3u8(\W|$)/i.test(u.search)) return 'hls';
  if (GENERIC_TYPE.test(ct) && /\.mpd(\W|$)/i.test(u.search)) return 'dash';
  if (SEGMENT_EXT.test(path) || ct === 'video/mp2t' || ct === 'video/iso.segment') return null;
  if (FRAGMENT_PATH.test(path)) return null;
  if ([...u.searchParams.keys()].some(k => /^(sq|segment|seg|frag|fragment)$/i.test(k))) return null;
  if (ct.startsWith('video/') || ct.startsWith('audio/') || MEDIA_EXT.test(path)) return 'file';
  if (GENERIC_TYPE.test(ct) && MEDIA_EXT.test(u.search.replace(/[?&]/g, '/'))) return 'file';
  return null;
}

export function wholeFileUrl(url) {
  try {
    const u = new URL(url);
    let changed = false;
    for (const k of RANGE_PARAMS) if (u.searchParams.has(k)) { u.searchParams.delete(k); changed = true; }
    return changed ? u.href : url;
  } catch { return url; }
}

export function extFor(url, ctype = '') {
  const m = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i);
  if (m && MEDIA_EXT.test('.' + m[1])) return m[1].toLowerCase();
  return CTYPE_EXT[String(ctype || '').toLowerCase().split(';')[0].trim()] || 'mp4';
}

export function urlBase(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '').replace(/\.[a-z0-9]{2,5}$/i, '');
  } catch { return ''; }
}

// A name Windows, macOS, Linux, Chrome, and Firefox all accept.
export function safeName(s) {
  let n = String(s || '').normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff0-\uffff]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
  let fit = '';
  for (const ch of Array.from(n).slice(0, 100)) { if (fit.length + ch.length > 150) break; fit += ch; }
  n = fit.replace(/^[\s.~]+|[\s.]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)$/i.test(n)) n = `_${n}`;
  return n || 'video';
}

// Validates a playlist selection range like "1-10" or "1,3,5-8".
export const PLAYLIST_ITEMS_RE = /^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/;
export function normalizePlaylistItems(spec) {
  const clean = String(spec || '').replace(/\s+/g, '');
  return PLAYLIST_ITEMS_RE.test(clean) ? clean : '';
}

// "Up to the end of the playlist" when its length isn't known; yt-dlp simply stops at the last video.
export const PLAYLIST_END = 99999;

// "1-3,7,9-5" -> [[1,3],[5,9]]: sorted, overlapping/adjacent ranges merged, positions start at 1.
export function parseRanges(spec) {
  const clean = normalizePlaylistItems(spec);
  if (!clean) return [];
  const pairs = clean.split(',').map(p => {
    const [a, b = a] = p.split('-').map(Number);
    return [Math.max(1, Math.min(a, b)), Math.max(a, b)];
  }).filter(([a, b]) => b >= a);
  return mergeRanges(pairs);
}

function mergeRanges(pairs) {
  const out = [];
  for (const [a, b] of [...pairs].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

export const formatRanges = pairs => pairs.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(',');

// The --playlist-items value that skips the positions in `skip` (videos already downloaded).
// The helper lists at most the first 200 videos, so positions past those are never in `skip` and stay
// selected: a 500-video playlist keeps 201-500 instead of being cut to the 200 that were checked.
// Returns '' for "the whole playlist", or null when every selected video is skipped.
export function playlistItemsWithout(spec, { count = 0, skip = [] } = {}) {
  const clean = normalizePlaylistItems(spec);
  const drop = [...new Set(skip)].filter(n => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
  if (!drop.length) return clean;
  const wanted = clean ? parseRanges(clean) : [[1, count > 0 ? count : PLAYLIST_END]];
  const out = [];
  for (const [a, b] of wanted) {
    let lo = a;
    for (const d of drop) {
      if (d < lo || d > b) continue;
      if (d > lo) out.push([lo, d - 1]);
      lo = d + 1;
    }
    if (lo <= b) out.push([lo, b]);
  }
  return out.length ? formatRanges(mergeRanges(out)) : null;
}
