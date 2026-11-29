// Panel UI (used as the toolbar popup and as the side panel / Firefox sidebar).
const SIDE = new URLSearchParams(location.search).has('side');
if (SIDE) document.body.classList.add('side');

const $ = id => document.getElementById(id);
const listEl = $('list'), viewEl = $('view'), menuEl = $('menu');
const IS_WIN = /Win/i.test(navigator.userAgent || '');
const FIREFOX_SIDEBAR = globalThis.browser?.sidebarAction;

// ---------- icons (static SVG paths) ----------
const ICON = {
  gear: 'M19.4 13a7.5 7.5 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.6 7.6 0 0 0-1.7-1L15 3h-4l-.3 2.9a7.6 7.6 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.5 7.5 0 0 0 0-2l-2.1 1.6 2 3.5 2.5-1c.5.4 1.1.7 1.7 1L11 21h4l.3-2.9c.6-.3 1.2-.6 1.7-1l2.5 1 2-3.5zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z',
  clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7z',
  folder: 'M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8z',
  trash: 'M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z',
  help: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 17h-2v-2h2zm2.1-7.8-.9.9A3.4 3.4 0 0 0 13 15h-2v-.5a4 4 0 0 1 1.2-2.8l1.2-1.3A2 2 0 1 0 10 9H8a4 4 0 1 1 7.1 2.2z',
  side: 'M3 4h18a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm11 2v12h6V6z',
  pencil: 'M3 17.2V21h3.8L17.8 9.9l-3.7-3.7zM20.7 7a1 1 0 0 0 0-1.4l-2.3-2.3a1 1 0 0 0-1.4 0l-1.8 1.8 3.7 3.7z',
  download: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 15-5-5h3V8h4v4h3z',
  chevron: 'M7.4 8.6 12 13.2l4.6-4.6L18 10l-6 6-6-6z',
  close: 'M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z',
  back: 'M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z',
  play: 'M8 5v14l11-7z',
  pause: 'M6 5h4v14H6zm8 0h4v14h-4z',
  music: 'M12 3v10.6A4 4 0 1 0 14 17V7h4V3z',
  link: 'M3.9 12a3.1 3.1 0 0 1 3.1-3.1h4V7H7a5 5 0 0 0 0 10h4v-1.9H7A3.1 3.1 0 0 1 3.9 12zM8 13h8v-2H8zm9-6h-4v1.9h4a3.1 3.1 0 0 1 0 6.2h-4V17h4a5 5 0 0 0 0-10z',
  save: 'M17 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7zm-5 16a3 3 0 1 1 0-6 3 3 0 0 1 0 6zm3-10H5V5h10z',
  list: 'M4 6h16v2H4zm0 5h16v2H4zm0 5h16v2H4z',
  cookie: 'M12 2a10 10 0 1 0 10 10 4 4 0 0 1-5-5 4 4 0 0 1-5-5zm-3 8a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm5 5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z',
};
function icon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ICON[name]);
  s.append(p);
  return s;
}

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter(k => k != null && k !== false));
  return e;
}

const fmtSize = b => !b ? '' : b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round(b / 1e3) + ' KB';
function fmtDur(s) {
  if (!s) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
const favicon = url => `/_favicon/?pageUrl=${encodeURIComponent(url)}&size=32`;

const AUDIO_FORMATS = ['mp3', 'm4a', 'opus', 'flac', 'wav'];
const VIDEO_CONTAINERS = ['mp4', 'webm', 'mkv'];
const RANGE_RE = /^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/;

// ---------- state ----------
let tab = null;
let items = [];
let pageThumb = '';
let queuePaused = false;
let settings = {
  saveAs: false, container: 'mp4', height: 1080, otherMode: 'scraper', ytdlpCookies: true, ytCookies: false,
  subs: false, subLangs: 'en.*', thumbnail: true, metadata: true, sponsorblock: 'off', remuxTs: true, subfolder: '',
  playlists: true, skipHistoryDuplicates: false, maxActive: 3, saveHistory: true, showOtherTabDownloads: true,
};
let mode = 'scraper';
let locked = false;
const ui = new Map();               // itemId -> {name, choice, editing, clipping, preview, pickingPlaylist, playlistRange, skipDup}
const jobsByItem = new Map();       // itemId -> latest job state

// Fast lookup sets for "already in history" checks.
const historyUrls = new Set();
const historyYtIds = new Set();
function syncHistoryIndex(list = []) {
  historyUrls.clear();
  historyYtIds.clear();
  for (const h of list) {
    if (!h?.url) continue;
    historyUrls.add(h.url);
    try {
      const u = new URL(h.url);
      const vid = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]+)/)?.[1]
        || (u.hostname === 'youtu.be' ? u.pathname.slice(1).split('/')[0] : '');
      if (vid) {
        historyYtIds.add(vid);
        historyUrls.add(`https://www.youtube.com/watch?v=${vid}`);
      }
    } catch { /* ignore */ }
  }
}
function isInHistory(url, id = '') {
  if (id && historyYtIds.has(id)) return true;
  if (!url) return false;
  if (historyUrls.has(url)) return true;
  try {
    const u = new URL(url);
    const vid = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]+)/)?.[1]
      || (u.hostname === 'youtu.be' ? u.pathname.slice(1).split('/')[0] : '');
    if (vid && historyYtIds.has(vid)) return true;
  } catch { /* ignore */ }
  return false;
}

const uiFor = id => ui.get(id) || (ui.set(id, {}), ui.get(id));

// ---------- playlist range helpers ----------
function expandRanges(spec, maxCount) {
  const clean = String(spec || '').replace(/\s+/g, '');
  if (!RANGE_RE.test(clean)) return maxCount ? Array.from({ length: maxCount }, (_, i) => i + 1) : [];
  const out = new Set();
  for (const p of clean.split(',')) {
    const [aS, bS] = p.split('-');
    const a = Number(aS), b = bS !== undefined ? Number(bS) : a;
    const lo = Math.max(1, Math.min(a, b)), hi = Math.min(maxCount || Math.max(a, b), Math.max(a, b));
    for (let i = lo; i <= hi; i++) out.add(i);
  }
  return [...out].sort((x, y) => x - y);
}

function compressRanges(nums) {
  if (!nums.length) return '';
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const parts = [];
  let s = sorted[0], p = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === p + 1) { p = sorted[i]; continue; }
    parts.push(s === p ? String(s) : `${s}-${p}`);
    s = p = sorted[i];
  }
  parts.push(s === p ? String(s) : `${s}-${p}`);
  return parts.join(',');
}

// ---------- format choices per entry ----------
const approx = b => !b ? '' : b >= 1e9 ? ` ~${(b / 1e9).toFixed(1)}GB` : ` ~${Math.max(1, Math.round(b / 1e6))}MB`;

