// Service worker: finds media per tab, runs downloads (browser, HLS assembly, or yt-dlp), keeps history.
//
// Chrome may stop this worker whenever it's idle and start it again on the next event, so nothing here may
// depend on staying alive: downloads in Chrome are tracked in storage.session, offscreen jobs send a
// heartbeat that carries everything needed to pick them up again, and header rules are numbered from
// what Chrome actually has.
import { parsePlaylist } from './hls.js';

const MEDIA_EXT = /\.(mp4|m4v|webm|mov|mkv|ogv|mp3|m4a|aac|ogg|oga|opus|flac|wav)(?:[?#]|$)/i;
const SEGMENT_EXT = /\.(ts|m4s|m2ts|cmfv|cmfa)(?:[?#]|$)/i;
const MIN_FILE_BYTES = 200 * 1024; // skip UI sounds and tiny clips
const HOST = 'com.grabmoji.ytdlp';

const CTYPE_EXT = {
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
  'video/ogg': 'ogv', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
  'audio/ogg': 'ogg', 'audio/webm': 'weba', 'audio/flac': 'flac', 'audio/wav': 'wav',
};

// ---------- modes ----------
// YouTube always uses yt-dlp. Every other site can use either:
//   "scraper": find video files in the page and in its network traffic, download them in Chrome (your cookies apply)
//   "ytdlp":   hand the page to yt-dlp (it gets this site's Chrome cookies, unless turned off in Settings)
const DEFAULTS = {
  saveAs: false, container: 'mp4', height: 1080, otherMode: 'scraper',
  ytdlpCookies: true,   // give yt-dlp the site's Chrome cookies (logged-in pages)
  ytCookies: false,     // …also for YouTube (age-restricted / members-only videos)
  subs: false,          // embed subtitles (yt-dlp)
  subLangs: 'en.*',     // which subtitle languages (yt-dlp patterns); never "all" — that gets rate-limited
  thumbnail: true,      // embed cover art and title/artist details (yt-dlp)
  sponsorblock: false,  // cut out sponsor segments on YouTube (SponsorBlock)
  remuxTs: true,        // turn .ts stream downloads into seekable .mp4 (needs the helper)
  subfolder: '',        // save inside this folder of Downloads
  playlists: true,      // offer whole playlists on YouTube playlist pages
  maxActive: 3,         // downloads at the same time; the rest wait in a queue
  saveHistory: true,    // false = never save download history
  showOtherTabDownloads: true, // show active downloads from other tabs in the panel
};
const prefs = { settings: { ...DEFAULTS }, siteModes: {} };
const prefsReady = chrome.storage.local.get(['settings', 'siteModes']).then(r => {
  prefs.settings = { ...DEFAULTS, ...r.settings };
  prefs.siteModes = r.siteModes || {};
}).catch(() => {});
chrome.storage.onChanged.addListener((c, area) => {
  if (area !== 'local') return;
  if (c.settings) {
    const prevSaveHistory = prefs.settings.saveHistory;
    prefs.settings = { ...DEFAULTS, ...c.settings.newValue };
    if (prevSaveHistory !== false && prefs.settings.saveHistory === false) {
      historyChain = historyChain.then(() => chrome.storage.local.set({ history: [] })).catch(() => {});
    }
    pump();
  }
  if (c.siteModes) prefs.siteModes = c.siteModes.newValue || {};
});

const hostOf = url => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
const isYouTube = url => { const h = hostOf(url); return /(^|\.)youtube(-nocookie)?\.com$/.test(h) || h === 'youtu.be'; };

function modeFor(url) {
  if (isYouTube(url)) return 'ytdlp';
  const h = hostOf(url);
  return prefs.siteModes[h] || (h === 'vimeo.com' ? 'ytdlp' : prefs.settings.otherMode);
}

// Video pages yt-dlp should read in yt-dlp mode (YouTube: only real video pages, not the home page or search).
function ytdlpTarget(url) {
  if (!/^https?:/.test(url || '')) return null;
  return ytdlpPage(url) || (isYouTube(url) ? null : url);
}

// Canonical page URLs for sites yt-dlp knows well.
function ytdlpPage(url) {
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

// ---------- per-tab store (memory, mirrored to storage.session; the panel re-renders on changes) ----------
const tabs = new Map();      // tabId -> {items, children: Set<url>, page}
const tabLoads = new Map();  // tabId -> Promise while being read from storage (so two callers share one copy)
const tabGen = new Map();    // tabId -> bumped on every clear, so a read started before it can't bring old entries back
const tabIO = new Map();     // tabId -> tail of that tab's storage reads/writes, which run one at a time in order

// Runs a storage operation for a tab after the ones already started for it (a read never overtakes a remove).
function tabStorage(tabId, op) {
  const run = (tabIO.get(tabId) || Promise.resolve()).then(op);
  const tail = run.catch(() => {});
  tabIO.set(tabId, tail);
  tail.then(() => { if (tabIO.get(tabId) === tail) tabIO.delete(tabId); });
  return run;
}

function getTab(tabId) {
  if (tabs.has(tabId)) return Promise.resolve(tabs.get(tabId));
  if (!tabLoads.has(tabId)) {
    const key = `tab:${tabId}`;
    const gen = tabGen.get(tabId) || 0;
    const load = tabStorage(tabId, () => chrome.storage.session.get(key)).catch(() => ({})).then(r => {
      if ((tabGen.get(tabId) || 0) !== gen) return getTab(tabId); // cleared meanwhile: what was read is stale
      const saved = r[key];
      if (!tabs.has(tabId)) {
        tabs.set(tabId, saved ? { items: saved.items || [], children: new Set(saved.children), page: saved.page || '' }
                              : { items: [], children: new Set(), page: '' });
      }
      return tabs.get(tabId);
    }).finally(() => { if (tabLoads.get(tabId) === load) tabLoads.delete(tabId); });
    tabLoads.set(tabId, load);
  }
  return tabLoads.get(tabId);
}

async function saveTab(tabId) {
  await prefsReady; // the badge count depends on the saved per-site mode, even right after the worker woke up
  const t = tabs.get(tabId);
  if (!t) return;
  const snapshot = { items: t.items, children: [...t.children], page: t.page };
  await tabStorage(tabId, () => (tabs.get(tabId) === t ? chrome.storage.session.set({ [`tab:${tabId}`]: snapshot }) : null)).catch(() => {});
  if (tabs.get(tabId) !== t) return; // cleared while saving: don't restore an old badge
  const ytdlp = t.page && modeFor(t.page) === 'ytdlp';
  const n = t.items.filter(i => (i.kind === 'ytdlp') === !!ytdlp).length; // count what the panel shows in this mode
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#1a73e8' }).catch(() => {});
}

async function clearTab(tabId) {
  tabs.delete(tabId);
  tabLoads.delete(tabId);
  tabGen.set(tabId, (tabGen.get(tabId) || 0) + 1);
  stopInfo(tabId);
  await tabStorage(tabId, () => chrome.storage.session.remove(`tab:${tabId}`)).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
}

// yt-dlp look-ups still running for a tab's entries; stopped when the list is cleared (navigation, reload,
// closing the tab), so quick clicking through videos doesn't leave a yt-dlp per video running for 90 s.
const infoRuns = new Map(); // tabId -> Set<stop()>
function stopInfo(tabId) {
  const runs = infoRuns.get(tabId);
  infoRuns.delete(tabId);
  for (const stop of runs || []) stop();
}

const pageKey = url => { try { const u = new URL(url); return u.origin + u.pathname + u.search; } catch { return url || ''; } };

// The whole playlist behind a YouTube page (…/playlist?list=… or a video opened from a playlist), as its own entry.
// Auto-generated mixes (RD…) are endless, and Liked / Watch later are private unless YouTube cookies are on.
function youtubePlaylist(url) {
  if (!isYouTube(url)) return null;
  try {
    const list = new URL(url).searchParams.get('list');
    if (!list || /^(RD|UL)/.test(list)) return null;
    if (/^(LL|WL)$/.test(list) && !(prefs.settings.ytdlpCookies && prefs.settings.ytCookies)) return null;
    return `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}`;
  } catch { return null; }
}

// Adds the yt-dlp entry for a page (YouTube etc.) and reads its title, thumbnail, qualities and sizes in the
// background, so the panel shows the card at once. `wait` = return only once yt-dlp has answered.
async function addYtdlpItem(tabId, url, title, { playlist = false, wait = false } = {}) {
  const t = await getTab(tabId);
  if (t.items.some(i => i.kind === 'ytdlp' && i.url === url)) return;
  const item = {
    id: crypto.randomUUID(), kind: 'ytdlp', url, pageUrl: url, title: title || (playlist ? 'Playlist' : url),
    site: hostOf(url), infoState: 'loading', found: Date.now(), ...(playlist ? { playlist: true } : {}),
  };
  if (playlist) t.items.push(item); else t.items.unshift(item);
  await saveTab(tabId);

  const fill = (async () => {
    const cookies = await cookiesFor([url], tabId);
    if (!(await getTab(tabId)).items.some(i => i.id === item.id)) return; // list cleared already
    if (!infoRuns.has(tabId)) infoRuns.set(tabId, new Set());
    const runs = infoRuns.get(tabId);
    const res = await nativeOnce({ action: 'info', url, playlist, cookies }, 90_000, runs);
    if (runs.size === 0 && infoRuns.get(tabId) === runs) infoRuns.delete(tabId);
    if (res?.stopped) return;
    const cur = (await getTab(tabId)).items.find(i => i.id === item.id);
    if (!cur) return; // list was cleared meanwhile
    if (res?.ok && playlist) {
      Object.assign(cur, { title: res.info.title || cur.title, count: res.info.count, thumbnail: res.info.thumbnail, uploader: res.info.uploader, infoState: 'ready' });
    } else if (res?.ok) {
      Object.assign(cur, {
        title: res.info.title || cur.title, duration: res.info.duration, thumbnail: res.info.thumbnail,
        heights: res.info.heights, hasVideo: res.info.hasVideo, live: res.info.isLive, infoState: 'ready',
        sizes: res.info.sizes || {}, audioSize: res.info.audioSize || 0,
      });
    } else {
      Object.assign(cur, { infoState: 'error', infoError: ytdlpError(res?.error || 'yt-dlp could not read this page', url) });
    }
    await saveTab(tabId);
  })().catch(() => {});
  if (wait) await fill;
}

async function onPage(tabId, url, title) {
  await prefsReady;
  const t = await getTab(tabId);
  if (t.page !== pageKey(url)) {             // new page (also in-page navigation on sites like YouTube)
    // On in-page navigation the new video's stream often loads a moment *before* the address changes;
    // keep what the same site loaded in the last few seconds instead of wiping it with the old page.
    let origin = '';
    try { origin = new URL(url).origin; } catch { /* keep nothing */ }
    const keep = t.page ? t.items.filter(i => i.kind !== 'ytdlp' && Date.now() - i.found < 4000 && i.pageUrl && (() => { try { return new URL(i.pageUrl).origin === origin; } catch { return false; } })()) : [];
    if (t.page) await clearTab(tabId);
    const fresh = await getTab(tabId);
    fresh.page = pageKey(url);
    for (const i of keep) { i.pageUrl = url; fresh.items.push(i); }
    await saveTab(tabId);
  }
  const target = ytdlpTarget(url);
  if (target && modeFor(url) === 'ytdlp') await addYtdlpItem(tabId, target, title);
  const list = prefs.settings.playlists && youtubePlaylist(url);
  if (list) await addYtdlpItem(tabId, list, '', { playlist: true });
}

chrome.tabs.onRemoved.addListener(clearTab);
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'loading' && !info.url) { clearTab(tabId).then(() => tab.url && onPage(tabId, tab.url, tab.title)).catch(() => {}); return; } // reload
  if (info.url) onPage(tabId, info.url, tab.title).catch(() => {});
  if (info.status === 'complete' && tab.url) prefsReady.then(() => { if (modeFor(tab.url) === 'scraper') scrape(tabId); });
});

// ---------- header rules: look like the page's own player ----------
// Many video hosts refuse requests that don't come from the page's player: they check the Referer and often
// the Origin (ours would otherwise say chrome-extension://…). Chrome's downloader can't be given these (and
// ignores header rules), but the extension's own fetches can. Each rule covers only the hosts of one job,
// so two downloads from different pages never send each other's headers.

// On a fresh start, rules left over from before a restart are removed, unless the offscreen page is still
// running downloads (their rules come back with their heartbeat and are removed when they finish).
const rulesReady = (async () => {
  try {
    const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (open.length) return;
    const ids = (await chrome.declarativeNetRequest.getSessionRules()).map(r => r.id);
    if (ids.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
  } catch { /* nothing to clean */ }
})();

let nextRule = 1;
async function newRuleId() {
  await rulesReady;
  const ids = (await chrome.declarativeNetRequest.getSessionRules().catch(() => [])).map(r => r.id);
  nextRule = Math.max(nextRule, ...ids.map(i => i + 1));
  return nextRule++;
}

function ruleSpec(id, pageUrl, hosts, priority, resourceTypes = ['xmlhttprequest']) {
  const condition = { initiatorDomains: [chrome.runtime.id], resourceTypes };
  if (hosts?.length) condition.requestDomains = [...new Set(hosts)];
  return {
    id, priority,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'referer', operation: 'set', value: pageUrl },
        { header: 'origin', operation: 'set', value: new URL(pageUrl).origin },
      ],
    },
    condition,
  };
}

