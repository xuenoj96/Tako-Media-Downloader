// Background worker / event page: finds media per tab, runs downloads (browser, HLS assembly, or yt-dlp), keeps history.
//
// Runs as an MV3 service worker in Chromium browsers (using offscreen.html for Blob assembly) and as an MV3
// background event page in Firefox (running offscreen.js directly in-process). State is persisted in
// storage.session so nothing breaks when the browser suspends and restarts the background context.
import { parsePlaylist } from './hls.js';
import { parseMpd } from './dash.js';
import {
  MIN_FILE_BYTES, hostOf, isYouTube, ytdlpPage, ytdlpTarget, youtubePlaylist,
  cookieUrlsFor, isPrivateHost, siteOf, classify, wholeFileUrl, extFor, urlBase, safeName, normalizePlaylistItems, playlistItemsWithout,
} from './media.js';
import { handleOffscreenMessage, setOffscreenSink } from './offscreen.js';

const HOST = 'com.grabmoji.ytdlp';
const HAS_OFFSCREEN = !!chrome.offscreen?.createDocument;
const IS_WIN_CLIENT = /Win/i.test(globalThis.navigator?.userAgent || '');
const INSTALL_HINT = IS_WIN_CLIENT
  ? 'run native\\install.ps1 from a normal PowerShell window'
  : 'run ./native/install.sh in Terminal';

// ---------- modes & settings ----------
const DEFAULTS = {
  saveAs: false, container: 'mp4', height: 1080, otherMode: 'scraper',
  ytdlpCookies: true,          // give yt-dlp the site's browser cookies (logged-in pages)
  ytCookies: false,            // …also for YouTube (age-restricted / members-only videos)
  subs: false,                 // embed subtitles (yt-dlp)
  subLangs: 'en.*',            // subtitle languages (yt-dlp patterns); never "all" — that gets rate-limited
  thumbnail: true,             // embed cover art (yt-dlp)
  metadata: true,              // embed title/artist/chapters details (yt-dlp)
  sponsorblock: 'off',         // 'off' | 'sponsor' | 'default' (backward-compatible with booleans)
  remuxTs: true,               // turn .ts stream downloads into seekable .mp4 (needs the helper)
  subfolder: '',               // save inside this folder of Downloads
  playlists: true,             // offer whole playlists / channel tabs on YouTube
  skipHistoryDuplicates: false,// skip URLs already in download history during playlists / Download all
  maxActive: 3,                // downloads at the same time; the rest wait in a queue
  saveHistory: true,           // false = never save download history
  showOtherTabDownloads: true, // show active downloads from other tabs in the panel
};

function normalizeSettings(raw = {}) {
  const merged = { ...DEFAULTS, ...raw };
  if (merged.sponsorblock === true) merged.sponsorblock = 'sponsor';
  else if (merged.sponsorblock === false || !merged.sponsorblock) merged.sponsorblock = 'off';
  return merged;
}

const prefs = { settings: { ...DEFAULTS }, siteModes: {} };
const prefsReady = chrome.storage.local.get(['settings', 'siteModes']).then(r => {
  prefs.settings = normalizeSettings(r.settings);
  prefs.siteModes = r.siteModes || {};
}).catch(() => {});

chrome.storage.onChanged.addListener((c, area) => {
  if (area !== 'local') return;
  if (c.settings) {
    const prevSaveHistory = prefs.settings.saveHistory;
    prefs.settings = normalizeSettings(c.settings.newValue);
    if (prevSaveHistory !== false && prefs.settings.saveHistory === false) {
      historyChain = historyChain.then(() => chrome.storage.local.set({ history: [] })).catch(() => {});
    }
    pump();
  }
  if (c.siteModes) prefs.siteModes = c.siteModes.newValue || {};
});