function choicesFor(item) {
  if (item.kind === 'ytdlp' || item.kind === 'dash') {
    const out = [];
    const heights = item.playlist ? [0, 2160, 1440, 1080, 720, 480, 360] : (item.heights?.length ? item.heights : [0]);
    const sizes = item.sizes || {};
    const sizeFor = h => (h ? sizes[h] : Math.max(0, ...Object.values(sizes)));
    if (item.hasVideo !== false) {
      for (const container of VIDEO_CONTAINERS) {
        for (const h of heights) {
          out.push({
            label: `${container.toUpperCase()} ${h ? h + 'p' : 'best'}${approx(sizeFor(h))}`,
            ext: container,
            value: { kind: 'video', container, height: h },
          });
        }
      }
    }
    out.push({ label: `MP3 audio${approx(item.duration ? item.duration * 32000 : 0)}`, ext: 'mp3', value: { kind: 'audio', container: 'mp3' } });
    out.push({ label: `M4A audio${approx(item.audioSize)}`, ext: 'm4a', value: { kind: 'audio', container: 'm4a' } });
    out.push({ label: `OPUS audio${approx(item.audioSize)}`, ext: 'opus', value: { kind: 'audio', container: 'opus' } });
    out.push({ label: 'FLAC audio', ext: 'flac', value: { kind: 'audio', container: 'flac' } });
    out.push({ label: 'WAV audio', ext: 'wav', value: { kind: 'audio', container: 'wav' } });
    return out;
  }
  if (item.kind === 'hls') {
    const out = !item.variants?.length
      ? [{ label: 'HLS', ext: '', value: {} }]
      : item.variants.map(v => ({
        label: `HLS ${v.height ? v.height + 'p' : Math.round(v.bandwidth / 1000) + 'k'}${approx(v.bandwidth && item.duration ? v.bandwidth * item.duration / 8 : 0)}${v.separateAudio ? ' +audio' : ''}`,
        ext: '', value: { variantUrl: v.url, height: v.height || 0, separateAudio: !!v.separateAudio },
      }));
    if (!item.live) {
      out.push({ label: `MP3 audio${approx(item.duration ? item.duration * 32000 : 0)}`, ext: 'mp3', value: { kind: 'audio', container: 'mp3' } });
      out.push({ label: 'M4A audio', ext: 'm4a', value: { kind: 'audio', container: 'm4a' } });
    }
    return out;
  }
  const out = [{ label: [(item.ext || '').toUpperCase(), fmtSize(item.size)].filter(Boolean).join(' '), ext: item.ext, value: {} }];
  if (!isAudioFile(item)) {
    out.push({ label: 'MP3 audio', ext: 'mp3', value: { kind: 'audio', container: 'mp3' } });
    out.push({ label: 'M4A audio', ext: 'm4a', value: { kind: 'audio', container: 'm4a' } });
  }
  return out;
}

function defaultChoice(choices) {
  if (AUDIO_FORMATS.includes(settings.container)) {
    const aud = choices.findIndex(c => c.ext === settings.container);
    if (aud >= 0) return aud;
    const mp3 = choices.findIndex(c => c.ext === 'mp3');
    if (mp3 >= 0) return mp3;
  }
  const hls = choices.map((c, i) => [c, i]).filter(([c]) => c.value.variantUrl);
  if (hls.length) {
    const fit = hls.find(([c]) => !settings.height || !c.value.height || c.value.height <= settings.height);
    return (fit || hls.at(-1))[1];
  }
  const same = choices.map((c, i) => [c, i]).filter(([c]) => c.ext === settings.container && c.value.kind === 'video');
  if (!same.length) return 0;
  const fit = same.find(([c]) => !settings.height || !c.value.height || c.value.height <= settings.height);
  return (fit || same.at(-1))[1];
}

const TAGS = { ytdlp: 'YT-DLP', hls: 'HLS', dash: 'DASH', file: 'FILE' };
const tagFor = item => (item.playlist ? 'PLAYLIST' : TAGS[item.kind]);
const isBusy = job => job && ['starting', 'running', 'paused', 'queued'].includes(job.state);
const isAudioFile = item => /^(mp3|m4a|aac|ogg|oga|opus|flac|wav|weba)$/i.test(item.ext || '') || /^audio\//i.test(item.ctype || '');
const choiceIndexFor = (st, choices) => (st.userPicked && st.choice != null && st.choice < choices.length)
  ? st.choice : Math.max(0, defaultChoice(choices));

// ---------- rendering ----------
const primary = () => items.filter(i => (i.kind === 'ytdlp') === (mode === 'ytdlp'));
const secondary = () => items.filter(i => (i.kind === 'ytdlp') !== (mode === 'ytdlp'));

function render() {
  paintMode();
  listEl.replaceChildren();
  const shown = primary(), more = secondary();

  // Queue control bar whenever jobs are queued or the queue is paused.
  const queuedJobs = [...jobsByItem.values()].filter(j => j.state === 'queued');
  if (queuedJobs.length || queuePaused) {
    listEl.append(el('div', { className: 'queue-bar' },
      el('span', { textContent: queuePaused ? `Queue paused (${queuedJobs.length} waiting)` : `${queuedJobs.length} in queue` }),
      el('button', {
        className: 'link',
        textContent: queuePaused ? 'Resume queue' : 'Pause queue',
        onclick: async () => {
          queuePaused = !queuePaused;
          render();
          const r = await send({ type: 'setQueuePaused', paused: queuePaused }).catch(() => null);
          if (r && typeof r.queuePaused === 'boolean') { queuePaused = r.queuePaused; render(); }
        },
      })));
  }

  if (!shown.length && !more.length) {
    const empty = el('div', { className: 'empty-state' }, el('img', { className: 'empty-logo', src: 'icons/icon48.png', alt: '' }));
    if (mode === 'ytdlp') {
      empty.append(el('div', { textContent: locked ? 'Open a YouTube video or playlist to download it.' : 'Nothing for yt-dlp on this page.' }),
        el('div', { className: 'empty-actions' },
          el('button', { className: 'link', textContent: 'Paste URL', onclick: openPasteBar })));
    } else {
      const asked = items.some(i => i.kind === 'ytdlp');
      empty.append(el('div', { textContent: 'No video found on this page yet.' }),
        el('div', { textContent: 'Start playing it, then look again.' }),
        el('div', { className: 'empty-actions' },
          el('button', { className: 'link', textContent: 'Scan the page again', onclick: () => tab && send({ type: 'rescan', tabId: tab.id }) }),
          asked ? null : el('button', { className: 'link', textContent: 'Ask yt-dlp', title: 'Let yt-dlp read this page (without switching modes)',
            onclick: () => tab && send({ type: 'probe', tabId: tab.id, url: tab.url, title: tab.title }) }),
          el('button', { className: 'link', textContent: 'Paste URL', onclick: openPasteBar })));
    }
    listEl.append(empty);
  }

  // Multi-video bulk bar with duplicate awareness.
  const downloadable = shown.filter(i => !i.encrypted && !i.playlist);
  if (downloadable.length >= 2) {
    const unstarted = downloadable.filter(i => !isBusy(jobsByItem.get(i.id)) && jobsByItem.get(i.id)?.state !== 'done');
    const fresh = settings.skipHistoryDuplicates ? unstarted.filter(i => !isInHistory(i.url)) : unstarted;
    const skippedCount = unstarted.length - fresh.length;
    const targets = fresh.length ? fresh : unstarted;
    const btnLabel = !unstarted.length
      ? 'All started'
      : fresh.length && skippedCount > 0
      ? `Download new (${fresh.length})`
      : `Download all (${targets.length})`;
    listEl.append(el('div', { className: 'bulk' },
      el('span', { textContent: `${downloadable.length} videos on this page${skippedCount > 0 ? ` · ${skippedCount} in history` : ''}` }),
      el('button', {
        className: 'link', textContent: btnLabel, disabled: !targets.length,
        onclick: () => { targets.forEach(i => startDownload(i)); render(); },
      })));
  }

  for (const item of shown) listEl.append(card(item));
  if (more.length) {
    listEl.append(el('div', { className: 'section-head', textContent: mode === 'ytdlp' ? 'Also found on this page' : 'From yt-dlp' }));
    for (const item of more) listEl.append(card(item));
  }
  if (settings.showOtherTabDownloads !== false) {
    const currentIds = new Set(items.map(i => i.id));
    const otherJobs = [...jobsByItem.values()].filter(j => !currentIds.has(j.itemId) && isBusy(j));
    if (otherJobs.length) {
      listEl.append(el('div', { className: 'section-head', textContent: 'Active downloads (other tabs)' }));
      for (const j of otherJobs) listEl.append(otherJobCard(j));
    }
  }
}

function otherJobCard(job) {
  const prog = el('div', { className: 'prog', hidden: true });
  const node = el('div', { className: 'other-job' },
    el('div', { className: 'other-title', textContent: job.title || job.url || 'Download', title: job.title || job.url || '' }),
    prog);
  node.dataset.id = job.itemId;
  paintJob(node, job.itemId);
  return node;
}

function paintMode() {
  const box = $('mode');
  box.classList.toggle('locked', locked);
  box.title = locked ? 'YouTube always downloads with yt-dlp' : '';
  for (const b of box.querySelectorAll('button')) {
    b.setAttribute('aria-checked', String(b.dataset.mode === mode));
    b.disabled = locked || !/^https?:/.test(tab?.url || '');
  }
}