let previewRuleId = null;
async function setPreviewRule(pageUrl, mediaUrl) {
  if (previewRuleId) { await dropRule(previewRuleId); previewRuleId = null; }
  if (!/^https?:/.test(pageUrl || '') || !/^https?:/.test(mediaUrl || '')) return;
  let host = '';
  try { host = new URL(mediaUrl).hostname; } catch { return; }
  if (!host) return;
  const id = await newRuleId();
  const ok = await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id], addRules: [ruleSpec(id, pageUrl, [host], 1, ['media'])],
  }).then(() => true, () => false);
  if (ok) previewRuleId = id;
}

// priority 2 for downloads, 1 for quick look-ups, so a running download's headers win.
async function refererRule(pageUrl, hosts, priority = 1) {
  if (!/^https?:/.test(pageUrl || '')) return null;
  const id = await newRuleId();
  return chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id], addRules: [ruleSpec(id, pageUrl, hosts, priority)] })
    .then(() => id, () => null);
}
function updateRule(id, pageUrl, hosts, priority) {
  return chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id], addRules: [ruleSpec(id, pageUrl, hosts, priority)] }).catch(() => {});
}
const dropRule = id => id && chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {});

async function withHeaders(pageUrl, hosts, fn) {
  const rule = await refererRule(pageUrl, hosts, 1);
  try { return await fn(); } finally { dropRule(rule); }
}

// ---------- page scraper ----------
// Runs inside the page (every frame): <video>/<audio>/<source> sources, og:video tags and links to media files.
function scanPage() {
  const out = [];
  const add = (url, how, extra = {}) => {
    if (!url || /^(blob|data|javascript):/i.test(url)) return; // blob: = the player assembles chunks itself (network sniffing covers those)
    try { url = new URL(url, location.href).href; } catch { return; }
    if (/^https?:/.test(url)) out.push({ url, how, ...extra });
  };
  const players = document.querySelectorAll('video, audio');
  // With several videos on a page (feeds, courses), name each after the heading/label closest to it.
  const nearTitle = m => {
    const box = m.closest('article, figure, li, section, [class*="card" i], [class*="post" i], [class*="item" i], [class*="lesson" i]');
    const text = m.getAttribute('aria-label') || m.title
      || box?.querySelector('h1, h2, h3, h4, h5, [class*="title" i]')?.textContent
      || box?.querySelector('figcaption')?.textContent || '';
    return text.replace(/\s+/g, ' ').trim().slice(0, 120);
  };
  for (const m of players) {
    const meta = { poster: m.poster || '', duration: Number.isFinite(m.duration) ? m.duration : 0, audio: m.tagName === 'AUDIO',
      text: players.length > 1 ? nearTitle(m) : '' };
    add(m.currentSrc || m.getAttribute('src'), 'tag', meta);
    for (const s of m.querySelectorAll('source[src]')) add(s.getAttribute('src'), 'tag', { ...meta, type: s.type || '' });
  }
  for (const m of document.querySelectorAll('meta[property^="og:video"][content], meta[name="twitter:player:stream"][content]')) {
    if (/^og:video(:url|:secure_url)?$|stream/.test(m.getAttribute('property') || m.name)) add(m.content, 'tag');
  }
  const MEDIA = /\.(mp4|m4v|webm|mov|mkv|mp3|m4a|ogg|flac|wav|m3u8)(?:[?#]|$)/i;
  for (const a of document.querySelectorAll('a[href]')) {
    if (MEDIA.test(a.pathname || '')) add(a.href, 'link', { text: (a.textContent || a.title || '').trim().slice(0, 120) });
  }
  return out;
}

// First bytes of a URL (with the browser's cookies): its type and full size, without downloading it.
async function probeUrl(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'include', signal: ctrl.signal });
    const ctype = r.headers.get('content-type') || '';
    const size = Number((r.headers.get('content-range') || '').split('/')[1]) || (r.status === 200 ? Number(r.headers.get('content-length')) : 0) || 0;
    ctrl.abort();
    return r.ok ? { ctype, size } : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

// The page decides which URLs the scraper finds, and probing sends your cookies with the page's Referer/Origin,
// so a page must not be able to aim those requests anywhere it likes.
// Loopback, private-network and link-local addresses, and intranet names (no dots, .local, .lan, …).
// (A public name that resolves to a private address isn't caught; the browser's own fetches have that gap too.)
function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (/(^|\.)(localhost|local|lan|internal|intranet|home\.arpa)$/.test(h)) return true;
  if (!h.includes('.') && !h.includes(':')) return true;                 // "nas", "router"
  const v4 = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);                         // URL() has already normalised 0x7f.1 etc.
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return h.includes(':') && (h === '::1' || h === '::' || /^f[cd]|^fe[89ab]|^::ffff:/.test(h));
}