function modeFor(url) {
  if (isYouTube(url)) return 'ytdlp';
  const h = hostOf(url);
  return prefs.siteModes[h] || (h === 'vimeo.com' ? 'ytdlp' : prefs.settings.otherMode);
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
      if ((tabGen.get(tabId) || 0) !== gen) return getTab(tabId);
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
  await prefsReady;
  const t = tabs.get(tabId);
  if (!t) return;
  const snapshot = { items: t.items, children: [...t.children], page: t.page };
  await tabStorage(tabId, () => (tabs.get(tabId) === t ? chrome.storage.session.set({ [`tab:${tabId}`]: snapshot }) : null)).catch(() => {});
  if (tabs.get(tabId) !== t) return;
  const ytdlp = t.page && modeFor(t.page) === 'ytdlp';
  const n = t.items.filter(i => (i.kind === 'ytdlp') === !!ytdlp).length;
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

// Adds the yt-dlp entry for a page (YouTube etc.) and reads its title, thumbnail, qualities and sizes in the
// background, so the panel shows the card at once. `wait` = return only once yt-dlp has answered.
// `pageUrl` = the page the link was found on (its cookies go to yt-dlp too, for embeds); defaults to the
// tab's page. A URL typed into the panel passes itself, so the open tab's site gets none of its cookies sent.
async function addYtdlpItem(tabId, url, title, { playlist = false, wait = false, forceCookies = false, pageUrl = null } = {}) {
  const t = await getTab(tabId);
  if (t.items.some(i => i.kind === 'ytdlp' && i.url === url)) return;
  const tabObj = pageUrl ? null : await chrome.tabs.get(tabId).catch(() => null);
  const item = {
    id: crypto.randomUUID(), kind: 'ytdlp', url, pageUrl: pageUrl || tabObj?.url || url, title: title || (playlist ? 'Playlist' : url),
    site: hostOf(url), infoState: 'loading', found: Date.now(),
    ...(playlist ? { playlist: true } : {}),
    ...(forceCookies ? { forceCookies: true } : {}),
  };
  if (playlist) t.items.push(item); else t.items.unshift(item);
  await saveTab(tabId);

  const fill = (async () => {
    const cookies = await cookiesFor([url, item.pageUrl], tabId, { forceCookies });
    const usedCookies = !!(cookies && cookies.length);
    if (!(await getTab(tabId)).items.some(i => i.id === item.id)) return;
    if (!infoRuns.has(tabId)) infoRuns.set(tabId, new Set());
    const runs = infoRuns.get(tabId);
    const res = await nativeOnce({ action: 'info', url, playlist, cookies }, 90_000, runs);
    if (runs.size === 0 && infoRuns.get(tabId) === runs) infoRuns.delete(tabId);
    if (res?.stopped) return;
    const cur = (await getTab(tabId)).items.find(i => i.id === item.id);
    if (!cur) return;
    if (res?.ok && (playlist || res.info?.playlist)) {
      Object.assign(cur, {
        playlist: true,
        title: res.info.title || cur.title,
        count: res.info.count,
        entries: res.info.entries || [],
        thumbnail: res.info.thumbnail,
        uploader: res.info.uploader,
        infoState: 'ready',
      });
    } else if (res?.ok) {
      Object.assign(cur, {
        title: res.info.title || cur.title, duration: res.info.duration, thumbnail: res.info.thumbnail,
        heights: res.info.heights, hasVideo: res.info.hasVideo, live: res.info.isLive, infoState: 'ready',
        sizes: res.info.sizes || {}, audioSize: res.info.audioSize || 0,
      });
    } else {
      const rawErr = res?.error || 'yt-dlp could not read this page';
      Object.assign(cur, {
        infoState: 'error',
        infoError: ytdlpError(rawErr, url, usedCookies),
        needsCookies: !usedCookies && AUTH_ERR.test(rawErr),
      });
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
  const allowCookies = !!(prefs.settings.ytdlpCookies && prefs.settings.ytCookies);
  const list = prefs.settings.playlists && youtubePlaylist(url, { allowCookies, allowChannels: true });
  if (list) await addYtdlpItem(tabId, list, '', { playlist: true });
}

chrome.tabs.onRemoved.addListener(clearTab);
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'loading' && !info.url) { clearTab(tabId).then(() => tab.url && onPage(tabId, tab.url, tab.title)).catch(() => {}); return; }
  if (info.url) onPage(tabId, info.url, tab.title).catch(() => {});
  if (info.status === 'complete' && tab.url) prefsReady.then(() => { if (modeFor(tab.url) === 'scraper') scrape(tabId); });
});

// ---------- header rules: look like the page's own player ----------
// Many video hosts refuse requests that don't come from the page's player: they check the Referer and often
// the Origin (ours would otherwise say chrome-extension://…). The browser's downloader can't be given these (and
// ignores header rules), but the extension's own fetches can. Each rule covers only the hosts of one job,
// so two downloads from different pages never send each other's headers.
// Firefox's initiator is the extension's internal UUID host, not its add-on ID, hence getURL().
const EXT_INITIATOR = (() => {
  try { return new URL(chrome.runtime.getURL('')).hostname; } catch { return chrome.runtime.id; }
})();

// On a fresh start, rules left over from before a restart are removed, unless the offscreen page is still
// running downloads (their rules come back with their heartbeat and are removed when they finish).
const rulesReady = (async () => {
  try {
    if (HAS_OFFSCREEN && chrome.runtime.getContexts) {
      const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (open.length) return;
    }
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
  const condition = { initiatorDomains: [EXT_INITIATOR], resourceTypes };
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
function scanPage() {
  const out = [];
  const add = (url, how, extra = {}) => {
    if (!url || /^(blob|data|javascript):/i.test(url)) return;
    try { url = new URL(url, location.href).href; } catch { return; }
    if (/^https?:/.test(url)) out.push({ url, how, ...extra });
  };
  const players = document.querySelectorAll('video, audio');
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
  const MEDIA = /\.(mp4|m4v|webm|mov|mkv|mp3|m4a|opus|ogg|flac|wav|m3u8|mpd)(?:[?#]|$)/i;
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

async function addScraped(tabId, c) {
  if (c.offsite) {
    if (classify(c.url, '') !== 'file') return;
    return addMedia(tabId, { url: c.url, kind: 'file', extra: { from: 'page', title: c.text } });
  }
  const probe = await probeUrl(c.url);
  if (probe && /^text\/html/i.test(probe.ctype)) return;
  const ctype = probe?.ctype || c.type || '';
  let kind = classify(c.url, ctype);
  if (!kind && c.how === 'tag') kind = 'file';
  if (!kind || (kind === 'file' && !probe && c.how === 'link')) return;
  await addMedia(tabId, {
    url: c.url, ctype: ctype || (c.audio ? 'audio/mpeg' : ''), total: probe?.size || 0, kind,
    extra: { from: 'page', thumbnail: c.poster, duration: c.duration, title: c.text },
  });
}

const scraping = new Map();
function scrape(tabId) {
  if (scraping.has(tabId)) return scraping.get(tabId);
  const run = (async () => {
    let frames;
    try { frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: scanPage }); } catch { return; }
    const t = await getTab(tabId);
    const found = new Map();
    for (const f of frames || []) for (const c of f.result || []) if (!found.has(c.url)) found.set(c.url, c);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    let pageHost = '';
    try { pageHost = new URL(tab?.url).hostname; } catch { return; }
    // The page decides which URLs the scraper finds, and probing sends your cookies with the page's
    // Referer/Origin, so a page must not be able to aim those requests at your local network.
    // Private addresses only from a page that is itself on one (your NAS, a local test server).
    const reachable = c => !isPrivateHost(new URL(c.url).hostname) || isPrivateHost(pageHost);
    const fresh = [...found.values()].filter(c => !t.items.some(i => i.url === c.url) && !t.children.has(c.url) && reachable(c)).slice(0, 40);
    if (!fresh.length) return;
    // <video> sources are what the page plays anyway; plain links to other sites aren't probed (see addScraped).
    for (const c of fresh) if (c.how === 'link' && siteOf(new URL(c.url).hostname) !== siteOf(pageHost)) c.offsite = true;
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

// Requests a site's own service worker makes have no tab; credit them to the one tab showing that site.
async function tabForRequest(details) {
  if (details.tabId >= 0) return details.tabId;
  if (!/^https?:/.test(details.initiator || '')) return -1;
  const onSite = (await chrome.tabs.query({}).catch(() => [])).filter(t => { try { return new URL(t.url).origin === details.initiator; } catch { return false; } });
  return onSite.length === 1 ? onSite[0].id : -1;
}

chrome.webRequest.onResponseStarted.addListener(async details => {
  if (details.statusCode < 200 || details.statusCode > 299) return;
  if (!/^https?:/.test(details.url)) return;
  const host = new URL(details.url).hostname;
  if (host.endsWith('googlevideo.com') || host.endsWith('youtube.com')) return;

  const ctype = header(details, 'content-type');
  const kind = classify(details.url, ctype);
  if (!kind) return;
  const url = kind === 'file' ? wholeFileUrl(details.url) : details.url;
  const piece = url !== details.url;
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
  for (const [k, v] of Object.entries(extra)) if (v) item[k] = v;

  if (kind === 'hls') {
    const ok = await withHeaders(item.pageUrl, [host], async () => {
      const r = await fetchText(url).catch(() => null);
      if (!r?.ok) return true;
      let pl;
      try { pl = parsePlaylist(r.text, r.url); } catch { return false; }
      if (pl.iframesOnly) return false;
      let media = pl;
      if (pl.master) {
        item.variants = pl.variants;
        item.children = [...pl.variants.map(v => v.url), ...pl.audio.map(a => a.url)];
        const v = pl.variants[0];
        if (v) {
          const vr = await withHeaders(item.pageUrl, [new URL(v.url).hostname], () => fetchText(v.url)).catch(() => null);
          if (vr?.ok) { try { media = parsePlaylist(vr.text, vr.url); } catch { /* keep master info */ } }
        }
      }
      item.duration = media.duration || undefined;
      item.live = media.live && !media.master;
      item.encryption = media.encryption === 'none' ? pl.encryption : media.encryption;
      item.encrypted = item.encryption === 'drm';
      return true;
    });
    if (!ok) return;
  }

  if (kind === 'dash') {
    const r = await withHeaders(item.pageUrl, [host], () => fetchText(url)).catch(() => null);
    if (r?.ok) {
      try {
        const mpd = parseMpd(r.text, r.url);
        Object.assign(item, {
          duration: mpd.duration || item.duration || undefined,
          live: mpd.live,
          encryption: mpd.encryption,
          encrypted: mpd.encrypted,
          heights: mpd.heights,
          hasVideo: mpd.hasVideo,
          sizes: mpd.sizes,
          audioSize: mpd.audioSize,
          dashHosts: mpd.hosts,
        });
      } catch {
        if (/<(\w+:)?ContentProtection\b/i.test(r.text)) Object.assign(item, { encryption: 'drm', encrypted: true });
      }
    }
  }

  const cur = await getTab(tabId);
  if (cur !== t) {
    const origin = u => { try { return new URL(u).origin; } catch { return '?'; } };
    if (origin(cur.page) !== origin(item.pageUrl)) return;
  }
  if (cur.items.some(i => i.url === url) || cur.children.has(url)) return;
  if (item.children) {
    for (const c of item.children) cur.children.add(c);
    cur.items = cur.items.filter(i => !cur.children.has(i.url));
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

// Exactly the cookies the browser itself would send to these URLs (it applies its own public-suffix rules,
// so sites like zdf.de, nrk.no or bbc.co.uk all work). YouTube only if switched on in Settings, unless the
// user asked for cookies on this one entry (forceCookies: "Retry with cookies").
async function cookiesFor(urls, tabId, { forceCookies = false } = {}) {
  if (!forceCookies && !prefs.settings.ytdlpCookies) return undefined;
  const storeId = await cookieStoreFor(tabId);
  const seen = new Map();
  for (const url of cookieUrlsFor(urls)) {
    if (!forceCookies && isYouTube(url) && !prefs.settings.ytCookies) continue;
    for (const c of await chrome.cookies.getAll({ url, ...(storeId ? { storeId } : {}) }).catch(() => [])) {
      seen.set(`${c.domain}|${c.path}|${c.name}`, {
        domain: c.domain, hostOnly: c.hostOnly, path: c.path, secure: c.secure,
        httpOnly: c.httpOnly, expirationDate: c.expirationDate, name: c.name, value: c.value,
      });
    }
  }
  return seen.size ? [...seen.values()] : undefined;
}

function formatNetscapeCookiesText(cookies) {
  if (!Array.isArray(cookies) || !cookies.length) return '';
  const clean = s => String(s ?? '').replace(/[\t\r\n]/g, '');
  const rows = cookies.filter(c => c && c.name && c.domain).map(c => {
    const domain = clean(c.hostOnly ? c.domain.replace(/^\./, '') : (c.domain.startsWith('.') ? c.domain : '.' + c.domain));
    return [
      (c.httpOnly ? '#HttpOnly_' : '') + domain,
      c.hostOnly ? 'FALSE' : 'TRUE',
      clean(c.path || '/'),
      c.secure ? 'TRUE' : 'FALSE',
      String(Math.floor(c.expirationDate || 0)),
      clean(c.name),
      clean(c.value),
    ].join('\t');
  });
  return rows.length ? '# Netscape HTTP Cookie File\n' + rows.join('\n') + '\n' : '';
}

// ---------- native helper ----------
function friendlyNativeError(e) {
  if (/not found|no such native/i.test(e || '')) return `yt-dlp helper not installed — ${INSTALL_HINT}. (${e})`;
  if (/forbidden|access.*denied/i.test(e || '')) return `yt-dlp helper refused this extension's ID — ${INSTALL_HINT}. (${e})`;
  return e || 'yt-dlp helper stopped unexpectedly';
}

const AUTH_ERR = /Sign in to confirm your age|members-only|Join this channel|Private video|registered users|login required|Use --cookies|authentication/i;

function ytdlpError(err, url, usedCookies = false) {
  const e = String(err || 'yt-dlp failed');
  if (!usedCookies && AUTH_ERR.test(e)) {
    return `${e} — sign-in cookies may be needed.`;
  }
  if (isYouTube(url) && /Sign in to confirm|nsig|n challenge|Unable to extract|Requested format is not available|HTTP Error 403|player response|Precondition/i.test(e)) {
    return `${e} — yt-dlp may be out of date: update it, then try again.`;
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
const jobs = new Map();
const ended = job => job.last.state === 'done' || job.last.state === 'error';

function emit(job, patch) {
  if (ended(job)) return;  // already finished; late or duplicate messages change nothing
  job.last = { ...job.last, ...patch };
  if (job.last.state === 'error' && job.retrySpec) job.last.canRetry = true;
  chrome.runtime.sendMessage({
    type: 'job', jobId: job.id, itemId: job.itemId, tabId: job.tabId, title: job.title, url: job.url, ...job.last,
  }).catch(() => {});
  if (ended(job)) {
    job.rules.splice(0).forEach(dropRule);
    if (job.last.state === 'done') addHistory(job, job.last);
    setTimeout(() => jobs.delete(job.id), 5 * 60_000);
    setTimeout(pump, 0);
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

function newJob(item, tabId, name, saveAs, id = crypto.randomUUID()) {
  const job = {
    id, itemId: item.id, tabId, title: name || item.title, url: item.url, pageUrl: item.pageUrl || '',
    saveAs: !!saveAs, last: { state: 'starting', text: 'Starting…' }, rules: [], cancel: () => {},
    pause: null, resume: null, retrySpec: null,
  };
  jobs.set(job.id, job);
  return job;
}

const metaOf = job => ({
  itemId: job.itemId, tabId: job.tabId, title: job.title, url: job.url,
  pageUrl: job.pageUrl, saveAs: job.saveAs, rules: job.rules, postprocess: job.postprocessSpec || null,
});

function jobFor(msg) {
  let job = jobs.get(msg.jobId);
  if (!job && msg.meta) {
    const m = msg.meta;
    job = {
      id: msg.jobId, itemId: m.itemId, tabId: m.tabId, title: m.title, url: m.url, pageUrl: m.pageUrl, saveAs: !!m.saveAs,
      last: { state: 'running' }, rules: [...(m.rules || [])], postprocessSpec: m.postprocess || null,
      cancel: () => sendToOffscreen({ type: 'cancel', jobId: msg.jobId }),
    };
    if (m.postprocess) job.afterSave = (d, id) => postprocessFile(job, d, id, m.postprocess);
    jobs.set(job.id, job);
    orphans.delete(job.id);
  }
  return job;
}

// ---------- offscreen page (Chromium) / in-process handler (Firefox) ----------
let offscreenCreating = null;
let offscreenStarting = 0;
let offscreenIdleTimer = null;

function scheduleOffscreenClose() {
  if (!HAS_OFFSCREEN) return;
  clearTimeout(offscreenIdleTimer);
  offscreenIdleTimer = setTimeout(async () => {
    offscreenIdleTimer = null;
    if (offscreenCreating || offscreenStarting > 0) return;
    const open = await chrome.runtime.getContexts?.({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).catch(() => []) || [];
    if (!open.length) return;
    const st = await sendToOffscreen({ type: 'status' }).catch(() => null);
    if (st && !st.jobs?.length && !st.blobs && !offscreenCreating && !offscreenStarting) {
      await chrome.offscreen.closeDocument().catch(() => {});
    }
  }, 30_000);
}

async function ensureOffscreen() {
  if (!HAS_OFFSCREEN) return;
  const open = await chrome.runtime.getContexts?.({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).catch(() => []) || [];
  if (open.length) return;
  offscreenCreating ??= chrome.offscreen.createDocument({
    url: 'offscreen.html', reasons: ['BLOBS'],
    justification: 'Assemble HLS segments into one file for download',
  }).catch(e => { if (!/single offscreen/i.test(e.message)) throw e; }).finally(() => { offscreenCreating = null; });
  await offscreenCreating;
}

async function sendToOffscreen(msg, { start = false } = {}) {
  if (!HAS_OFFSCREEN) {
    return handleOffscreenMessage(msg);
  }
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

const revokeBlob = blobUrl => Promise.resolve(sendToOffscreen({ type: 'revoke', blobUrl })).finally(scheduleOffscreenClose);

if (!HAS_OFFSCREEN) {
  setOffscreenSink(msg => Promise.resolve(handleOffscreenCallback(msg)));
}

// ---------- browser downloader ----------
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
  job.pause = !isBlob && chrome.downloads.pause ? () => chrome.downloads.pause(id).catch(() => {}) : null;
  job.resume = !isBlob && chrome.downloads.resume ? () => chrome.downloads.resume(id).catch(() => {}) : null;

  let resumes = 0, resumeAt = 0, busy = false, over = false;
  const finish = () => {
    over = true;
    clearInterval(poll);
    job.pause = null;
    job.resume = null;
    chrome.storage.session.remove(`dl:${id}`).catch(() => {});
    if (isBlob && blobUrl) revokeBlob(blobUrl);
  };
  const poll = setInterval(async () => {
    if (busy || over) return;
    busy = true;
    try {
      const [d] = await chrome.downloads.search({ id }).catch(() => []);
      if (!d) { finish(); return emit(job, { state: 'error', canPause: false, text: 'The download was removed from the browser’s list' }); }
      if (d.state === 'in_progress') {
        const pct = d.totalBytes > 0 ? (d.bytesReceived / d.totalBytes) * 100 : 0;
        if (d.paused) {
          return emit(job, { state: 'paused', canPause: !!job.resume, percent: pct, text: 'Paused' });
        }
        resumeAt = 0;
        return emit(job, { state: 'running', canPause: !!job.pause, percent: pct, text: d.totalBytes > 0 ? '' : `${(d.bytesReceived / 1e6).toFixed(1)} MB` });
      }
      if (d.state === 'complete') {
        finish();
        if (job.afterSave) return job.afterSave(d, id);
        return emit(job, { state: 'done', canPause: false, percent: 100, file: d.filename, downloadId: id, text: 'Done', warning: job.warning || '' });
      }
      if (!isBlob && d.paused && d.canResume) {
        const pct = d.totalBytes > 0 ? (d.bytesReceived / d.totalBytes) * 100 : 0;
        return emit(job, { state: 'paused', canPause: !!job.resume, percent: pct, text: 'Paused' });
      }
      if (!isBlob && /^NETWORK_/.test(d.error || '') && d.canResume && resumes < 6) {
        if (!resumeAt) {
          resumeAt = Date.now() + 2000 * 2 ** resumes;
          return emit(job, { state: 'running', canPause: false, text: `Connection dropped — resuming in ${2 * 2 ** resumes} s` });
        }
        if (Date.now() >= resumeAt) { resumeAt = 0; resumes++; await chrome.downloads.resume(id).catch(() => {}); }
        return;
      }
      finish();
      if (fallback && REFUSED.test(d.error || '')) { chrome.downloads.erase({ id }).catch(() => {}); return fallback(); }
      emit(job, { state: 'error', canPause: false, text: d.error === 'USER_CANCELED' ? 'Cancelled' : `Failed (${d.error})` });
    } finally {
      busy = false;
    }
  }, 700);
}

async function runBrowserDownload(job, url, filename, saveAs, fallback) {
  const isBlob = url.startsWith('blob:');
  let id;
  try {
    id = await chromeDownload(url, subfolderPath() + filename, saveAs);
  } catch (e) {
    if (isBlob) revokeBlob(url);
    throw e;
  }
  await chrome.storage.session.set({ [`dl:${id}`]: {
    jobId: job.id, itemId: job.itemId, tabId: job.tabId, title: job.title, url: job.url, blobUrl: isBlob ? url : null,
    remux: !!(job.afterSave && !job.postprocessSpec), postprocess: job.postprocessSpec || null, warning: job.warning || '',
  } }).catch(() => {});
  emit(job, { state: 'running', canPause: !isBlob && !!chrome.downloads.pause, text: 'Downloading…', percent: 0 });
  watchBrowserDownload(job, id, isBlob, isBlob ? url : null, fallback);
}

chrome.downloads.onChanged.addListener(async delta => {
  const state = delta.state?.current;
  if (!state || state === 'in_progress') return;
  const key = `dl:${delta.id}`;
  const rec = (await chrome.storage.session.get(key).catch(() => ({})))[key];
  if (!rec || jobs.has(rec.jobId)) return;
  await chrome.storage.session.remove(key).catch(() => {});
  orphans.delete(rec.jobId);
  setTimeout(pump, 0);
  if (rec.blobUrl) revokeBlob(rec.blobUrl);
  if (state === 'complete') {
    const [d] = await chrome.downloads.search({ id: delta.id }).catch(() => []);
    if ((rec.remux || rec.postprocess) && d) {
      const job = {
        id: rec.jobId, itemId: rec.itemId, tabId: rec.tabId, title: rec.title, url: rec.url, pageUrl: '', saveAs: false,
        last: { state: 'running' }, rules: [], warning: rec.warning || '', cancel: () => {},
      };
      jobs.set(job.id, job);
      return rec.postprocess ? postprocessFile(job, d, delta.id, rec.postprocess) : remuxTs(job, d, delta.id);
    }
    addHistory({ title: rec.title, url: rec.url }, { file: d?.filename, downloadId: delta.id });
    chrome.runtime.sendMessage({
      type: 'job', jobId: rec.jobId, itemId: rec.itemId, tabId: rec.tabId, title: rec.title, url: rec.url,
      state: 'done', percent: 100, file: d?.filename, downloadId: delta.id, warning: rec.warning || '',
    }).catch(() => {});
  } else {
    const error = delta.error?.current;
    chrome.runtime.sendMessage({
      type: 'job', jobId: rec.jobId, itemId: rec.itemId, tabId: rec.tabId, title: rec.title, url: rec.url,
      state: 'error', text: error === 'USER_CANCELED' ? 'Cancelled' : `Failed (${error || 'interrupted'})`,
    }).catch(() => {});
  }
});

// ---------- offscreen / event-page downloads (HLS, refused files) ----------
async function runOffscreen(job, item, msg, saveAs, hosts) {
  const rule = await refererRule(item.pageUrl, hosts, 2);
  if (rule) job.rules.push(rule);
  job.saveAs = !!saveAs;
  job.cancel = () => sendToOffscreen({ type: 'cancel', jobId: job.id });
  emit(job, { state: 'running', canPause: false, percent: 0, text: msg.type === 'file' ? 'Retrying with the page’s Referer…' : 'Starting…' });
  await sendToOffscreen({ jobId: job.id, meta: metaOf(job), ...msg }, { start: true });
}

// ---------- yt-dlp ----------
const ytdlpOptions = (section, playlist = false, { playlistItems = '', archive = false } = {}) => {
  const s = prefs.settings;
  return {
    subs: !!s.subs, subLangs: s.subLangs || 'en.*',
    thumbnail: !!s.thumbnail, metadata: s.metadata !== false,
    sponsorblock: s.sponsorblock || 'off',
    subfolder: s.subfolder || '', section: section || undefined,
    playlist, playlistItems: playlistItems || undefined, archive: !!archive,
  };
};

function subfolderPath() {
  const parts = String(prefs.settings.subfolder || '').split(/[\\/]+/).map(p => p.trim()).filter(p => p && p !== '.' && p !== '..').slice(0, 3).map(safeName);
  return parts.length ? parts.join('/') + '/' : '';
}

function runYtdlp(job, url, format, name, referer, cookies, options = ytdlpOptions(), { onRefused = null } = {}) {
  let port;
  try { port = chrome.runtime.connectNative(HOST); } catch (e) { return emit(job, { state: 'error', text: friendlyNativeError(e.message) }); }
  const usedCookies = !!(cookies && cookies.length);
  let progressed = false;
  job.cancel = () => { try { port.postMessage({ action: 'cancel' }); } catch { /* already gone */ } };
  emit(job, { state: 'running', canPause: false, percent: 0, text: 'Starting yt-dlp…' });
  let phase = null, lastIndex = 0;
  port.onMessage.addListener(m => {
    if (m.type === 'progress') {
      if ((m.percent || 0) > 0) progressed = true;
      const many = m.count > 1 && m.index >= 1;
      if (many && m.index !== lastIndex) { lastIndex = m.index; phase = null; }
      const step = format.kind !== 'audio' && phase && m.phase !== phase ? ' (audio)' : '';
      if (!phase) phase = m.phase;
      const percent = many ? ((m.index - 1) + (m.percent || 0) / 100) / m.count * 100 : m.percent;
      const parts = [many ? `video ${m.index} of ${m.count}` : '', m.speed, m.eta && m.eta !== 'N/A' ? `${m.eta} left` : ''];
      emit(job, { state: 'running', percent, text: parts.filter(s => s && s !== 'N/A').join(' · ') + step });
    } else if (m.type === 'status') {
      progressed = true;
      emit(job, { state: 'running', percent: lastIndex ? job.last.percent : 100, text: m.text });
    } else if (m.type === 'done') {
      try { port.disconnect(); } catch { /* gone */ }
      if (!m.ok && !m.cancelled && !progressed && onRefused && /HTTP Error (401|403|429)|Unsupported URL|Unable to download/i.test(m.error || '')) {
        const fn = onRefused;
        onRefused = null;
        fn().catch(err => emit(job, { state: 'error', text: err.message }));
        return;
      }
      const rawErr = m.error || 'yt-dlp failed';
      emit(job, m.ok
        ? { state: 'done', percent: 100, file: m.file, text: 'Done', warning: m.warning || '' }
        : {
          state: 'error',
          text: m.cancelled ? 'Cancelled' : ytdlpError(rawErr, url, usedCookies),
          needsCookies: !m.cancelled && !usedCookies && AUTH_ERR.test(rawErr),
        });
    }
  });
  port.onDisconnect.addListener(() => {
    if (!ended(job) && !onRefused) emit(job, { state: 'error', text: friendlyNativeError(chrome.runtime.lastError?.message) });
  });
  try { port.postMessage({ action: 'download', url, format, name, referer, cookies, options }); } catch (e) { emit(job, { state: 'error', text: friendlyNativeError(e.message) }); }
}

async function runYtdlpFor(job, item, url, height = 0, section, { formatOverride = null, forceCookies = false, onRefused = null } = {}) {
  const audio = /^(mp3|m4a|aac|ogg|oga|opus|flac|wav)$/.test(item.ext || '');
  const vidContainer = ['webm', 'mkv'].includes(prefs.settings.container) ? prefs.settings.container : 'mp4';
  const format = formatOverride || (audio ? { kind: 'audio', container: 'keep' } : { kind: 'video', container: vidContainer, height });
  const cookies = await cookiesFor([url, item.pageUrl], job.tabId, { forceCookies: forceCookies || !!item.forceCookies });
  runYtdlp(job, url, format, job.title, item.pageUrl, cookies, ytdlpOptions(section), { onRefused });
}

// ---------- local ffmpeg remux / audio extraction / section trim ----------
function runNativePostprocess(job, actionMsg, statusText) {
  emit(job, { state: 'running', canPause: false, percent: 100, text: statusText });
  return new Promise(resolve => {
    let port;
    try { port = chrome.runtime.connectNative(HOST); } catch (e) { return resolve({ ok: false, error: friendlyNativeError(e.message) }); }
    let settled = false;
    const finish = v => { if (settled) return; settled = true; try { port.disconnect(); } catch { /* gone */ } resolve(v); };
    job.cancel = () => { try { port.postMessage({ action: 'cancel' }); } catch { finish({ ok: false, cancelled: true }); } };
    port.onMessage.addListener(m => { if (m.type === actionMsg.action) finish(m); });
    port.onDisconnect.addListener(() => finish({ ok: false, error: friendlyNativeError(chrome.runtime.lastError?.message) }));
    try { port.postMessage(actionMsg); } catch (e) { finish({ ok: false, error: friendlyNativeError(e.message) }); }
  });
}

async function remuxTs(job, d, id) {
  if (job.saveAs || !/\.ts$/i.test(d.filename || '')) {
    return emit(job, { state: 'done', percent: 100, file: d.filename, downloadId: id, text: 'Done', warning: job.warning || '' });
  }
  const r = await runNativePostprocess(job, { action: 'remux', path: d.filename }, 'Converting to MP4…');
  if (r?.ok && r.file) {
    await chrome.downloads.removeFile(id).catch(() => {});
    await chrome.downloads.erase({ id }).catch(() => {});
    return emit(job, { state: 'done', percent: 100, file: r.file, downloadId: null, text: 'Done', warning: job.warning || '' });
  }
  const why = r?.cancelled ? 'conversion cancelled'
    : /not installed|not found/i.test(r?.error || '') ? 'the helper isn’t installed' : (r?.error || 'conversion failed');
  emit(job, { state: 'done', percent: 100, file: d.filename, downloadId: id, text: 'Done', warning: [job.warning, `kept as .ts (${why})`].filter(Boolean).join(' · ') });
}

async function postprocessFile(job, d, id, spec) {
  const label = spec?.format?.kind === 'audio' ? 'Extracting audio with FFmpeg…' : 'Cutting section with FFmpeg…';
  const r = await runNativePostprocess(job, { action: 'postprocess', path: d.filename, format: spec?.format, section: spec?.section }, label);
  if (r?.ok && r.file) {
    await chrome.downloads.removeFile(id).catch(() => {});
    await chrome.downloads.erase({ id }).catch(() => {});
    return emit(job, { state: 'done', percent: 100, file: r.file, downloadId: null, text: 'Done', warning: job.warning || '' });
  }
  // The download itself worked: keep it (and say so) rather than reporting an error and leaving
  // an unexplained "-raw" file behind in Downloads.
  const why = r?.cancelled ? 'conversion cancelled'
    : /not installed|not found/i.test(r?.error || '') ? 'the helper isn’t installed' : (r?.error || 'FFmpeg conversion failed');
  emit(job, {
    state: 'done', percent: 100, file: d.filename, downloadId: id, text: 'Done',
    warning: [job.warning, `kept the original, unconverted file (${why})`].filter(Boolean).join(' · '),
  });
}

// ---------- playlist selection & history duplicate helper ----------
async function resolvePlaylistSelection(item, rawSpec, skipDuplicates) {
  const cleanSpec = normalizePlaylistItems(rawSpec);
  if (!skipDuplicates) return { playlistItems: cleanSpec, archive: false };
  const { history = [] } = await chrome.storage.local.get('history');
  if (!history.length || !item.entries?.length) return { playlistItems: cleanSpec, archive: true };

  const seenUrls = new Set();
  const seenIds = new Set();
  for (const h of history) {
    if (!h?.url) continue;
    const canon = ytdlpPage(h.url) || h.url;
    seenUrls.add(canon);
    seenUrls.add(h.url);
    try {
      const u = new URL(canon);
      const vid = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live)\/([\w-]+)/)?.[1];
      if (vid) seenIds.add(vid);
    } catch { /* ignore */ }
  }

  const skip = [];
  for (const e of item.entries) {
    const canon = e.url ? (ytdlpPage(e.url) || e.url) : '';
    if ((canon && seenUrls.has(canon)) || (e.id && isYouTube(item.url) && seenIds.has(e.id))) skip.push(e.index);
  }
  const playlistItems = playlistItemsWithout(cleanSpec, { count: item.count || 0, skip });
  if (playlistItems === null) throw new Error('All selected videos are already in your download history');
  return { playlistItems, archive: true };
}

// ---------- queue ----------
// Only a few downloads run at once (Settings, default 3); the rest wait as "Queued" and start by themselves.
// Too many at once saturates the disk and CPU and trips sites' rate limits. The queue is kept in
// storage.session too (with a copy of each entry), so it survives this worker being stopped.
const queue = []; // [{job, run, spec}]
let queuePaused = false;
const isActive = j => !ended(j) && j.last.state !== 'queued';
// Downloads from before a restart that no live job watches yet (browser downloads, offscreen jobs): they still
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
  queueSaving = queueSaving.then(() => chrome.storage.session.set({ queue: specs, queuePaused })).catch(() => {});
  chrome.runtime.sendMessage({ type: 'queueState', paused: queuePaused, queued: queue.length }).catch(() => {});
}

let queueRestored = false, pumping = false;
function pump() {
  if (pumping || !queueRestored || queuePaused) return;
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
  emit(job, {
    state: 'queued',
    text: queuePaused ? 'Paused in queue' : 'Queued — starts when another download finishes',
    percent: 0,
  });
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
    queuePaused = !!all.queuePaused;
    for (const [k, rec] of Object.entries(all)) {
      if (!k.startsWith('dl:') || !rec?.jobId || jobs.has(rec.jobId)) continue;
      const dlId = Number(k.slice(3));
      const [d] = await chrome.downloads.search({ id: dlId }).catch(() => []);
      if (d?.state === 'in_progress') {
        const pct = d.totalBytes > 0 ? (d.bytesReceived / d.totalBytes) * 100 : 0;
        const job = {
          id: rec.jobId, itemId: rec.itemId, tabId: rec.tabId, title: rec.title, url: rec.url, pageUrl: '',
          saveAs: false, last: { state: d.paused ? 'paused' : 'running', percent: pct, text: d.paused ? 'Paused' : (d.totalBytes > 0 ? '' : `${(d.bytesReceived / 1e6).toFixed(1)} MB`) },
          rules: [], warning: rec.warning || '', postprocessSpec: rec.postprocess || null, cancel: () => {},
        };
        if (rec.postprocess) job.afterSave = (dl, id) => postprocessFile(job, dl, id, rec.postprocess);
        else if (rec.remux) job.afterSave = (dl, id) => remuxTs(job, dl, id);
        jobs.set(job.id, job);
        watchBrowserDownload(job, dlId, !!rec.blobUrl, rec.blobUrl || null, null);
      } else if (!d || d.state === 'interrupted') {
        chrome.storage.session.remove(k).catch(() => {});
        if (rec.blobUrl) revokeBlob(rec.blobUrl);
      }
    }
    if (HAS_OFFSCREEN && await chrome.runtime.getContexts?.({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).then(c => c.length, () => 0)) {
      const st = await sendToOffscreen({ type: 'status' }).catch(() => null);
      for (const id of st?.jobs || []) if (!jobs.has(id)) orphans.add(id);
      if (st && !st.jobs?.length && !st.blobs) scheduleOffscreenClose();
    }
    for (const spec of all.queue || []) {
      if (!spec?.item || jobs.has(spec.jobId)) continue;
      const job = newJob(spec.item, spec.tabId, spec.opts.base, spec.opts.saveAs, spec.jobId);
      job.retrySpec = { tabId: spec.tabId, item: spec.item, opts: spec.opts };
      enqueue(job, () => runDownload(job, spec.item, spec.opts).catch(e => emit(job, { state: 'error', text: e.message })), spec);
    }
  } catch { /* start with an empty queue */ }
  queueRestored = true;
  pump();
})();

async function startDownload({ tabId, itemId, itemSnapshot = null, choice = {}, name, saveAs, engine, section, playlistItems = '', skipDuplicates, forceCookies = false }) {
  await prefsReady;
  await queueReady;
  const item = itemSnapshot || (await getTab(tabId)).items.find(i => i.id === itemId);
  if (!item) throw new Error('This entry is gone — reopen the panel');
  if (item.encrypted) throw new Error('DRM-protected — this stream can’t be downloaded');

  let plOpts = { playlistItems: '', archive: false };
  if (item.playlist) {
    plOpts = await resolvePlaylistSelection(item, playlistItems, skipDuplicates ?? prefs.settings.skipHistoryDuplicates);
  }

  const base = safeName(name || item.title);
  const opts = { choice, base, saveAs, engine, section, playlistItems: plOpts.playlistItems, archive: plOpts.archive, forceCookies };
  const job = newJob(item, tabId, base, saveAs);
  job.retrySpec = { tabId, item, opts };
  const run = () => runDownload(job, item, opts).catch(e => emit(job, { state: 'error', text: e.message }));
  if (queuePaused || queue.length || activeCount() >= maxActive()) enqueue(job, run, { jobId: job.id, tabId, item, opts });
  else run();
  return job.id;
}

async function runBrowserThenPostprocess(job, item, base, choice, section) {
  const host = url => { try { return new URL(url).hostname; } catch { return ''; } };
  const spec = { format: choice?.kind === 'audio' ? choice : undefined, section };
  job.postprocessSpec = spec;
  job.afterSave = (d, id) => postprocessFile(job, d, id, spec);
  emit(job, { state: 'running', percent: 0, text: 'Site refused yt-dlp — fetching in browser, then converting with FFmpeg…' });

  if (item.kind === 'hls') {
    const playlistUrl = choice?.variantUrl || item.variants?.at(-1)?.url || item.url;
    await runOffscreen(job, item, { type: 'hls', playlistUrl, filename: `${base}-raw` }, false, [host(playlistUrl)]);
  } else {
    const filename = `${base}-raw.${item.ext || 'mp4'}`;
    await runBrowserDownload(job, item.url, filename, false,
      () => runOffscreen(job, item, { type: 'file', url: item.url, filename }, false, [host(item.url)]).catch(e => emit(job, { state: 'error', text: e.message })));
  }
}

async function runDownload(job, item, { choice = {}, base, saveAs, engine, section, playlistItems = '', archive = false, forceCookies = false }) {
  const tabId = job.tabId;
  const host = url => { try { return new URL(url).hostname; } catch { return ''; } };
  const useCookies = forceCookies || !!item.forceCookies;

  try {
    if (item.kind === 'ytdlp' || item.kind === 'dash') {
      const urls = [item.url, item.pageUrl, ...(item.dashHosts || []).map(h => `https://${h}/`)];
      runYtdlp(job, item.url, choice, base, item.kind === 'dash' ? item.pageUrl : undefined,
        await cookiesFor(urls, tabId, { forceCookies: useCookies }),
        ytdlpOptions(section, !!item.playlist, { playlistItems, archive }));
    } else if (engine === 'ytdlp' || section || choice.kind === 'audio') {
      const targetUrl = choice.separateAudio ? item.url : (choice.variantUrl || item.url);
      const canBrowserFallback = (item.kind === 'file' || (item.kind === 'hls' && !choice.separateAudio)) && (section || choice.kind === 'audio');
      await runYtdlpFor(job, item, targetUrl, choice.height || 0, section, {
        formatOverride: choice.kind === 'audio' ? choice : null,
        forceCookies: useCookies,
        onRefused: canBrowserFallback ? () => runBrowserThenPostprocess(job, item, base, choice, section) : null,
      });
    } else if (item.kind === 'hls' && choice.separateAudio) {
      await runYtdlpFor(job, item, item.url, choice.height || 0, undefined, { forceCookies: useCookies });
    } else if (item.kind === 'hls') {
      const playlistUrl = choice.variantUrl || item.url;
      job.fallback = () => {
        emit(job, { state: 'running', percent: 0, text: 'The host refused the browser — retrying with yt-dlp…' });
        return runYtdlpFor(job, item, playlistUrl, choice.height || 0, undefined, { forceCookies: useCookies });
      };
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

// ---------- callbacks from offscreen.js ----------
function handleOffscreenCallback(msg) {
  switch (msg?.type) {
    case 'job-hosts':
      return (async () => {
        const job = jobFor(msg);
        const id = job?.rules[0];
        if (id && /^https?:/.test(job.pageUrl)) await updateRule(id, job.pageUrl, msg.hosts, 2);
        return true;
      })();
    case 'progress': {
      const job = jobFor(msg);
      if (!job || ended(job)) return;
      if (msg.total) {
        emit(job, { state: 'running', canPause: false, percent: (msg.done / msg.total) * 100, text: `${msg.done}/${msg.total} segments` + (msg.note ? ` · ${msg.note}` : '') });
      } else {
        const mb = `${(msg.bytes / 1e6).toFixed(1)} MB` + (msg.totalBytes ? ` of ${(msg.totalBytes / 1e6).toFixed(1)} MB` : '');
        emit(job, { state: 'running', canPause: false, percent: msg.totalBytes ? (msg.bytes / msg.totalBytes) * 100 : 0, text: mb + (msg.note ? ` · ${msg.note}` : '') });
      }
      return;
    }
    case 'blob-done': {
      const job = jobFor(msg);
      if (!job || ended(job)) { revokeBlob(msg.blobUrl); return; }
      job.rules.splice(0).forEach(dropRule);
      if (msg.skipped) job.warning = `${msg.skipped} segment${msg.skipped > 1 ? 's' : ''} couldn’t be fetched — brief glitch${msg.skipped > 1 ? 's' : ''}`;
      if (msg.live) job.warning = [job.warning, 'live stream: saved what was available'].filter(Boolean).join(' · ');
      prefsReady.then(() => {
        if (ended(job)) { revokeBlob(msg.blobUrl); return; }
        if (!job.afterSave && /\.ts$/i.test(msg.filename) && prefs.settings.remuxTs && !job.saveAs) {
          job.afterSave = (d, id) => remuxTs(job, d, id);
        }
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
      if (refused && job.fallback && !msg.progressed) {
        const f = job.fallback; job.fallback = null;
        f().catch(e => emit(job, { state: 'error', text: e.message }));
        return;
      }
      emit(job, { state: 'error', text: refused ? `${msg.error} Reload the page, play the video for a moment, and try again — or use “Download with yt-dlp” from the arrow menu.` : msg.error });
      return;
    }
  }
  return undefined;
}

// ---------- messages ----------
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.target === 'offscreen') return;
  const respond = p => { Promise.resolve(p).then(reply, e => reply({ error: e.message })); return true; };

  if (['job-hosts', 'progress', 'blob-done', 'job-error'].includes(msg.type)) {
    const res = handleOffscreenCallback(msg);
    if (res !== undefined) return respond(res);
    return;
  }

  switch (msg.type) {
    case 'list':
      return respond((async () => {
        await prefsReady;
        await queueReady;
        if (msg.url) {
          await onPage(msg.tabId, msg.url, msg.title).catch(() => {});
          if (modeFor(msg.url) === 'scraper') scrape(msg.tabId);
        }
        return {
          items: (await getTab(msg.tabId)).items,
          mode: modeFor(msg.url || ''),
          locked: isYouTube(msg.url || ''),
          queuePaused,
          queuedCount: queue.length,
        };
      })());
    case 'setMode':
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
    case 'probe':
      return respond((async () => {
        const target = ytdlpTarget(msg.url);
        if (target) await addYtdlpItem(msg.tabId, target, msg.title);
        return true;
      })());
    case 'addUrl':
      return respond((async () => {
        await prefsReady;
        const raw = String(msg.url || '').trim();
        if (!/^https?:\/\/\S+$/i.test(raw)) throw new Error('Enter a valid http(s) URL');
        let u;
        try { u = new URL(raw); } catch { throw new Error('Enter a valid http(s) URL'); }
        const allowCookies = !!(prefs.settings.ytdlpCookies && prefs.settings.ytCookies);
        const ytList = isYouTube(u.href) && (/^\/playlist\b/.test(u.pathname) || !ytdlpPage(u.href))
          ? youtubePlaylist(u.href, { allowCookies, allowChannels: true })
          : null;
        const looksLikePlaylist = !!ytList || /\/(playlist|sets|album|showcase)(\/|$|\?)/i.test(u.pathname);
        const target = ytList || ytdlpPage(u.href) || u.href;
        await addYtdlpItem(msg.tabId, target, '', { playlist: looksLikePlaylist, pageUrl: u.href });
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
        if (it) {
          t.items = t.items.filter(i => i !== it);
          await saveTab(msg.tabId);
          await addYtdlpItem(msg.tabId, it.url, it.title, {
            playlist: !!it.playlist, forceCookies: !!msg.forceCookies || !!it.forceCookies, pageUrl: it.pageUrl || null,
          });
        }
        return true;
      })());
    case 'download':
      return respond(startDownload(msg).then(jobId => ({ jobId })));
    case 'cancel':
      jobs.get(msg.jobId)?.cancel();
      reply(true);
      return;
    case 'pauseJob':
      jobs.get(msg.jobId)?.pause?.();
      reply(true);
      return;
    case 'resumeJob':
      jobs.get(msg.jobId)?.resume?.();
      reply(true);
      return;
    case 'retryJob':
      return respond((async () => {
        const prev = jobs.get(msg.jobId);
        if (!prev?.retrySpec) throw new Error('This download can no longer be retried — click Download again');
        const { tabId, item, opts } = prev.retrySpec;
        jobs.delete(msg.jobId);
        const jobId = await startDownload({
          tabId, itemId: item.id, itemSnapshot: item,
          choice: opts.choice, name: opts.base, saveAs: opts.saveAs,
          engine: opts.engine, section: opts.section,
          playlistItems: opts.playlistItems, skipDuplicates: false,
          forceCookies: !!msg.forceCookies || !!opts.forceCookies,
        });
        return { jobId };
      })());
    case 'setQueuePaused':
      return respond((async () => {
        await queueReady;
        queuePaused = !!msg.paused;
        for (const q of queue) {
          emit(q.job, { state: 'queued', text: queuePaused ? 'Paused in queue' : 'Queued — starts when another download finishes' });
        }
        saveQueue();
        if (!queuePaused) pump();
        return { queuePaused, queuedCount: queue.length };
      })());
    case 'exportCookies':
      return respond((async () => {
        if (!/^https?:/.test(msg.url || '')) throw new Error('Open a web page first to export its cookies');
        const list = await cookiesFor([msg.url], msg.tabId, { forceCookies: true });
        const text = formatNetscapeCookiesText(list);
        if (!text) throw new Error('No cookies found for this site');
        const host = safeName(hostOf(msg.url) || 'site');
        return { ok: true, count: list.length, filename: `cookies-${host}.txt`, text };
      })());
    case 'jobs':
      return respond(queueReady.then(() => [...jobs.values()].map(j => ({
        jobId: j.id, itemId: j.itemId, tabId: j.tabId, title: j.title, url: j.url, ...j.last,
      }))));
    case 'previewRule':
      return respond(setPreviewRule(msg.pageUrl, msg.url).then(() => true));
    case 'reveal':
      return respond(nativeOnce({ action: 'reveal', path: msg.path }));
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

function defaultChoiceFor(item) {
  const s = prefs.settings;
  if (item.kind === 'ytdlp' || item.kind === 'dash') {
    if (['mp3', 'm4a', 'opus', 'flac', 'wav'].includes(s.container)) {
      return { kind: 'audio', container: s.container };
    }
    const vidContainer = ['webm', 'mkv'].includes(s.container) ? s.container : 'mp4';
    return { kind: 'video', container: vidContainer, height: s.height || 0 };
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
  if (!/^https?:/.test(src || '')) return viaYtdlp(tab.url);
  const url = wholeFileUrl(src);
  const existing = (await getTab(tab.id)).items.find(i => i.url === url);
  if (existing) return startFor(existing);
  let targetHost = '', pageHost = '';
  try { targetHost = new URL(url).hostname; pageHost = new URL(tab.url).hostname; } catch { /* ignore */ }
  if (info.menuItemId === 'mg-link' && isPrivateHost(targetHost) && !isPrivateHost(pageHost)) return viaYtdlp(url);
  const probe = await withHeaders(tab.url, [targetHost], () => probeUrl(url));
  let kind = classify(url, probe?.ctype || '');
  if (!kind && info.menuItemId === 'mg-media') kind = 'file';
  if (!kind || (probe && /^text\/html/i.test(probe.ctype))) return viaYtdlp(url);
  await addMedia(tab.id, { url, ctype: probe?.ctype || '', total: probe?.size || 0, kind, extra: { from: 'page' } });
  return startFor((await getTab(tab.id)).items.find(i => i.url === url));
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  chrome.action.openPopup?.().catch(() => {});
  contextDownload(info, tab).catch(() => {});
});

chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