function renderPlaylistPicker(item, st) {
  const entries = item.entries || [];
  const total = item.count || entries.length || 0;
  const skipDup = st.skipDup ?? settings.skipHistoryDuplicates;
  const defaultPlaceholder = total ? `1-${total} (all)` : 'e.g. 1-10, 15';
  const rangeIn = el('input', {
    className: 'pl-range',
    placeholder: st.playlistNone ? 'Select videos…' : defaultPlaceholder,
    value: st.playlistRange || '',
    title: 'Video numbers or ranges, e.g. 1-10 or 1,3,5-8 (empty = all)',
  });
  const selectedSet = () => {
    if (st.playlistNone) return new Set();
    const raw = (st.playlistRange || '').trim();
    if (!raw) return new Set(entries.map(e => e.index));
    return new Set(expandRanges(raw, Math.max(total, entries.length)));
  };

  let listBox = null;
  const syncCheckboxes = () => {
    if (!listBox) return;
    const sel = selectedSet();
    for (const cb of listBox.querySelectorAll('input[type="checkbox"]')) {
      cb.checked = sel.has(Number(cb.dataset.idx));
    }
  };

  rangeIn.oninput = () => {
    st.playlistNone = false;
    rangeIn.placeholder = defaultPlaceholder;
    st.playlistRange = rangeIn.value;
    const clean = rangeIn.value.replace(/\s+/g, '');
    rangeIn.classList.toggle('bad', !!clean && !RANGE_RE.test(clean));
    syncCheckboxes();
  };

  const setIndices = indices => {
    if (!indices.length) {
      st.playlistNone = true;
      st.playlistRange = '';
      rangeIn.value = '';
      rangeIn.placeholder = 'Select videos…';
      rangeIn.classList.remove('bad');
      syncCheckboxes();
      return;
    }
    st.playlistNone = false;
    rangeIn.placeholder = defaultPlaceholder;
    const allCount = Math.max(entries.length, total);
    st.playlistRange = (indices.length === allCount && indices[0] === 1 && indices.at(-1) === allCount)
      ? ''
      : compressRanges(indices);
    rangeIn.value = st.playlistRange;
    rangeIn.classList.remove('bad');
    syncCheckboxes();
  };

  const skipBox = el('input', { type: 'checkbox', checked: skipDup });
  skipBox.onchange = () => { st.skipDup = skipBox.checked; };

  const head = el('div', { className: 'pl-head' },
    'Items:', rangeIn,
    entries.length ? el('button', { className: 'link', textContent: 'All', onclick: () => setIndices(entries.map(e => e.index)) }) : null,
    entries.length ? el('button', { className: 'link', textContent: 'None', onclick: () => setIndices([]) }) : null,
    entries.length && entries.some(e => isInHistory(e.url, e.id))
      ? el('button', { className: 'link', textContent: 'New only', onclick: () => setIndices(entries.filter(e => !isInHistory(e.url, e.id)).map(e => e.index)) })
      : null,
    el('button', { className: 'link', textContent: 'Close', onclick: () => { st.pickingPlaylist = false; render(); } }));

  const dupRow = el('label', { className: 'pl-dup' }, skipBox, 'Skip videos already in download history');

  if (entries.length) {
    const sel = selectedSet();
    listBox = el('div', { className: 'pl-list' }, ...entries.map(e => {
      const cb = el('input', { type: 'checkbox', checked: sel.has(e.index) });
      cb.dataset.idx = String(e.index);
      cb.onchange = () => {
        const cur = selectedSet();
        if (cb.checked) cur.add(e.index); else cur.delete(e.index);
        setIndices([...cur].sort((a, b) => a - b));
      };
      const saved = isInHistory(e.url, e.id);
      return el('label', { className: 'pl-row' + (saved ? ' saved' : '') },
        cb,
        el('span', { className: 'pl-idx', textContent: String(e.index).padStart(2, '0') }),
        el('span', { className: 'pl-t', textContent: e.title, title: e.title }),
        saved ? el('span', { className: 'pl-saved', textContent: 'saved' }) : null,
        e.duration ? el('span', { className: 'pl-dur', textContent: fmtDur(e.duration) }) : null);
    }));
  }

  return el('div', { className: 'pl-picker' }, head, dupRow, listBox);
}