// The site a host belongs to: its last two labels, or three under country-code ones like co.uk / com.au.
// An approximation of the public-suffix list, enough to tell the page's own links from links elsewhere.
function siteOf(host) {
  if (/^[\d.]+$|:/.test(host)) return host;
  const p = host.split('.');
  const n = p.length > 2 && p.at(-1).length === 2 && p.at(-2).length <= 3 ? 3 : 2;
  return p.slice(-n).join('.');
}

async function addScraped(tabId, c) {
  if (c.offsite) {
    // A link to another site: listed from its name alone, without sending it any request until you download it.
    if (classify(c.url, '') !== 'file') return;
    return addMedia(tabId, { url: c.url, kind: 'file', extra: { from: 'page', title: c.text } });
  }
  const probe = await probeUrl(c.url);
  if (probe && /^text\/html/i.test(probe.ctype)) return;          // a link to a web page, not a file
  const ctype = probe?.ctype || c.type || '';
  let kind = classify(c.url, ctype);
  if (!kind && c.how === 'tag') kind = 'file';                     // a <video> source is a video even if the server says little
  if (!kind || (kind === 'file' && !probe && c.how === 'link')) return;
  await addMedia(tabId, {
    url: c.url, ctype: ctype || (c.audio ? 'audio/mpeg' : ''), total: probe?.size || 0, kind,
    extra: { from: 'page', thumbnail: c.poster, duration: c.duration, title: c.text },
  });
}

const scraping = new Map(); // tabId -> running scan
function scrape(tabId) {
  if (scraping.has(tabId)) return scraping.get(tabId);
  const run = (async () => {
    let frames;
    try { frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: scanPage }); } catch { return; } // chrome:// pages etc.
    const t = await getTab(tabId);
    const found = new Map();
    for (const f of frames || []) for (const c of f.result || []) if (!found.has(c.url)) found.set(c.url, c);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    let pageHost = '';
    try { pageHost = new URL(tab?.url).hostname; } catch { return; }
    // Private addresses only from a page that is itself on one (your NAS, a local test server).
    const reachable = c => !isPrivateHost(new URL(c.url).hostname) || isPrivateHost(pageHost);
    const fresh = [...found.values()].filter(c => !t.items.some(i => i.url === c.url) && !t.children.has(c.url) && reachable(c)).slice(0, 40);
    if (!fresh.length) return;
    // <video> sources are what the page plays anyway; plain links to other sites aren't probed (see addScraped).
    for (const c of fresh) if (c.how === 'link' && siteOf(new URL(c.url).hostname) !== siteOf(pageHost)) c.offsite = true;
    // Probe a few URLs at a time so media-heavy pages don't trip host rate limits.
    const addAll = async () => {
      let next = 0;
      const worker = async () => {
        while (next < fresh.length) await addScraped(tabId, fresh[next++]).catch(() => {});
      };
      await Promise.all(Array.from({ length: Math.min(5, fresh.length) }, worker));
    };
    // Only the hosts that get probed; a rule with no hosts would cover every request the extension makes.
    const probed = [...new Set(fresh.filter(c => !c.offsite).map(c => new URL(c.url).hostname))];
    await (probed.length ? withHeaders(tab.url, probed, addAll) : addAll());
  })().catch(() => {}).finally(() => scraping.delete(tabId));
  scraping.set(tabId, run);
  return run;
}

// ---------- network detection ----------
function header(details, name) {
  return details.responseHeaders?.find(h => h.name.toLowerCase() === name)?.value || '';
}

// Pieces of a stream, not whole videos: numbered segments/fragments/chunks.
const FRAGMENT_PATH = /(^|[/_.-])(seg|segment|frag|fragment|chunk)[-_]?\d+[^/]*$|\/range\/\d+-\d+/i;
// Query parameters that ask for one byte range of a file; without them the same URL is the whole file.
const RANGE_PARAMS = ['range', 'bytestart', 'byteend', 'bytes'];
// Content types servers use when they don't say what it is.
const GENERIC_TYPE = /^(application\/(octet-stream|binary|force-download)|binary\/octet-stream|text\/plain|)$/;
// Content types that are never downloadable media, even if the URL ends in .mp4 / .m3u8.
const NON_MEDIA_TYPE = /^(text\/(html|css|javascript)|application\/(json|javascript|xhtml\+xml)|image\/)/;

function classify(url, ctype) {
  const ct = ctype.toLowerCase().split(';')[0].trim();
  if (ct && NON_MEDIA_TYPE.test(ct)) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  const path = u.pathname;
  if (/mpegurl/.test(ct) || /\.m3u8$/i.test(path)) return 'hls';
  if (/dash\+xml/.test(ct) || /\.mpd$/i.test(path)) return 'dash';
  // The real type hidden in the query (…/play?file=index.m3u8) behind a generic content type.
  if (GENERIC_TYPE.test(ct) && /\.m3u8(\W|$)/i.test(u.search)) return 'hls';
  if (GENERIC_TYPE.test(ct) && /\.mpd(\W|$)/i.test(u.search)) return 'dash';
  if (SEGMENT_EXT.test(path) || ct === 'video/mp2t' || ct === 'video/iso.segment') return null;
  if (FRAGMENT_PATH.test(path)) return null;
  if ([...u.searchParams.keys()].some(k => /^(sq|segment|seg|frag|fragment)$/i.test(k))) return null;
  if (ct.startsWith('video/') || ct.startsWith('audio/') || MEDIA_EXT.test(path)) return 'file';
  if (GENERIC_TYPE.test(ct) && MEDIA_EXT.test(u.search.replace(/[?&]/g, '/'))) return 'file';
  return null;
}

// The whole-file URL behind a byte-range request (Facebook-style bytestart/byteend, ?range=…).
function wholeFileUrl(url) {
  try {
    const u = new URL(url);
    let changed = false;
    for (const k of RANGE_PARAMS) if (u.searchParams.has(k)) { u.searchParams.delete(k); changed = true; }
    return changed ? u.href : url;
  } catch { return url; }
}

function extFor(url, ctype) {
  const m = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i);
  if (m && MEDIA_EXT.test('.' + m[1])) return m[1].toLowerCase();
  return CTYPE_EXT[ctype.toLowerCase().split(';')[0].trim()] || 'mp4';
}

function urlBase(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '').replace(/\.[a-z0-9]{2,5}$/i, '');
  } catch { return ''; }
}

// Requests a site's own service worker makes have no tab; credit them to the one tab showing that site.
async function tabForRequest(details) {
  if (details.tabId >= 0) return details.tabId;
  if (!/^https?:/.test(details.initiator || '')) return -1;  // our own fetches, other extensions, the browser
  const onSite = (await chrome.tabs.query({}).catch(() => [])).filter(t => { try { return new URL(t.url).origin === details.initiator; } catch { return false; } });
  return onSite.length === 1 ? onSite[0].id : -1;
}

chrome.webRequest.onResponseStarted.addListener(async details => {
  if (details.statusCode < 200 || details.statusCode > 299) return;
  if (!/^https?:/.test(details.url)) return;
  const host = new URL(details.url).hostname;
  // YouTube's player streams fragments; its page entry (via yt-dlp) covers it instead.
  if (host.endsWith('googlevideo.com') || host.endsWith('youtube.com')) return;

  const ctype = header(details, 'content-type');
  const kind = classify(details.url, ctype);
  if (!kind) return;
  // A byte-range piece of a file: list the whole file once instead of every piece.
  const url = kind === 'file' ? wholeFileUrl(details.url) : details.url;
  const piece = url !== details.url;
  // Content-Range "bytes 0-1/12345" carries the full size when the player uses Range requests.
  const total = Number(header(details, 'content-range').split('/')[1]) || (piece ? 0 : Number(header(details, 'content-length'))) || 0;
  if (kind === 'file' && total && total < MIN_FILE_BYTES) return;
  const tabId = await tabForRequest(details);
  if (tabId < 0) return;
  await addMedia(tabId, { url, ctype, total, kind, extra: { from: 'network' } }).catch(() => {});
}, { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'main_frame', 'sub_frame'] },
   ['responseHeaders']);

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const r = await fetch(url, { credentials: 'include', signal: ctrl.signal });
    return { ok: r.ok, status: r.status, url: r.url, text: r.ok ? await r.text() : '' };
  } finally { clearTimeout(timer); }
}

// Adds a file or stream found by the network watcher or the page scraper.
async function addMedia(tabId, { url, ctype = '', total = 0, kind, extra = {} }) {
  kind ??= classify(url, ctype);
  if (!kind) return;
  if (kind === 'file' && total && total < MIN_FILE_BYTES) return;

  const t = await getTab(tabId);
  if (t.items.some(i => i.url === url) || t.children.has(url)) return;

  const host = new URL(url).hostname;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const item = {
    id: crypto.randomUUID(), kind, url, ctype, size: total,
    ext: kind === 'file' ? extFor(url, ctype) : null,
    pageUrl: tab?.url || '', title: tab?.title || urlBase(url) || host,
    site: hostOf(tab?.url || url) || host,
    found: Date.now(),
  };
  for (const [k, v] of Object.entries(extra)) if (v) item[k] = v; // poster, duration, link text…

  if (kind === 'hls') {
    // Read with the page's headers: strict hosts refuse the playlist otherwise.
    const ok = await withHeaders(item.pageUrl, [host], async () => {
      const r = await fetchText(url).catch(() => null);
      if (!r?.ok) return true;                     // couldn't read it now: list it anyway, the download will try again
      let pl;
      try { pl = parsePlaylist(r.text, r.url); } catch { return false; } // not a playlist after all
      if (pl.iframesOnly) return false;           // a keyframe index for scrubbing, not a stream
      let media = pl;
      if (pl.master) {
        item.variants = pl.variants;
        item.children = [...pl.variants.map(v => v.url), ...pl.audio.map(a => a.url)];
        // Encryption is declared in the quality playlists, so look at one of them.
        const v = pl.variants[0];
        if (v) {
          const vr = await withHeaders(item.pageUrl, [new URL(v.url).hostname], () => fetchText(v.url)).catch(() => null);
          if (vr?.ok) { try { media = parsePlaylist(vr.text, vr.url); } catch { /* keep the master's info */ } }
        }
      }
      item.duration = media.duration || undefined;
      item.live = media.live && !media.master;
      item.encryption = media.encryption === 'none' ? pl.encryption : media.encryption; // 'none' | 'aes-128' | 'drm'
      item.encrypted = item.encryption === 'drm';
      return true;
    });
    if (!ok) return;
  }
  if (kind === 'dash') {
    // <ContentProtection> in a DASH manifest means Widevine / PlayReady DRM.
    const r = await withHeaders(item.pageUrl, [host], () => fetchText(url)).catch(() => null);
    if (r?.ok && /<(\w+:)?ContentProtection\b/i.test(r.text)) Object.assign(item, { encryption: 'drm', encrypted: true });
  }

  // The tab may have moved on while we were reading the stream (in-page navigation replaces its list):
  // add to the current list if it's still the same site, otherwise drop it.
  const cur = await getTab(tabId);
  if (cur !== t) {
    const origin = u => { try { return new URL(u).origin; } catch { return '?'; } };
    if (origin(cur.page) !== origin(item.pageUrl)) return;
  }
  if (cur.items.some(i => i.url === url) || cur.children.has(url)) return; // a parallel event got here first
  if (item.children) {
    for (const c of item.children) cur.children.add(c);
    cur.items = cur.items.filter(i => !cur.children.has(i.url)); // drop variants seen before the master
    delete item.children;
  }
  cur.items.push(item);
  await saveTab(tabId);
}

// ---------- browser cookies for yt-dlp ----------
// The cookie store the tab uses (normal or incognito), so an incognito tab never sends normal-profile cookies.
async function cookieStoreFor(tabId) {
  if (tabId == null || tabId < 0) return undefined;
  const stores = await chrome.cookies.getAllCookieStores().catch(() => []);
  return stores.find(s => s.tabIds.includes(tabId))?.id;
}

// Exactly the cookies Chrome itself would send to these URLs (Chrome applies its own public-suffix rules,
// so sites like zdf.de, nrk.no or bbc.co.uk all work). YouTube only if switched on in Settings.
async function cookiesFor(urls, tabId) {
  if (!prefs.settings.ytdlpCookies) return undefined;
  const storeId = await cookieStoreFor(tabId);
  const seen = new Map();
  for (const url of new Set(urls)) {
    if (!/^https?:/.test(url || '')) continue;
    if (isYouTube(url) && !prefs.settings.ytCookies) continue;
    for (const c of await chrome.cookies.getAll({ url, ...(storeId ? { storeId } : {}) }).catch(() => [])) {
      seen.set(`${c.domain}|${c.path}|${c.name}`, { domain: c.domain, hostOnly: c.hostOnly, path: c.path, secure: c.secure,
        httpOnly: c.httpOnly, expirationDate: c.expirationDate, name: c.name, value: c.value });
    }
  }
  return seen.size ? [...seen.values()] : undefined;
}

// ---------- native helper ----------
function friendlyNativeError(e) {
  if (/not found/i.test(e || '')) return `yt-dlp helper not installed — run native\\install.ps1 from a normal PowerShell window. (${e})`;
  if (/forbidden/i.test(e || '')) return `yt-dlp helper refused this extension's ID — re-run native\\install.ps1. (${e})`;
  return e || 'yt-dlp helper stopped unexpectedly';
}

// YouTube changes often; most "suddenly broken" errors are fixed by a newer yt-dlp.
function ytdlpError(err, url) {
  const e = String(err || 'yt-dlp failed');
  if (isYouTube(url) && /Sign in to confirm|nsig|n challenge|Unable to extract|Requested format is not available|HTTP Error 403|player response|Precondition/i.test(e)) {
    return `${e} — yt-dlp may be out of date: update it, then try again.`; // the panel adds an "Update yt-dlp" link
  }
  return e;
}

// One request, one reply (info / version / reveal). With `track` (a Set), a stop() is kept in it while the
// request runs: calling it closes the connection, and the helper then ends what it started.
function nativeOnce(msg, timeoutMs = 90_000, track = null) {
  return new Promise(resolve => {
    let port;
    try { port = chrome.runtime.connectNative(HOST); } catch (e) { return resolve({ ok: false, error: friendlyNativeError(e.message) }); }
    let settled = false;
    const stop = () => finish({ ok: false, stopped: true, error: 'Stopped' });
    const finish = v => {
      if (settled) return;
      settled = true; clearTimeout(timer); track?.delete(stop);
      try { port.disconnect(); } catch { /* gone */ }
      resolve(v);
    };
    track?.add(stop);
    const timer = setTimeout(() => finish({ ok: false, error: 'yt-dlp took too long to answer' }), timeoutMs);
    port.onMessage.addListener(m => finish(m));
    port.onDisconnect.addListener(() => finish({ ok: false, error: friendlyNativeError(chrome.runtime.lastError?.message) }));
    try { port.postMessage(msg); } catch (e) { finish({ ok: false, error: friendlyNativeError(e.message) }); }
    if (msg.action === 'reveal') setTimeout(() => finish({ ok: true }), 3000);
  });
}

// ---------- jobs ----------
// jobId -> {id, itemId, tabId, title, url, pageUrl, saveAs, last, rules[], cancel(), fallback?, warning?}
const jobs = new Map();
const ended = job => job.last.state === 'done' || job.last.state === 'error';

function emit(job, patch) {
  if (ended(job)) return;  // already finished; late or duplicate messages change nothing
  job.last = { ...job.last, ...patch };
  chrome.runtime.sendMessage({
    type: 'job', jobId: job.id, itemId: job.itemId, tabId: job.tabId, title: job.title, url: job.url, ...job.last,
  }).catch(() => {}); // panel may be closed
  if (ended(job)) {
    job.rules.splice(0).forEach(dropRule);
    if (job.last.state === 'done') addHistory(job, job.last);
    setTimeout(() => jobs.delete(job.id), 5 * 60_000);
    setTimeout(pump, 0); // a slot is free: start the next queued download
  }
}