function card(item) {
  const st = uiFor(item.id);
  const choices = choicesFor(item);
  const choiceIdx = choiceIndexFor(st, choices);
  const choice = choices[choiceIdx];
  const name = st.name ?? item.title;

  const thumbUrl = [item.thumbnail, pageThumb].find(u => /^(https?:|data:image\/)/i.test(u || '')) || '';
  const fallbackIcon = () => icon(isAudioFile(item) ? 'music' : 'play');
  const thumb = el('div', { className: 'thumb' + (thumbUrl ? '' : ' empty') });
  if (thumbUrl) {
    const img = el('img', { className: 'thumb-img', src: thumbUrl, alt: '', referrerPolicy: 'no-referrer' });
    img.onerror = () => { img.remove(); thumb.classList.add('empty'); thumb.prepend(fallbackIcon()); };
    thumb.append(img);
  } else {
    thumb.append(fallbackIcon());
  }
  const badges = el('div', { className: 'badges' });
  const favImg = el('img', { src: favicon(item.pageUrl || item.url), alt: '' });
  favImg.onerror = () => { favImg.remove(); if (!badges.children.length) badges.remove(); };
  badges.append(favImg);
  if (item.live) badges.append(el('span', { textContent: 'LIVE' }));
  else if (item.duration) badges.append(el('span', { textContent: fmtDur(item.duration) }));
  thumb.append(badges);

  const top = el('div', { className: 'top' }, el('span', { className: 'tag', textContent: tagFor(item) }));
  if (st.editing) {
    const input = el('input', { className: 'title-input', value: name });
    const commit = () => { st.name = input.value.trim() || item.title; st.editing = false; render(); };
    input.onkeydown = e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { st.editing = false; render(); } };
    input.onblur = commit;
    top.append(input);
    queueMicrotask(() => { input.focus(); input.select(); });
  } else {
    top.append(el('span', { className: 'title', title: item.url, textContent: item.playlist ? `${name}/` : name + (choice.ext ? '.' + choice.ext : '') }));
  }

  const x = el('button', { className: 'x', title: 'Remove from list', onclick: () => send({ type: 'remove', tabId: tab.id, itemId: item.id }) }, icon('close'));

  // notes (loading / errors / warnings / playlist info / history indicator)
  let note = null;
  if (item.kind === 'ytdlp' && item.infoState === 'loading') {
    note = el('div', { className: 'note', textContent: item.playlist ? 'Reading the playlist…' : 'Reading available qualities…' });
  }
  if (item.playlist && item.infoState === 'ready') {
    const rangeTxt = (st.playlistRange || '').trim();
    note = el('div', { className: 'note' },
      `${rangeTxt ? `Items ${rangeTxt}` : 'Whole playlist'} · ${item.count || '?'} video${item.count === 1 ? '' : 's'}${item.uploader ? ` · ${item.uploader}` : ''} · `,
      el('a', { textContent: st.pickingPlaylist ? 'Hide picker' : 'Pick videos…', onclick: () => { st.pickingPlaylist = !st.pickingPlaylist; render(); } }));
  }
  if (item.kind === 'ytdlp' && item.infoState === 'error') {
    note = el('div', { className: 'note err' }, item.infoError + ' ',
      OUTDATED.test(item.infoError) ? updateLink() : null, OUTDATED.test(item.infoError) ? ' · ' : null,
      item.needsCookies ? el('a', { textContent: 'Retry with cookies', onclick: () => send({ type: 'retryInfo', tabId: tab.id, itemId: item.id, forceCookies: true }) }) : null,
      item.needsCookies ? ' · ' : null,
      el('a', { textContent: 'Retry', onclick: () => send({ type: 'retryInfo', tabId: tab.id, itemId: item.id }) }));
  }
  if (item.kind === 'hls' && item.live) note = el('div', { className: 'note', textContent: 'Live stream — saves the part that’s available right now.' });
  if (item.encryption === 'aes-128') note = el('div', { className: 'note', textContent: 'AES-128 encrypted — decrypted while downloading.' });
  if (item.encrypted) note = el('div', { className: 'note err', textContent: 'DRM-protected (Widevine / PlayReady / FairPlay) — can’t be downloaded.' });
  if (item.kind === 'dash' && !item.encrypted) {
    note = el('div', { className: 'note', textContent: item.live ? 'Live DASH stream — joined with yt-dlp.' : 'MPEG-DASH stream — video and audio joined with yt-dlp.' });
  }
  if (item.kind === 'ytdlp' && item.infoState === 'error' && !locked) {
    note.append(' · ', el('a', { textContent: 'Use Scraper instead', onclick: () => setMode('scraper') }));
  }
  if (!note && !item.playlist && isInHistory(item.url)) {
    note = el('div', { className: 'note', textContent: 'Already in download history' });
  }

  const select = el('select', { title: 'Format and quality' });
  choices.forEach((c, i) => select.append(el('option', { value: i, textContent: c.label, selected: i === choiceIdx })));
  select.onchange = () => { st.choice = Number(select.value); st.userPicked = true; render(); };

  const job = jobsByItem.get(item.id);
  const busy = isBusy(job);
  const disabled = item.encrypted || busy;
  const dl = el('button', { className: 'dl', disabled, onclick: () => startDownload(item) }, icon('download'), 'Download');
  const more = el('button', { className: 'more', title: 'More', disabled: item.encrypted, onclick: e => openItemMenu(e, item) }, icon('chevron'));

  const actions = el('div', { className: 'actions' },
    el('button', { className: 'sq', title: 'Rename', onclick: () => { st.editing = true; render(); } }, icon('pencil')),
    el('label', { className: 'fmt' }, select),
    el('div', { className: 'split' }, dl, more));

  let clip = null;
  if (st.clipping) {
    const from = el('input', { className: 'time', placeholder: '0:00', value: st.from || '', title: 'Start (e.g. 1:20 or 1:02:05)' });
    const to = el('input', { className: 'time', placeholder: 'end', value: st.to || '', title: 'End (leave empty for the end)' });
    const bad = v => v && !/^(\d{1,3}:)?(\d{1,2}:)?\d{1,2}(\.\d+)?$/.test(v.trim());
    const go = el('button', { className: 'link', textContent: 'Download section', onclick: () => {
      st.from = from.value.trim(); st.to = to.value.trim();
      if (bad(st.from) || bad(st.to) || (!st.from && !st.to)) { from.classList.toggle('bad', bad(st.from) || (!st.from && !st.to)); to.classList.toggle('bad', bad(st.to)); return; }
      startDownload(item, { section: { start: st.from || '0', end: st.to || 'inf' } });
    } });
    from.oninput = () => { st.from = from.value; from.classList.remove('bad'); };
    to.oninput = () => { st.to = to.value; to.classList.remove('bad'); };
    const onClipKey = e => {
      if (e.key === 'Enter') { e.preventDefault(); go.click(); }
      if (e.key === 'Escape') { e.preventDefault(); st.clipping = false; render(); }
    };
    from.onkeydown = to.onkeydown = onClipKey;
    clip = el('div', { className: 'clip' }, 'From', from, 'to', to, go,
      el('button', { className: 'link', textContent: 'Close', onclick: () => { st.clipping = false; render(); } }));
  }

  const plPicker = item.playlist && st.pickingPlaylist ? renderPlaylistPicker(item, st) : null;

  const preview = st.preview && item.kind === 'file'
    ? (isAudioFile(item)
      ? el('audio', { className: 'preview preview-audio', src: item.url, controls: true, autoplay: true, preload: 'metadata' })
      : el('video', { className: 'preview', src: item.url, controls: true, muted: true, autoplay: true, preload: 'metadata' }))
    : null;

  const prog = el('div', { className: 'prog', hidden: true });
  const node = el('div', { className: 'card' + ((preview || plPicker) ? ' with-preview' : '') }, thumb,
    el('div', { className: 'body' }, top, note, actions, clip, plPicker, prog, preview), x);
  node.dataset.id = item.id;
  paintJob(node, item.id);
  return node;
}

function paintJob(node, itemId) {
  const job = jobsByItem.get(itemId);
  const prog = node.querySelector('.prog');
  if (!job) { prog.hidden = true; return; }
  prog.hidden = false;
  prog.className = 'prog' + (job.state === 'done' ? ' done' : job.state === 'error' ? ' error' : '');
  prog.replaceChildren();
  if (job.state === 'done') {
    prog.append(el('span', { className: 'txt', textContent: '✓ Saved' + (job.warning ? ` · ${job.warning}` : ''), title: job.file || '' }));
    if (job.file || job.downloadId != null) prog.append(el('button', { className: 'link', textContent: 'Show file', onclick: () => showFile(job) }));
  } else if (job.state === 'error') {
    prog.append(el('span', { className: 'txt', textContent: job.text, title: job.text }));
    if (OUTDATED.test(job.text || '')) prog.append(updateLink());
    if (job.needsCookies && job.jobId && job.canRetry) {
      prog.append(el('button', { className: 'link', textContent: 'Retry with cookies', onclick: () => retryJob(itemId, job.jobId, true) }));
    }
    if (job.jobId && job.canRetry && job.text !== 'Cancelled') {
      prog.append(el('button', { className: 'link', textContent: 'Retry', onclick: () => retryJob(itemId, job.jobId, false) }));
    }
  } else {
    const indet = job.state === 'starting' || (job.state === 'running' && (!job.percent || job.percent >= 100));
    const bar = el('div', { className: 'bar' + (indet ? ' indet' : '') }, el('i'));
    bar.firstChild.style.width = `${Math.max(2, Math.min(100, job.percent || 0))}%`;
    const pct = job.percent && job.percent < 100 ? `${job.percent.toFixed(0)}%` : '';
    const text = [pct, job.text].filter(Boolean).join(' · ') || (job.percent ? `${job.percent.toFixed(0)}%` : '');
    prog.append(bar, el('span', { className: 'txt', textContent: text, title: text }));
    if (job.canPause && job.state === 'running') {
      prog.append(el('button', { className: 'cancel', title: 'Pause', onclick: () => send({ type: 'pauseJob', jobId: job.jobId }) }, icon('pause')));
    } else if (job.canPause && job.state === 'paused') {
      prog.append(el('button', { className: 'cancel', title: 'Resume', onclick: () => send({ type: 'resumeJob', jobId: job.jobId }) }, icon('play')));
    }
    prog.append(el('button', { className: 'cancel', title: 'Cancel', onclick: () => send({ type: 'cancel', jobId: job.jobId }) }, icon('close')));
  }
  const dl = node.querySelector('.dl');
  const item = items.find(i => i.id === itemId);
  if (dl) dl.disabled = !!item?.encrypted || isBusy(job);
}

// ---------- actions ----------
const send = msg => chrome.runtime.sendMessage(msg);

const OUTDATED = /yt-dlp may be out of date/;
let ytdlpUpdate = null;
function updateLink() {
  if (ytdlpUpdate) return el('span', { textContent: ytdlpUpdate.busy ? 'Updating yt-dlp…' : ytdlpUpdate.text });
  return el('a', { textContent: 'Update yt-dlp', onclick: async () => {
    ytdlpUpdate = { busy: true };
    render();
    const r = await send({ type: 'updateYtdlp' }).catch(e => ({ ok: false, text: e.message }));
    ytdlpUpdate = { text: r?.ok ? `${r.text || 'Updated'} — now try again` : (r?.text || r?.error || 'Update failed') };
    render();
  } });
}

async function retryJob(itemId, jobId, forceCookies = false) {
  const prev = jobsByItem.get(itemId);
  if (prev) jobsByItem.set(itemId, { ...prev, state: 'starting', text: 'Retrying…', percent: 0 });
  refreshCard(itemId);
  const res = await send({ type: 'retryJob', jobId, forceCookies }).catch(e => ({ error: e.message }));
  if (res?.error) jobsByItem.set(itemId, { ...jobsByItem.get(itemId), state: 'error', text: res.error });
  else if (res?.jobId) jobsByItem.set(itemId, { ...jobsByItem.get(itemId), jobId: res.jobId });
  refreshCard(itemId);
}