// Writes to the history one at a time, so two downloads finishing together both get recorded.
let historyChain = Promise.resolve();
function addHistory(job, patch) {
  historyChain = historyChain.then(async () => {
    await prefsReady;
    if (prefs.settings.saveHistory === false) return;
    const { history = [] } = await chrome.storage.local.get('history');
    history.unshift({ title: job.title, url: job.url, file: patch.file || '', downloadId: patch.downloadId ?? null, time: Date.now() });
    await chrome.storage.local.set({ history: history.slice(0, 200) });
  }).catch(() => {});
}

// A name Windows and Chrome both accept: no reserved characters or device names, no invisible
// characters, no leading/trailing dots or spaces, and never cut in the middle of a character.
function safeName(s) {
  let n = String(s || '').normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff0-\uffff]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
  // At most 100 characters and 150 UTF-16 units (what Windows counts; an emoji is two), never half a character.
  let fit = '';
  for (const ch of Array.from(n).slice(0, 100)) { if (fit.length + ch.length > 150) break; fit += ch; }
  n = fit.replace(/^[\s.~]+|[\s.]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)$/i.test(n)) n = `_${n}`;
  return n || 'video';
}

function newJob(item, tabId, name, saveAs, id = crypto.randomUUID()) {
  const job = {
    id, itemId: item.id, tabId, title: name || item.title, url: item.url, pageUrl: item.pageUrl || '',
    saveAs: !!saveAs, last: { state: 'starting', text: 'Starting…' }, rules: [], cancel: () => {},
  };
  jobs.set(job.id, job);
  return job;
}

const metaOf = job => ({ itemId: job.itemId, tabId: job.tabId, title: job.title, url: job.url, pageUrl: job.pageUrl, saveAs: job.saveAs, rules: job.rules });

// The offscreen page sends `meta` with every message, so a job survives this worker being restarted.
function jobFor(msg) {
  let job = jobs.get(msg.jobId);
  if (!job && msg.meta) {
    const m = msg.meta;
    job = {
      id: msg.jobId, itemId: m.itemId, tabId: m.tabId, title: m.title, url: m.url, pageUrl: m.pageUrl, saveAs: !!m.saveAs,
      last: { state: 'running' }, rules: [...(m.rules || [])],
      cancel: () => sendToOffscreen({ type: 'cancel', jobId: msg.jobId }),
    };
    jobs.set(job.id, job);
    orphans.delete(job.id); // a live job again: counted through `jobs` from now on
  }
  return job;
}

// ---------- the offscreen page ----------
let offscreenCreating = null;
let offscreenStarting = 0;
let offscreenIdleTimer = null;

function scheduleOffscreenClose() {
  clearTimeout(offscreenIdleTimer);
  offscreenIdleTimer = setTimeout(async () => {
    offscreenIdleTimer = null;
    if (offscreenCreating || offscreenStarting > 0) return;
    const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).catch(() => []);
    if (!open.length) return;
    const st = await sendToOffscreen({ type: 'status' }).catch(() => null);
    if (st && !st.jobs?.length && !st.blobs && !offscreenCreating && offscreenStarting === 0) {
      await chrome.offscreen.closeDocument().catch(() => {});
    }
  }, 30_000);
}

async function ensureOffscreen() {
  const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).catch(() => []);
  if (open.length) return;
  offscreenCreating ??= chrome.offscreen.createDocument({
    url: 'offscreen.html', reasons: ['BLOBS'],
    justification: 'Assemble HLS segments into one file for download',
  }).catch(e => { if (!/single offscreen/i.test(e.message)) throw e; }).finally(() => { offscreenCreating = null; });
  await offscreenCreating;
}

// Messages to the offscreen page. A start message is retried until the page answers (a page that was just
// created may not be listening yet).
async function sendToOffscreen(msg, { start = false } = {}) {
  if (start) {
    clearTimeout(offscreenIdleTimer);
    offscreenIdleTimer = null;
    offscreenStarting++;
  }
  try {
    if (start) await ensureOffscreen();
    for (let i = 0; i < (start ? 25 : 1); i++) {
      const r = await chrome.runtime.sendMessage({ target: 'offscreen', ...msg }).catch(() => undefined);
      if (r !== undefined) return r;
      if (start) await new Promise(res => setTimeout(res, 200));
    }
    if (start) throw new Error('The download helper page didn’t start — please try again');
    return undefined;
  } finally {
    if (start) offscreenStarting--;
  }
}
const revokeBlob = blobUrl => sendToOffscreen({ type: 'revoke', blobUrl }).finally(scheduleOffscreenClose);

// ---------- Chrome's own downloader ----------
// Your cookies apply, any size. Network drops are resumed (up to 6 times, waiting longer each time).
// If the server refuses it, `fallback` fetches it from the extension instead, with the page's headers.
const REFUSED = /^SERVER_(FORBIDDEN|UNAUTHORIZED|BAD_CONTENT|FAILED)$/;

async function chromeDownload(url, filename, saveAs) {
  try {
    return await chrome.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs });
  } catch (e) {
    if (!/filename/i.test(e.message)) throw e;
    const ext = filename.match(/\.[a-z0-9]{1,5}$/i)?.[0] || '';
    return chrome.downloads.download({ url, filename: `video-${Date.now()}${ext}`, conflictAction: 'uniquify', saveAs });
  }
}

function watchBrowserDownload(job, id, isBlob, blobUrl, fallback) {
  job.cancel = () => chrome.downloads.cancel(id).catch(() => {});

  let resumes = 0, resumeAt = 0, busy = false, over = false;
  const finish = () => {
    over = true;
    clearInterval(poll);
    chrome.storage.session.remove(`dl:${id}`).catch(() => {});
    if (isBlob && blobUrl) revokeBlob(blobUrl);
  };
  const poll = setInterval(async () => {
    if (busy || over) return;
    busy = true;
    try {
      const [d] = await chrome.downloads.search({ id }).catch(() => []);
      if (!d) { finish(); return emit(job, { state: 'error', text: 'The download was removed from Chrome’s list' }); }
      if (d.state === 'in_progress') {
        resumeAt = 0;
        const pct = d.totalBytes > 0 ? (d.bytesReceived / d.totalBytes) * 100 : 0;
        return emit(job, { state: 'running', percent: pct, text: d.totalBytes > 0 ? '' : `${(d.bytesReceived / 1e6).toFixed(1)} MB` });
      }
      if (d.state === 'complete') {
        finish();
        if (job.afterSave) return job.afterSave(d, id);
        return emit(job, { state: 'done', percent: 100, file: d.filename, downloadId: id, text: 'Done', warning: job.warning || '' });
      }
      // interrupted
      if (!isBlob && /^NETWORK_/.test(d.error || '') && d.canResume && resumes < 6) {
        if (!resumeAt) {
          resumeAt = Date.now() + 2000 * 2 ** resumes;
          return emit(job, { state: 'running', text: `Connection dropped — resuming in ${2 * 2 ** resumes} s` });
        }
        if (Date.now() >= resumeAt) { resumeAt = 0; resumes++; await chrome.downloads.resume(id).catch(() => {}); }
        return;
      }
      finish();
      if (fallback && REFUSED.test(d.error || '')) { chrome.downloads.erase({ id }).catch(() => {}); return fallback(); }
      emit(job, { state: 'error', text: d.error === 'USER_CANCELED' ? 'Cancelled' : `Failed (${d.error})` });
    } finally {
      busy = false;
    }
  }, 700);
}

async function runBrowserDownload(job, url, filename, saveAs, fallback) {
  const isBlob = url.startsWith('blob:');
  let id;
  try {
    id = await chromeDownload(url, subfolderPath() + filename, saveAs); // the Settings subfolder is added here, once
  } catch (e) {
    if (isBlob) revokeBlob(url);
    throw e;
  }
  // Remembered so a restarted worker can still finish the bookkeeping (see downloads.onChanged and queueReady below).
  await chrome.storage.session.set({ [`dl:${id}`]: {
    jobId: job.id, itemId: job.itemId, tabId: job.tabId, title: job.title, url: job.url, blobUrl: isBlob ? url : null,
    remux: !!job.afterSave, warning: job.warning || '',
  } }).catch(() => {});
  emit(job, { state: 'running', text: 'Downloading…', percent: 0 });
  watchBrowserDownload(job, id, isBlob, isBlob ? url : null, fallback);
}

// Downloads that finish while no live job watches them (the worker was restarted meanwhile).
chrome.downloads.onChanged.addListener(async delta => {
  const state = delta.state?.current;
  if (!state || state === 'in_progress') return;
  const key = `dl:${delta.id}`;
  const rec = (await chrome.storage.session.get(key).catch(() => ({})))[key];
  if (!rec || jobs.has(rec.jobId)) return;            // the live job's own poll handles it
  await chrome.storage.session.remove(key).catch(() => {});
  orphans.delete(rec.jobId);
  setTimeout(pump, 0);                                 // its slot is free (a remux below takes one again as a live job)
  if (rec.blobUrl) revokeBlob(rec.blobUrl);
  if (state === 'complete') {
    const [d] = await chrome.downloads.search({ id: delta.id }).catch(() => []);
    if (rec.remux && d) {
      // The .ts -> .mp4 step was planned before the restart: pick the job up again and do it now.
      const job = {
        id: rec.jobId, itemId: rec.itemId, tabId: rec.tabId, title: rec.title, url: rec.url, pageUrl: '', saveAs: false,
        last: { state: 'running' }, rules: [], warning: rec.warning || '', cancel: () => {},
      };
      jobs.set(job.id, job);
      return remuxTs(job, d, delta.id);
    }
    addHistory({ title: rec.title, url: rec.url }, { file: d?.filename, downloadId: delta.id });
    chrome.runtime.sendMessage({
      type: 'job', jobId: rec.jobId, itemId: rec.itemId, tabId: rec.tabId, title: rec.title, url: rec.url,
      state: 'done', percent: 100, file: d?.filename, downloadId: delta.id, warning: rec.warning || '',
    }).catch(() => {});
  } else {
    // Interrupted with nobody left to resume it: say so, or an open panel keeps showing "Downloading…".
    const error = delta.error?.current;
    chrome.runtime.sendMessage({
      type: 'job', jobId: rec.jobId, itemId: rec.itemId, tabId: rec.tabId, title: rec.title, url: rec.url,
      state: 'error', text: error === 'USER_CANCELED' ? 'Cancelled' : `Failed (${error || 'interrupted'})`,
    }).catch(() => {});
  }
});

// ---------- offscreen downloads (HLS, refused files) ----------
async function runOffscreen(job, item, msg, saveAs, hosts) {
  const rule = await refererRule(item.pageUrl, hosts, 2);
  if (rule) job.rules.push(rule);
  job.saveAs = !!saveAs;
  job.cancel = () => sendToOffscreen({ type: 'cancel', jobId: job.id });
  emit(job, { state: 'running', percent: 0, text: msg.type === 'file' ? 'Retrying with the page’s Referer…' : 'Starting…' });
  await sendToOffscreen({ jobId: job.id, meta: metaOf(job), ...msg }, { start: true });
}

// ---------- yt-dlp ----------
// Subtitles / cover art / SponsorBlock / subfolder from Settings, plus an optional section (only part of the
// video) and whether it's a whole playlist.
const ytdlpOptions = (section, playlist = false) => {
  const s = prefs.settings;
  return {
    subs: !!s.subs, subLangs: s.subLangs || 'en.*', thumbnail: !!s.thumbnail, sponsorblock: !!s.sponsorblock,
    subfolder: s.subfolder || '', section: section || undefined, playlist,
  };
};

// The Settings subfolder as a path for Chrome's downloader ("Videos/Courses/"), made safe part by part.
function subfolderPath() {
  const parts = String(prefs.settings.subfolder || '').split(/[\\/]+/).map(p => p.trim()).filter(p => p && p !== '.' && p !== '..').slice(0, 3).map(safeName);
  return parts.length ? parts.join('/') + '/' : '';
}

function runYtdlp(job, url, format, name, referer, cookies, options = ytdlpOptions()) {
  let port;
  try { port = chrome.runtime.connectNative(HOST); } catch (e) { return emit(job, { state: 'error', text: friendlyNativeError(e.message) }); }
  job.cancel = () => { try { port.postMessage({ action: 'cancel' }); } catch { /* already gone */ } };
  emit(job, { state: 'running', percent: 0, text: 'Starting yt-dlp…' });
  let phase = null, lastIndex = 0;
  port.onMessage.addListener(m => {
    if (m.type === 'progress') {
      const many = m.count > 1 && m.index >= 1;              // a playlist: show which video and the overall share
      if (many && m.index !== lastIndex) { lastIndex = m.index; phase = null; }
      const step = format.kind !== 'audio' && phase && m.phase !== phase ? ' (audio)' : '';
      if (!phase) phase = m.phase;
      const percent = many ? ((m.index - 1) + (m.percent || 0) / 100) / m.count * 100 : m.percent;
      const parts = [many ? `video ${m.index} of ${m.count}` : '', m.speed, m.eta && m.eta !== 'N/A' ? `${m.eta} left` : ''];
      emit(job, { state: 'running', percent, text: parts.filter(s => s && s !== 'N/A').join(' · ') + step });
    } else if (m.type === 'status') {
      emit(job, { state: 'running', percent: lastIndex ? job.last.percent : 100, text: m.text });
    } else if (m.type === 'done') {
      emit(job, m.ok ? { state: 'done', percent: 100, file: m.file, text: 'Done', warning: m.warning || '' } : { state: 'error', text: m.cancelled ? 'Cancelled' : ytdlpError(m.error, url) });
      try { port.disconnect(); } catch { /* gone */ }
    }
  });
  port.onDisconnect.addListener(() => {
    if (!ended(job)) emit(job, { state: 'error', text: friendlyNativeError(chrome.runtime.lastError?.message) });
  });
  try { port.postMessage({ action: 'download', url, format, name, referer, cookies, options }); } catch (e) { emit(job, { state: 'error', text: friendlyNativeError(e.message) }); }
}

// A stream or file handed to yt-dlp (it sends the page's Referer, Origin and cookies, decrypts AES-128 and
// merges separate audio).
async function runYtdlpFor(job, item, url, height = 0, section) {
  // Audio files are kept as they are (no FLAC/WAV -> MP3); video follows the preferred container in Settings.
  const audio = /^(mp3|m4a|aac|ogg|oga|opus|flac|wav)$/.test(item.ext || '');
  const format = audio ? { kind: 'audio', container: 'keep' } : { kind: 'video', container: prefs.settings.container === 'webm' ? 'webm' : 'mp4', height };
  runYtdlp(job, url, format, job.title, item.pageUrl, await cookiesFor([url, item.pageUrl], job.tabId), ytdlpOptions(section));
}

// After an HLS stream is saved as .ts: copy it into a seekable .mp4 with the helper, then remove the .ts.
// If the helper isn't there (or fails), the .ts is kept and the card says why.
async function remuxTs(job, d, id) {
  // Saved via Save As (possibly outside Downloads or under a custom name): leave the file as the user saved it.
  if (job.saveAs || !/\.ts$/i.test(d.filename || '')) {
    return emit(job, { state: 'done', percent: 100, file: d.filename, downloadId: id, text: 'Done', warning: job.warning || '' });
  }
  emit(job, { state: 'running', percent: 100, text: 'Converting to MP4…' });
  // A live connection (not a one-shot request) so Cancel can stop ffmpeg; the helper then removes the half-written .mp4.
  const r = await new Promise(resolve => {
    let port;
    try { port = chrome.runtime.connectNative(HOST); } catch (e) { return resolve({ ok: false, error: friendlyNativeError(e.message) }); }
    let settled = false;
    const finish = v => { if (settled) return; settled = true; try { port.disconnect(); } catch { /* gone */ } resolve(v); };
    job.cancel = () => { try { port.postMessage({ action: 'cancel' }); } catch { finish({ ok: false, cancelled: true }); } };
    port.onMessage.addListener(m => { if (m.type === 'remux') finish(m); });
    port.onDisconnect.addListener(() => finish({ ok: false, error: friendlyNativeError(chrome.runtime.lastError?.message) }));
    try { port.postMessage({ action: 'remux', path: d.filename }); } catch (e) { finish({ ok: false, error: friendlyNativeError(e.message) }); }
  });
  if (r?.ok && r.file) {
    await chrome.downloads.removeFile(id).catch(() => {});
    await chrome.downloads.erase({ id }).catch(() => {});
    return emit(job, { state: 'done', percent: 100, file: r.file, downloadId: null, text: 'Done', warning: job.warning || '' });
  }
  const why = r?.cancelled ? 'conversion cancelled'
    : /not installed|not found/i.test(r?.error || '') ? 'the helper isn’t installed' : (r?.error || 'conversion failed');
  emit(job, { state: 'done', percent: 100, file: d.filename, downloadId: id, text: 'Done', warning: [job.warning, `kept as .ts (${why})`].filter(Boolean).join(' · ') });
}