async function startDownload(item, overrides = {}) {
  const st = uiFor(item.id);
  const choices = choicesFor(item);
  const choice = overrides.choice || choices[choiceIndexFor(st, choices)] || choices[0];
  if (item.playlist && st.playlistNone) {
    st.pickingPlaylist = true;
    render();
    showToast('Pick at least one video to download');
    return;
  }
  const playlistRange = (st.playlistRange || '').replace(/\s+/g, '');
  if (item.playlist && playlistRange && !RANGE_RE.test(playlistRange)) {
    st.pickingPlaylist = true;
    render();
    showToast('Invalid playlist range (use e.g. 1-10 or 1,3,5)');
    return;
  }
  jobsByItem.set(item.id, { itemId: item.id, tabId: tab?.id, title: st.name ?? item.title, url: item.url, state: 'starting', text: 'Starting…', percent: 0 });
  refreshCard(item.id);
  const res = await send({
    type: 'download', tabId: tab.id, itemId: item.id, choice: choice.value,
    name: overrides.section ? `${st.name ?? item.title} (${[overrides.section.start, overrides.section.end].join('-').replace(/:/g, '.')})` : (st.name ?? item.title),
    saveAs: overrides.saveAs ?? settings.saveAs,
    engine: overrides.engine,
    section: overrides.section,
    playlistItems: item.playlist ? playlistRange : '',
    skipDuplicates: item.playlist ? (st.skipDup ?? settings.skipHistoryDuplicates) : undefined,
    forceCookies: !!overrides.forceCookies,
  });
  if (res?.error) jobsByItem.set(item.id, { ...jobsByItem.get(item.id), state: 'error', text: res.error });
  else jobsByItem.set(item.id, { ...jobsByItem.get(item.id), jobId: res.jobId });
  refreshCard(item.id);
}

function refreshCard(itemId) {
  const node = listEl.querySelector(`[data-id="${CSS.escape(itemId)}"]`);
  if (node) paintJob(node, itemId);
}

function showFile(job) {
  if (job.downloadId != null) chrome.downloads.show(job.downloadId);
  else if (job.file) send({ type: 'reveal', path: job.file });
}

function openMenu(anchor, entries) {
  menuEl.replaceChildren(...entries.map(([ic, label, fn]) =>
    el('button', { onclick: () => { closeMenu(); fn(); } }, icon(ic), label)));
  menuEl.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = menuEl.offsetWidth, h = menuEl.offsetHeight;
  menuEl.style.left = `${Math.max(4, Math.min(r.right - w, innerWidth - w - 4))}px`;
  menuEl.style.top = `${r.bottom + h + 4 > innerHeight ? Math.max(4, r.top - h - 4) : r.bottom + 4}px`;
}
function closeMenu() { menuEl.hidden = true; }
document.addEventListener('mousedown', e => { if (!menuEl.contains(e.target)) closeMenu(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!menuEl.hidden) { e.preventDefault(); closeMenu(); return; }
  if (!viewEl.hidden && !document.activeElement?.matches('input, select')) { e.preventDefault(); hideView(); }
});

let toastTimer = null;
function showToast(text) {
  let t = document.querySelector('.toast');
  if (!t) { t = el('div', { className: 'toast' }); document.body.append(t); }
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}

function openItemMenu(e, item) {
  e.stopPropagation();
  const busy = isBusy(jobsByItem.get(item.id));
  const entries = [];
  if (!busy) {
    entries.push(['download', 'Download', () => startDownload(item)]);
    if (item.playlist) {
      entries.push(['list', uiFor(item.id).pickingPlaylist ? 'Hide video picker' : 'Pick videos / range…', () => {
        const s = uiFor(item.id);
        s.pickingPlaylist = !s.pickingPlaylist;
        render();
      }]);
    }
    if (item.kind === 'file' || item.kind === 'hls') {
      entries.push(['save', 'Save as…', () => startDownload(item, { saveAs: true })]);
      entries.push(['download', 'Download with yt-dlp', () => startDownload(item, { engine: 'ytdlp' })]);
    }
    if (!isAudioFile(item) && !item.live) {
      entries.push(['music', 'Download audio only (MP3)', () => startDownload(item, { choice: { value: { kind: 'audio', container: 'mp3' } } })]);
    }
    if ((item.kind === 'ytdlp' || item.kind === 'dash') && (!settings.ytdlpCookies || (locked && !settings.ytCookies))) {
      entries.push(['cookie', 'Download with my cookies', () => startDownload(item, { forceCookies: true })]);
    }
    if (!item.live && !item.playlist) {
      entries.push(['clock', 'Download a section…', () => { uiFor(item.id).clipping = true; render(); }]);
    }
  }
  if (item.kind === 'file') {
    entries.push(['play', uiFor(item.id).preview ? 'Hide preview' : 'Preview', async () => {
      const s = uiFor(item.id);
      s.preview = !s.preview;
      if (s.preview) await send({ type: 'previewRule', pageUrl: item.pageUrl, url: item.url }).catch(() => {});
      else if (![...ui.values()].some(x => x.preview)) send({ type: 'previewRule', pageUrl: '', url: '' }).catch(() => {});
      render();
    }]);
  }
  entries.push(['link', 'Copy URL', () => navigator.clipboard.writeText(item.url).then(() => showToast('URL copied'), () => showToast('Couldn’t copy URL'))]);
  entries.push(['pencil', 'Rename', () => { uiFor(item.id).editing = true; render(); }]);
  entries.push(['trash', 'Remove from list', () => send({ type: 'remove', tabId: tab.id, itemId: item.id })]);
  openMenu(e.currentTarget, entries);
}

// ---------- paste URL bar ----------
const pasteBar = $('pasteBar');
function closePasteBar() { pasteBar.hidden = true; pasteBar.replaceChildren(); }
async function openPasteBar() {
  if (!tab) return;
  hideView();
  if (!pasteBar.hidden) { pasteBar.querySelector('input')?.focus(); return; }
  const input = el('input', { type: 'url', placeholder: 'Paste video or playlist URL…' });
  const submit = async () => {
    const url = input.value.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) { input.classList.add('bad'); input.focus(); return; }
    addBtn.disabled = true;
    const res = await send({ type: 'addUrl', tabId: tab.id, url }).catch(e => ({ error: e.message }));
    addBtn.disabled = false;
    if (res?.error) { input.classList.add('bad'); showToast(res.error); return; }
    closePasteBar();
    showToast('Added to list');
  };
  const addBtn = el('button', { className: 'paste-go', textContent: 'Add', onclick: submit });
  const closeBtn = el('button', { className: 'paste-x', title: 'Close', onclick: closePasteBar }, icon('close'));
  input.oninput = () => input.classList.remove('bad');
  input.onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
    if (e.key === 'Escape') { e.preventDefault(); closePasteBar(); }
  };
  pasteBar.replaceChildren(input, addBtn, closeBtn);
  pasteBar.hidden = false;
  input.focus();
  try {
    const clip = (await navigator.clipboard.readText()).trim();
    if (/^https?:\/\/\S+$/i.test(clip) && !input.value && !pasteBar.hidden) {
      input.value = clip;
      input.select();
    }
  } catch { /* clipboard permission not granted or empty */ }
}

// ---------- views: settings / history / help ----------
let activeView = null;
const VIEW_BTNS = { settings: 'btnSettings', history: 'btnHistory', help: 'btnHelp' };
function paintViewBtns() {
  for (const [k, id] of Object.entries(VIEW_BTNS)) $(id).classList.toggle('on', activeView === k);
}
function showView(title, ...content) {
  closePasteBar();
  listEl.hidden = true;
  viewEl.hidden = false;
  viewEl.replaceChildren(el('div', { className: 'view-head' },
    el('button', { title: 'Back', onclick: hideView }, icon('back')), title), ...content.filter(c => c != null));
  paintViewBtns();
}
function hideView() { activeView = null; viewEl.hidden = true; listEl.hidden = false; paintViewBtns(); }