// ---------- queue ----------
// Only a few downloads run at once (Settings, default 3); the rest wait as "Queued" and start by themselves.
// Too many at once saturates the disk and CPU and trips sites' rate limits.
// The queue is kept in storage.session too (with a copy of each entry), so it survives this worker being stopped.
const queue = []; // [{job, run, spec}]
const isActive = j => !ended(j) && j.last.state !== 'queued';
// Downloads from before a restart that no live job watches yet (Chrome downloads, offscreen jobs): they still
// take a slot. Offscreen jobs become live jobs again with their next heartbeat.
const orphans = new Set(); // jobIds
const activeCount = () => {
  let n = 0;
  for (const j of jobs.values()) if (isActive(j)) n++;
  for (const id of orphans) if (!jobs.has(id)) n++;
  return n;
};
const maxActive = () => Math.max(1, Math.min(5, Number(prefs.settings.maxActive) || 3));

let queueSaving = Promise.resolve();
function saveQueue() {
  const specs = queue.map(q => q.spec);
  queueSaving = queueSaving.then(() => chrome.storage.session.set({ queue: specs })).catch(() => {});
}

let queueRestored = false, pumping = false;
function pump() {
  if (pumping || !queueRestored) return;
  pumping = true;
  try {
    let changed = false;
    while (queue.length && activeCount() < maxActive()) {
      const { job, run } = queue.shift();
      changed = true;
      if (ended(job)) continue;
      emit(job, { state: 'starting', text: 'Starting…' });
      run();
    }
    if (changed) saveQueue();
  } finally { pumping = false; }
}

function enqueue(job, run, spec) {
  emit(job, { state: 'queued', text: 'Queued — starts when another download finishes', percent: 0 });
  job.cancel = () => {
    const i = queue.findIndex(q => q.job === job);
    if (i >= 0) { queue.splice(i, 1); saveQueue(); }
    emit(job, { state: 'error', text: 'Cancelled' });
  };
  queue.push({ job, run, spec });
  saveQueue();
}

const queueReady = (async () => {
  try {
    await prefsReady;
    const all = await chrome.storage.session.get(null).catch(() => ({}));
    for (const [k, rec] of Object.entries(all)) {
      if (!k.startsWith('dl:') || !rec?.jobId || jobs.has(rec.jobId)) continue;
      const dlId = Number(k.slice(3));
      const [d] = await chrome.downloads.search({ id: dlId }).catch(() => []);
      if (d?.state === 'in_progress') {
        // Rehydrate into a live job so progress, Cancel, auto-resume and post-save remux keep working.
        const pct = d.totalBytes > 0 ? (d.bytesReceived / d.totalBytes) * 100 : 0;
        const job = {
          id: rec.jobId, itemId: rec.itemId, tabId: rec.tabId, title: rec.title, url: rec.url, pageUrl: '',
          saveAs: false, last: { state: 'running', percent: pct, text: d.totalBytes > 0 ? '' : `${(d.bytesReceived / 1e6).toFixed(1)} MB` },
          rules: [], warning: rec.warning || '', cancel: () => {},
        };
        if (rec.remux) job.afterSave = (dl, id) => remuxTs(job, dl, id);
        jobs.set(job.id, job);
        watchBrowserDownload(job, dlId, !!rec.blobUrl, rec.blobUrl || null, null);
      } else if (!d || d.state === 'interrupted') {
        chrome.storage.session.remove(k).catch(() => {});
        if (rec.blobUrl) revokeBlob(rec.blobUrl);
      }
    }
    if (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).then(c => c.length, () => 0)) {
      const st = await sendToOffscreen({ type: 'status' }).catch(() => null);
      for (const id of st?.jobs || []) if (!jobs.has(id)) orphans.add(id);
      if (st && !st.jobs?.length && !st.blobs) scheduleOffscreenClose();
    }
    for (const spec of all.queue || []) {
      if (!spec?.item || jobs.has(spec.jobId)) continue;
      // Same job id as before, so an open panel keeps showing it on the same card.
      const job = newJob(spec.item, spec.tabId, spec.opts.base, spec.opts.saveAs, spec.jobId);
      enqueue(job, () => runDownload(job, spec.item, spec.opts).catch(e => emit(job, { state: 'error', text: e.message })), spec);
    }
  } catch { /* start with an empty queue */ }
  queueRestored = true;
  pump();
})();

async function startDownload({ tabId, itemId, choice = {}, name, saveAs, engine, section }) {
  await prefsReady;
  await queueReady;
  const item = (await getTab(tabId)).items.find(i => i.id === itemId);
  if (!item) throw new Error('This entry is gone — reopen the panel');
  if (item.encrypted) throw new Error('DRM-protected — this stream can’t be downloaded');
  const base = safeName(name || item.title);
  const opts = { choice, base, saveAs, engine, section };
  const job = newJob(item, tabId, base, saveAs);
  const run = () => runDownload(job, item, opts).catch(e => emit(job, { state: 'error', text: e.message }));
  if (queue.length || activeCount() >= maxActive()) enqueue(job, run, { jobId: job.id, tabId, item, opts });
  else run();
  return job.id;
}

async function runDownload(job, item, { choice = {}, base, saveAs, engine, section }) {
  const tabId = job.tabId;
  const host = url => { try { return new URL(url).hostname; } catch { return ''; } };

  try {
    if (item.kind === 'ytdlp' || item.kind === 'dash') {
      runYtdlp(job, item.url, choice, base, item.kind === 'dash' ? item.pageUrl : undefined,
        await cookiesFor([item.url, item.pageUrl], tabId), ytdlpOptions(section, !!item.playlist));
    } else if (engine === 'ytdlp' || section) {
      // Sections can only be cut by yt-dlp. A quality whose sound is a separate stream must be fetched through
      // the master playlist, or the result would be silent.
      await runYtdlpFor(job, item, choice.separateAudio ? item.url : (choice.variantUrl || item.url), choice.height || 0, section);
    } else if (item.kind === 'hls' && choice.separateAudio) {
      // This quality has its sound in a separate stream; yt-dlp fetches both and merges them.
      await runYtdlpFor(job, item, item.url, choice.height || 0);
    } else if (item.kind === 'hls') {
      const playlistUrl = choice.variantUrl || item.url;
      // If the host refuses the browser from the very start, try once more with yt-dlp.
      job.fallback = () => { emit(job, { state: 'running', percent: 0, text: 'The host refused the browser — retrying with yt-dlp…' }); return runYtdlpFor(job, item, playlistUrl); };
      await runOffscreen(job, item, { type: 'hls', playlistUrl, filename: base }, saveAs, [host(playlistUrl)]);
    } else {
      const filename = `${base}.${item.ext || 'mp4'}`;
      await runBrowserDownload(job, item.url, filename, saveAs,
        () => runOffscreen(job, item, { type: 'file', url: item.url, filename }, saveAs, [host(item.url)]).catch(e => emit(job, { state: 'error', text: e.message })));
    }
  } catch (e) {
    emit(job, { state: 'error', text: e.message });
  }
}

// ---------- messages ----------
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target === 'offscreen') return;
  const respond = p => { p.then(reply, e => reply({ error: e.message })); return true; };

  switch (msg.type) {
    case 'list':
      return respond((async () => {
        await prefsReady;
        if (msg.url) {
          await onPage(msg.tabId, msg.url, msg.title).catch(() => {});
          if (modeFor(msg.url) === 'scraper') scrape(msg.tabId); // results arrive through storage changes
        }
        return { items: (await getTab(msg.tabId)).items, mode: modeFor(msg.url || ''), locked: isYouTube(msg.url || '') };
      })());
    case 'setMode': // Scraper / yt-dlp switch, remembered per site
      return respond((async () => {
        await prefsReady;
        const host = hostOf(msg.url);
        if (!host || isYouTube(msg.url)) return { mode: modeFor(msg.url) };
        prefs.siteModes = { ...prefs.siteModes, [host]: msg.mode === 'ytdlp' ? 'ytdlp' : 'scraper' };
        await chrome.storage.local.set({ siteModes: prefs.siteModes });
        await saveTab(msg.tabId);
        const target = ytdlpTarget(msg.url);
        if (msg.mode === 'ytdlp' && target) addYtdlpItem(msg.tabId, target, msg.title).catch(() => {});
        if (msg.mode !== 'ytdlp') scrape(msg.tabId);
        return { mode: modeFor(msg.url) };
      })());
    case 'remove':
      return respond((async () => {
        const t = await getTab(msg.tabId);
        t.items = t.items.filter(i => i.id !== msg.itemId);
        await saveTab(msg.tabId);
        return true;
      })());
    case 'clear':
      return respond((async () => {
        const t = await getTab(msg.tabId);
        t.items = []; t.children.clear();
        stopInfo(msg.tabId);
        await saveTab(msg.tabId);
        return true;
      })());
    case 'rescan':
      return respond(scrape(msg.tabId).then(() => true));
    case 'probe': // ask yt-dlp about this page without switching the site's mode
      return respond((async () => {
        const target = ytdlpTarget(msg.url);
        if (target) await addYtdlpItem(msg.tabId, target, msg.title);
        return true;
      })());
    case 'addUrl': // manually pasted video or playlist URL -> hand straight to yt-dlp
      return respond((async () => {
        await prefsReady;
        const raw = String(msg.url || '').trim();
        if (!/^https?:\/\/\S+$/i.test(raw)) throw new Error('Enter a valid http(s) URL');
        let u;
        try { u = new URL(raw); } catch { throw new Error('Enter a valid http(s) URL'); }
        const list = isYouTube(u.href) && (/^\/playlist\b/.test(u.pathname) || (!ytdlpPage(u.href) && u.searchParams.has('list'))) ? youtubePlaylist(u.href) : null;
        const target = list || ytdlpPage(u.href) || u.href;
        await addYtdlpItem(msg.tabId, target, '', { playlist: !!list });
        return true;
      })());
    case 'helperStatus':
      return respond(nativeOnce({ action: 'version' }, 20_000));
    case 'updateYtdlp':
      return respond(nativeOnce({ action: 'update' }, 5 * 60_000));
    case 'retryInfo':
      return respond((async () => {
        const t = await getTab(msg.tabId);
        const it = t.items.find(i => i.id === msg.itemId);
        if (it) { t.items = t.items.filter(i => i !== it); await saveTab(msg.tabId); await addYtdlpItem(msg.tabId, it.url, it.title, { playlist: !!it.playlist }); }
        return true;
      })());
    case 'download':
      return respond(startDownload(msg).then(jobId => ({ jobId })));
    case 'cancel':
      jobs.get(msg.jobId)?.cancel();
      reply(true);
      return;
    case 'jobs':
      return respond(queueReady.then(() => [...jobs.values()].map(j => ({
        jobId: j.id, itemId: j.itemId, tabId: j.tabId, title: j.title, url: j.url, ...j.last,
      }))));
    case 'previewRule':
      return respond(setPreviewRule(msg.pageUrl, msg.url).then(() => true));
    case 'reveal':
      return respond(nativeOnce({ action: 'reveal', path: msg.path }));

    // --- from the offscreen page (every message carries `meta`, see jobFor) ---
    case 'job-hosts':
      return respond((async () => {
        const job = jobFor(msg);
        const id = job?.rules[0];
        if (id && /^https?:/.test(job.pageUrl)) await updateRule(id, job.pageUrl, msg.hosts, 2);
        return true;
      })());
    case 'progress': {
      const job = jobFor(msg);
      if (!job || ended(job)) return;
      if (msg.total) {
        emit(job, { state: 'running', percent: (msg.done / msg.total) * 100, text: `${msg.done}/${msg.total} segments` + (msg.note ? ` · ${msg.note}` : '') });
      } else {
        const mb = `${(msg.bytes / 1e6).toFixed(1)} MB` + (msg.totalBytes ? ` of ${(msg.totalBytes / 1e6).toFixed(1)} MB` : '');
        emit(job, { state: 'running', percent: msg.totalBytes ? (msg.bytes / msg.totalBytes) * 100 : 0, text: mb + (msg.note ? ` · ${msg.note}` : '') });
      }
      return;
    }
    case 'blob-done': {
      const job = jobFor(msg);
      if (!job || ended(job)) { revokeBlob(msg.blobUrl); return; }
      job.rules.splice(0).forEach(dropRule);
      if (msg.skipped) job.warning = `${msg.skipped} segment${msg.skipped > 1 ? 's' : ''} couldn’t be fetched — brief glitch${msg.skipped > 1 ? 'es' : ''}`;
      if (msg.live) job.warning = [job.warning, 'live stream: saved what was available'].filter(Boolean).join(' · ');
      prefsReady.then(() => {
        if (ended(job)) { revokeBlob(msg.blobUrl); return; }
        if (/\.ts$/i.test(msg.filename) && prefs.settings.remuxTs && !job.saveAs) job.afterSave = (d, id) => remuxTs(job, d, id);
        runBrowserDownload(job, msg.blobUrl, msg.filename, job.saveAs).catch(e => emit(job, { state: 'error', text: `Couldn’t save the file (${e.message})` }));
      });
      return;
    }
    case 'job-error': {
      scheduleOffscreenClose();
      const job = jobFor(msg);
      if (!job || ended(job)) return;
      job.rules.splice(0).forEach(dropRule);
      const refused = /HTTP (401|403|429)\b/.test(msg.error);
      // Only when the host refused from the very first segment: then the browser route can't work at all.
      // Once part of it is downloaded, restarting from zero in yt-dlp would just hit the same limit.
      if (refused && job.fallback && !msg.progressed) {
        const f = job.fallback; job.fallback = null;
        f().catch(e => emit(job, { state: 'error', text: e.message }));
        return;
      }
      emit(job, { state: 'error', text: refused ? `${msg.error} Reload the page, play the video for a moment, and try again — or use “Download with yt-dlp” from the arrow menu.` : msg.error });
      return;
    }
  }
});

// ---------- right-click menu ----------
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'mg-media', title: 'Download this video with Tako', contexts: ['video', 'audio'] });
    chrome.contextMenus.create({ id: 'mg-link', title: 'Download linked video with Tako', contexts: ['link'] });
    chrome.contextMenus.create({ id: 'mg-page', title: 'Download this page’s video with yt-dlp', contexts: ['page'] });
  });
});

// The default choice from Settings for an entry (same as the panel's default).
function defaultChoiceFor(item) {
  const s = prefs.settings;
  if (item.kind === 'ytdlp' || item.kind === 'dash') {
    return s.container === 'mp3' ? { kind: 'audio', container: 'mp3' } : { kind: 'video', container: s.container === 'webm' ? 'webm' : 'mp4', height: s.height || 0 };
  }
  if (item.kind === 'hls' && item.variants?.length) {
    const v = item.variants.find(x => !s.height || !x.height || x.height <= s.height) || item.variants.at(-1);
    return { variantUrl: v.url, height: v.height || 0, separateAudio: !!v.separateAudio };
  }
  return {};
}

async function contextDownload(info, tab) {
  if (!tab?.id || tab.id < 0) return;
  await prefsReady;
  const startFor = async item => {
    if (!item) return;
    await startDownload({ tabId: tab.id, itemId: item.id, choice: defaultChoiceFor(item), name: item.title, saveAs: prefs.settings.saveAs });
  };
  const viaYtdlp = async url => {
    const target = ytdlpTarget(url);
    if (!target) return;
    await addYtdlpItem(tab.id, target, url === tab.url ? tab.title : '', { wait: true });
    const item = (await getTab(tab.id)).items.find(i => i.kind === 'ytdlp' && i.url === target);
    if (item?.infoState === 'ready') await startFor(item);
  };
  if (info.menuItemId === 'mg-page') return viaYtdlp(tab.url);

  const src = info.menuItemId === 'mg-media' ? info.srcUrl : info.linkUrl;
  if (!/^https?:/.test(src || '')) return viaYtdlp(tab.url);        // blob: players etc. — let yt-dlp read the page
  const url = wholeFileUrl(src);
  const existing = (await getTab(tab.id)).items.find(i => i.url === url);
  if (existing) return startFor(existing);
  let targetHost = '', pageHost = '';
  try { targetHost = new URL(url).hostname; pageHost = new URL(tab.url).hostname; } catch { /* ignore */ }
  if (info.menuItemId === 'mg-link' && isPrivateHost(targetHost) && !isPrivateHost(pageHost)) return viaYtdlp(url);
  const probe = await withHeaders(tab.url, [targetHost], () => probeUrl(url));
  let kind = classify(url, probe?.ctype || '');
  if (!kind && info.menuItemId === 'mg-media') kind = 'file';
  if (!kind || (probe && /^text\/html/i.test(probe.ctype))) return viaYtdlp(url);   // a link to a page: yt-dlp
  await addMedia(tab.id, { url, ctype: probe?.ctype || '', total: probe?.size || 0, kind, extra: { from: 'page' } });
  return startFor((await getTab(tab.id)).items.find(i => i.url === url));
}
chrome.contextMenus.onClicked.addListener((info, tab) => {
  // Open the popup synchronously inside the user gesture so progress or errors appear right away.
  chrome.action.openPopup?.().catch(() => {});
  contextDownload(info, tab).catch(() => {});
});

// Open the side panel from the panel's footer button; clicking the toolbar icon still opens the popup.
chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