function settingsView() {
  activeView = 'settings';
  const saveAs = el('input', { type: 'checkbox', checked: settings.saveAs });
  const container = el('select');
  for (const [v, l] of [
    ['mp4', 'MP4 (video)'], ['webm', 'WEBM (video)'], ['mkv', 'MKV (video)'],
    ['mp3', 'MP3 (audio)'], ['m4a', 'M4A (audio)'], ['opus', 'OPUS (audio)'], ['flac', 'FLAC (audio)'], ['wav', 'WAV (audio)'],
  ]) container.append(el('option', { value: v, textContent: l, selected: settings.container === v }));

  const height = el('select');
  for (const h of [0, 2160, 1440, 1080, 720, 480, 360]) height.append(el('option', { value: h, textContent: h ? `${h}p` : 'Best available', selected: settings.height === h }));
  const otherMode = el('select');
  for (const [v, l] of [['scraper', 'Scraper (browser + cookies)'], ['ytdlp', 'yt-dlp']]) otherMode.append(el('option', { value: v, textContent: l, selected: settings.otherMode === v }));

  const sbVal = settings.sponsorblock === true ? 'sponsor' : (!settings.sponsorblock ? 'off' : settings.sponsorblock);
  const sponsorblock = el('select');
  for (const [v, l] of [['off', 'Off'], ['sponsor', 'Sponsors only'], ['default', 'Sponsors + intros/outros/promos']]) {
    sponsorblock.append(el('option', { value: v, textContent: l, selected: sbVal === v }));
  }

  const box = checked => el('input', { type: 'checkbox', checked: !!checked });
  const cookies = box(settings.ytdlpCookies), ytCookies = box(settings.ytCookies), subs = box(settings.subs),
    thumbnail = box(settings.thumbnail), metadata = box(settings.metadata !== false), remuxTs = box(settings.remuxTs),
    playlists = box(settings.playlists), skipHistoryDuplicates = box(settings.skipHistoryDuplicates),
    neverSaveHistory = box(settings.saveHistory === false),
    showOtherTabDownloads = box(settings.showOtherTabDownloads !== false);
  const subLangs = el('input', { className: 'text-in', value: settings.subLangs || 'en.*', placeholder: 'en.*', title: 'Languages, comma-separated (yt-dlp patterns), e.g. en.*,de,fr' });
  const subfolder = el('input', { className: 'text-in', value: settings.subfolder || '', placeholder: '(none)', title: 'A folder inside Downloads, e.g. Videos or Videos/Courses' });
  const maxActive = el('select');
  for (const n of [1, 2, 3, 4, 5]) maxActive.append(el('option', { value: n, textContent: String(n), selected: (settings.maxActive || 3) === n }));
  const sync = () => { ytCookies.disabled = !cookies.checked; subLangs.disabled = !subs.checked; };
  sync();
  const save = async () => {
    sync();
    const prevContainer = settings.container, prevHeight = settings.height;
    const langs = subLangs.value.replace(/\s+/g, '');
    subLangs.classList.toggle('bad', !!langs && !/^[A-Za-z0-9.*,_-]{1,100}$/.test(langs));
    settings = {
      ...settings, saveAs: saveAs.checked, container: container.value, height: Number(height.value), otherMode: otherMode.value,
      ytdlpCookies: cookies.checked, ytCookies: ytCookies.checked, subs: subs.checked,
      thumbnail: thumbnail.checked, metadata: metadata.checked, remuxTs: remuxTs.checked,
      sponsorblock: sponsorblock.value, playlists: playlists.checked,
      skipHistoryDuplicates: skipHistoryDuplicates.checked,
      maxActive: Number(maxActive.value),
      saveHistory: !neverSaveHistory.checked,
      showOtherTabDownloads: showOtherTabDownloads.checked,
      subLangs: /^[A-Za-z0-9.*,_-]{1,100}$/.test(langs) ? langs : 'en.*',
      subfolder: subfolder.value.trim().replace(/^[\\/]+|[\\/]+$/g, ''),
    };
    await chrome.storage.local.set({ settings });
    if (settings.container !== prevContainer || settings.height !== prevHeight) {
      for (const s of ui.values()) { delete s.choice; delete s.userPicked; }
    }
    render();
  };
  for (const c of [saveAs, container, height, otherMode, cookies, ytCookies, subs, thumbnail, metadata, remuxTs, sponsorblock, playlists, skipHistoryDuplicates, neverSaveHistory, showOtherTabDownloads, maxActive, subLangs, subfolder]) c.onchange = save;
  for (const c of [subLangs, subfolder]) c.oninput = save;

  const forget = el('button', { className: 'link', textContent: 'Forget per-site choices', onclick: async () => {
    await chrome.storage.local.set({ siteModes: {} });
    forget.textContent = 'Forgotten';
  } });

  const exportCookiesBtn = el('button', {
    className: 'link',
    textContent: 'Export this site’s cookies.txt (for Telegram bot)',
    disabled: !/^https?:/.test(tab?.url || ''),
    onclick: async () => {
      if (!tab?.url) return;
      const r = await send({ type: 'exportCookies', tabId: tab.id, url: tab.url }).catch(e => ({ error: e.message }));
      if (r?.error) return showToast(r.error);
      const blobUrl = URL.createObjectURL(new Blob([r.text], { type: 'text/plain' }));
      await chrome.downloads.download({ url: blobUrl, filename: r.filename, conflictAction: 'uniquify', saveAs: true }).catch(() => {});
      setTimeout(() => URL.revokeObjectURL(blobUrl), 30_000);
      showToast(`Exported ${r.count} cookies — delete the file once the bot has it`);
    },
  });
  // The exported file is a working login (session cookies included): say so where the button is.
  const exportCookiesNote = el('div', {
    className: 'note',
    textContent: 'This file is your login for this site: anyone who has it can use your account. '
      + 'Give it only to your own bot, and delete it afterwards.',
  });

  const status = el('span', { className: 'status', textContent: 'Checking…' });
  const updateBtn = el('button', { className: 'link', textContent: 'Update yt-dlp', disabled: true });
  const checkHelper = async () => {
    status.className = 'status';
    status.textContent = 'Checking…';
    const r = await send({ type: 'helperStatus' }).catch(e => ({ error: e.message }));
    if (r?.version && !r.problem) {
      status.textContent = `Connected · yt-dlp ${r.version}${r.ffmpeg ? ` · ffmpeg ${r.ffmpeg}` : ''}${r.jsRuntime ? ` · ${r.jsRuntime}` : ''}`;
      status.classList.add('ok');
      updateBtn.disabled = false;
    } else {
      status.textContent = r?.problem || r?.error || 'Not connected';
      status.classList.add('err');
      updateBtn.disabled = !r?.version;
    }
  };
  updateBtn.onclick = async () => {
    updateBtn.disabled = true;
    status.className = 'status';
    status.textContent = 'Updating yt-dlp… (this can take a minute)';
    const r = await send({ type: 'updateYtdlp' }).catch(e => ({ ok: false, text: e.message }));
    status.textContent = r?.text || r?.error || 'Update finished';
    status.classList.add(r?.ok ? 'ok' : 'err');
    setTimeout(() => { if (status.isConnected) checkHelper(); }, 1500);
  };

  showView('Settings',
    el('div', { className: 'panel' },
      el('label', { className: 'field' }, 'Preferred format', container),
      el('label', { className: 'field' }, 'Preferred quality', height)),
    el('div', { className: 'panel' },
      el('label', { className: 'field' }, 'Save in this folder inside Downloads', subfolder),
      el('label', { className: 'field' }, 'Downloads at the same time (the rest wait)', maxActive),
      el('label', { className: 'field' }, 'Skip videos already in download history', skipHistoryDuplicates),
      el('label', { className: 'field' }, 'Ask where to save (Scraper downloads)', saveAs),
      el('label', { className: 'field' }, 'Turn .ts stream downloads into .mp4 (needs the helper)', remuxTs),
      el('label', { className: 'field' }, 'Show active downloads from other tabs', showOtherTabDownloads),
      el('label', { className: 'field' }, 'Never save download history', neverSaveHistory)),
    el('div', { className: 'panel' },
      el('label', { className: 'field' }, 'Mode for sites other than YouTube', otherMode),
      forget),
    el('div', { className: 'panel' },
      el('div', { className: 'panel-title', textContent: 'yt-dlp & Post-Processing' }),
      el('label', { className: 'field' }, 'Give yt-dlp my browser cookies for the site', cookies),
      el('label', { className: 'field' }, '…also for YouTube (age-restricted, members-only)', ytCookies),
      el('label', { className: 'field' }, 'Offer playlists & channel tabs on YouTube', playlists),
      el('label', { className: 'field' }, 'Add subtitles to the video', subs),
      el('label', { className: 'field' }, '…in these languages', subLangs),
      el('label', { className: 'field' }, 'Embed cover art / thumbnail', thumbnail),
      el('label', { className: 'field' }, 'Embed title, artist & chapter metadata', metadata),
      el('label', { className: 'field' }, 'SponsorBlock (YouTube)', sponsorblock),
      exportCookiesBtn,
      exportCookiesNote,
      el('div', { className: 'field' }, status, updateBtn)),
    el('div', { className: 'note', textContent: 'The Scraper / yt-dlp switch at the bottom is remembered per site.' }));
  checkHelper();
}

function shortFile(path) {
  if (!path) return '';
  const sep = IS_WIN ? '\\' : '/';
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const dl = parts.findIndex(p => /^downloads$/i.test(p));
  if (dl >= 0 && dl < parts.length - 1) return parts.slice(dl + 1).join(sep);
  return parts.slice(-2).join(sep);
}

async function historyView() {
  activeView = 'history';
  const { history = [] } = await chrome.storage.local.get('history');
  syncHistoryIndex(history);
  if (activeView !== 'history') return;
  const removeEntry = async entry => {
    const { history: latest = [] } = await chrome.storage.local.get('history');
    const idx = latest.findIndex(h => h.time === entry.time && h.url === entry.url && h.file === entry.file);
    if (idx >= 0) {
      latest.splice(idx, 1);
      await chrome.storage.local.set({ history: latest });
    }
    historyView();
  };
  const rows = history.map(h => {
    const fileLabel = shortFile(h.file);
    const sub = [new Date(h.time).toLocaleString(), fileLabel].filter(Boolean).join(' · ');
    return el('div', { className: 'hist' },
      el('div', { className: 't' },
        el('div', { textContent: h.title, title: h.file || h.url }),
        el('div', { className: 'sub', textContent: sub, title: h.file || h.url })),
      el('div', { className: 'hist-actions' },
        h.file || h.downloadId != null ? el('button', { className: 'link', textContent: 'Show', onclick: () => showFile(h) }) : null,
        h.url ? el('button', { className: 'link', textContent: 'Copy URL', onclick: () => navigator.clipboard.writeText(h.url).then(() => showToast('URL copied'), () => showToast('Couldn’t copy URL')) }) : null,
        el('button', { className: 'del', title: 'Delete from history', onclick: () => removeEntry(h) }, icon('close'))));
  });
  const offNote = settings.saveHistory === false
    ? el('div', { className: 'note hist-off' },
      '“Never save download history” is enabled in ',
      el('a', { textContent: 'Settings', onclick: settingsView }), '.')
    : null;
  const clear = el('button', { className: 'link', textContent: 'Clear history', onclick: async () => { await chrome.storage.local.set({ history: [] }); historyView(); } });
  showView('History', offNote, el('div', { className: 'panel' }, ...(rows.length ? rows : [el('div', { className: 'note', textContent: settings.saveHistory === false ? 'Download history is turned off.' : 'Nothing downloaded yet.' })])),
    history.length ? clear : null);
}

function helpView() {
  activeView = 'help';
  const p = (...kids) => el('p', {}, ...kids);
  const ver = chrome.runtime.getManifest?.().version || '';
  const installCmd = IS_WIN ? 'powershell -ExecutionPolicy Bypass -File native\\install.ps1' : './native/install.sh';
  const copyText = (text, okMsg) => navigator.clipboard.writeText(text).then(() => showToast(okMsg), () => showToast('Couldn’t copy'));

  let lastHelper = null;
  const status = el('div', { className: 'status', textContent: 'Checking yt-dlp helper…' });
  const updateBtn = el('button', { className: 'link', textContent: 'Update yt-dlp', disabled: true });
  const recheckBtn = el('button', { className: 'link', textContent: 'Re-check' });
  const copyCmdBtn = el('button', { className: 'link', textContent: 'Copy install command', hidden: true,
    onclick: () => copyText(installCmd, 'Install command copied') });
  const diagBtn = el('button', { className: 'link', textContent: 'Copy diagnostics', onclick: () => {
    const info = [
      `Tako v${ver}`,
      `Mode: ${mode}${locked ? ' (locked)' : ''}`,
      `Helper: ${lastHelper?.version ? `v${lastHelper.helper || '?'} · yt-dlp ${lastHelper.version}${lastHelper.ffmpeg ? ` · ffmpeg ${lastHelper.ffmpeg}` : ''}${lastHelper.jsRuntime ? ` · ${lastHelper.jsRuntime}` : ''}` : (lastHelper?.problem || lastHelper?.error || 'not connected')}`,
      `Settings: container=${settings.container}, height=${settings.height}, otherMode=${settings.otherMode}, cookies=${settings.ytdlpCookies}, ytCookies=${settings.ytCookies}`,
    ].join('\n');
    copyText(info, 'Diagnostics copied');
  } });

  const checkHelper = async () => {
    status.className = 'status';
    status.textContent = 'Checking yt-dlp helper…';
    const r = await send({ type: 'helperStatus' }).catch(e => ({ error: e.message }));
    lastHelper = r;
    if (r?.version && !r.problem) {
      status.textContent = `Helper connected · yt-dlp ${r.version}${r.ffmpeg ? ` · ffmpeg ${r.ffmpeg}` : ''}${r.jsRuntime ? ` · ${r.jsRuntime}` : ''}`;
      status.classList.add('ok');
      updateBtn.disabled = false;
      copyCmdBtn.hidden = true;
    } else {
      status.textContent = r?.problem || r?.error || 'Helper not connected';
      status.classList.add('err');
      updateBtn.disabled = !r?.version;
      copyCmdBtn.hidden = false;
    }
  };
  recheckBtn.onclick = checkHelper;
  updateBtn.onclick = async () => {
    updateBtn.disabled = true;
    status.className = 'status';
    status.textContent = 'Updating yt-dlp… (this can take a minute)';
    const r = await send({ type: 'updateYtdlp' }).catch(e => ({ ok: false, text: e.message }));
    status.textContent = r?.text || r?.error || 'Update finished';
    status.classList.add(r?.ok ? 'ok' : 'err');
    setTimeout(() => { if (status.isConnected) checkHelper(); }, 1500);
  };

  const faq = (q, ...body) => el('details', { className: 'faq' }, el('summary', { textContent: q }), el('div', { className: 'faq-body' }, ...body));

  showView('Help',
    el('div', { className: 'panel help' },
      el('div', { className: 'help-brand' },
        el('img', { src: 'icons/icon32.png', alt: '' }),
        el('div', {}, el('b', { textContent: 'Tako Media Downloader' }), el('span', { textContent: ver ? `Version ${ver}` : '' })),
        el('button', { className: 'link help-settings', textContent: 'Open Settings', onclick: settingsView })),
      status,
      el('div', { className: 'help-actions' }, updateBtn, recheckBtn, copyCmdBtn, diagBtn)),
    el('div', { className: 'panel help' },
      el('div', { className: 'panel-title', textContent: 'Troubleshooting' }),
      faq('No video found on a page?',
        p('Start playing the video for a second, then click ', el('b', { textContent: 'Scan the page again' }), '. If the site uses a custom player, switch the bottom toggle to ', el('b', { textContent: 'yt-dlp' }), ' or paste the URL with the link button.')),
      faq('YouTube download fails or asks to sign in?',
        p('Click ', el('b', { textContent: 'Update yt-dlp' }), ' above if YouTube changed recently. For age-restricted or members-only videos, click ', el('b', { textContent: 'Retry with cookies' }), ' right on the card or enable YouTube cookies in Settings.')),
      faq('Helper not connected or FFmpeg moved?',
        p('Run ', el('code', { textContent: installCmd }), ' from the Tako folder, then reload Tako in your browser’s extensions page.')),
      faq('Why can’t Netflix / Disney+ / Prime Video be downloaded?',
        p('Those streams use Widevine / PlayReady / FairPlay DRM and cannot be downloaded. Standard ', el('b', { textContent: 'AES-128' }), ' HLS and unencrypted DASH streams work automatically.'))),
    el('div', { className: 'panel help' },
      el('div', { className: 'panel-title', textContent: 'Modes & Shortcuts' }),
      p(el('b', { textContent: 'Scraper' }), ' grabs video files, HLS, and DASH streams using your browser cookies. ', el('b', { textContent: 'yt-dlp' }), ' hands the page to yt-dlp (~1,800 sites, always used on YouTube).'),
      p(el('kbd', { textContent: 'Alt+Shift+D' }), ' opens Tako · ', el('b', { textContent: 'Pick videos…' }), ' selects playlist items/ranges · ', el('b', { textContent: 'Arrow next to Download' }), ' has Save as, MP3 audio, Section clip, Preview, and Copy URL.')));
  checkHelper();
}

// ---------- footer ----------
$('btnSettings').append(icon('gear'));
$('btnPaste').append(icon('link'));
$('btnHistory').append(icon('clock'));
$('btnFolder').append(icon('folder'));
$('btnClear').append(icon('trash'));
$('btnHelp').append(icon('help'));
$('btnSide').append(icon('side'));

$('btnSettings').onclick = () => (activeView === 'settings' ? hideView() : settingsView());
$('btnPaste').onclick = openPasteBar;
$('btnHistory').onclick = () => (activeView === 'history' ? hideView() : historyView());
$('btnHelp').onclick = () => (activeView === 'help' ? hideView() : helpView());
$('btnFolder').onclick = () => chrome.downloads.showDefaultFolder();
$('btnClear').onclick = () => {
  hideView();
  const hadPreview = [...ui.values()].some(x => x.preview);
  ui.clear();
  if (hadPreview) send({ type: 'previewRule', pageUrl: '', url: '' }).catch(() => {});
  if (tab) send({ type: 'clear', tabId: tab.id });
};
async function setMode(m) {
  if (locked || !/^https?:/.test(tab?.url || '')) return;
  hideView();
  mode = m;
  render();
  const res = await send({ type: 'setMode', tabId: tab.id, url: tab.url, title: tab.title, mode: m });
  if (res?.mode && res.mode !== mode) { mode = res.mode; render(); }
}
for (const b of $('mode').querySelectorAll('button')) b.onclick = () => setMode(b.dataset.mode);

const canSidePanel = !!chrome.sidePanel?.open || !!FIREFOX_SIDEBAR?.open;
if (!canSidePanel && !SIDE) {
  $('btnSide').hidden = true;
} else if (SIDE) {
  $('btnSide').title = 'Close side panel';
  $('btnSide').classList.add('on');
  $('btnSide').onclick = () => { if (FIREFOX_SIDEBAR?.close) FIREFOX_SIDEBAR.close(); else window.close(); };
} else if (FIREFOX_SIDEBAR?.open) {
  $('btnSide').onclick = () => { FIREFOX_SIDEBAR.open(); window.close(); };
} else {
  let ownWindow = null;
  chrome.windows.getCurrent().then(w => { ownWindow = w.id; }).catch(() => {});
  $('btnSide').onclick = async () => {
    const windowId = tab?.windowId ?? ownWindow;
    if (windowId == null) return;
    await chrome.sidePanel.open({ windowId }).catch(() => {});
    window.close();
  };
}

// ---------- live updates ----------
const interacting = () => [...ui.values()].some(s => s.editing || s.preview || s.pickingPlaylist)
  || !!document.activeElement?.matches('input, select');
let renderPending = false;
function scheduleRender() {
  if (interacting()) { renderPending = true; return; }
  renderPending = false;
  render();
}
document.addEventListener('focusout', () => {
  if (renderPending && !interacting()) { renderPending = false; render(); }
});
window.addEventListener('pagehide', () => {
  if ([...ui.values()].some(x => x.preview)) send({ type: 'previewRule', pageUrl: '', url: '' }).catch(() => {});
});

chrome.runtime.onMessage.addListener(msg => {
  if (!msg) return;
  if (msg.type === 'queueState') {
    queuePaused = !!msg.paused;
    scheduleRender();
    return;
  }
  if (msg.type !== 'job') return;
  const before = jobsByItem.get(msg.itemId)?.state;
  jobsByItem.set(msg.itemId, msg);
  const onThisTab = items.some(i => i.id === msg.itemId);
  if (!onThisTab && settings.showOtherTabDownloads !== false && msg.state !== before && msg.state === 'done') {
    showToast(`Saved: ${(msg.title || 'download').slice(0, 40)}`);
  }
  if (msg.state !== before && ['starting', 'running', 'paused', 'queued', 'done', 'error'].includes(msg.state)) {
    if (interacting()) { renderPending = true; refreshCard(msg.itemId); }
    else { renderPending = false; render(); }
  } else {
    refreshCard(msg.itemId);
  }
});

chrome.storage.session.onChanged.addListener(changes => {
  const c = tab && changes[`tab:${tab.id}`];
  if (!c) return;
  items = c.newValue?.items || [];
  scheduleRender();
});

chrome.storage.local.onChanged.addListener(changes => {
  if (changes.history) {
    syncHistoryIndex(changes.history.newValue || []);
    scheduleRender();
  }
  if (changes.settings?.newValue) {
    settings = { ...settings, ...changes.settings.newValue };
    scheduleRender();
  }
});

async function pageThumbnail(tabId) {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.querySelector('meta[property="og:image"], meta[name="twitter:image"]')?.content
        || document.querySelector('video[poster]')?.poster || '',
    });
    return r?.result || '';
  } catch { return ''; }
}

let loadSeq = 0;
async function load({ keepView = false } = {}) {
  const seq = ++loadSeq;
  const forced = Number(new URLSearchParams(location.search).get('tab'));
  const [nextTab] = forced ? [await chrome.tabs.get(forced).catch(() => null)] : await chrome.tabs.query({ active: true, currentWindow: true });
  if (seq !== loadSeq || !nextTab) return;
  tab = nextTab;
  if (!keepView) hideView();
  pageThumb = '';
  const res = await send({ type: 'list', tabId: tab.id, url: tab.url, title: tab.title });
  if (seq !== loadSeq) return;
  items = res?.items || [];
  mode = res?.mode || 'scraper';
  locked = !!res?.locked;
  queuePaused = !!res?.queuePaused;
  const liveJobs = (await send({ type: 'jobs' })) || [];
  if (seq !== loadSeq) return;
  const keepUi = new Set(items.map(i => i.id));
  const hadPreview = [...ui.values()].some(x => x.preview);
  for (const id of ui.keys()) if (!keepUi.has(id)) ui.delete(id);
  if (hadPreview && ![...ui.values()].some(x => x.preview)) send({ type: 'previewRule', pageUrl: '', url: '' }).catch(() => {});
  const liveIds = new Set(liveJobs.map(j => j.itemId));
  for (const [id, j] of jobsByItem) if (!keepUi.has(id) && !liveIds.has(id) && !isBusy(j)) jobsByItem.delete(id);
  for (const j of liveJobs) jobsByItem.set(j.itemId, j);
  render();
  const forTab = tab.id;
  pageThumbnail(forTab).then(t => { if (t && seq === loadSeq && tab?.id === forTab) { pageThumb = t; scheduleRender(); } });
}

(async () => {
  const local = await chrome.storage.local.get(['settings', 'history']);
  if (local.settings) settings = { ...settings, ...local.settings };
  syncHistoryIndex(local.history || []);
  await load();
  if (SIDE) {
    chrome.tabs.onActivated.addListener(() => load());
    chrome.tabs.onUpdated.addListener((id, info) => {
      if (id !== tab?.id) return;
      if (info.url) load();
      else if (info.status === 'complete' && !interacting()) load({ keepView: true });
    });
  }
})();
