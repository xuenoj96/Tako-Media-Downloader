// Minimal MPEG-DASH (.mpd) parser usable in service workers (no DOMParser), event pages, and Deno.
// Extracts stream type (static vs live), duration, DRM status, video/audio representations,
// estimated download sizes per quality, and referenced CDN hosts.

function decodeXml(s) {
  return String(s || '').replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, code) => {
    const low = code.toLowerCase();
    if (low === 'amp') return '&';
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    if (low.startsWith('#x')) return String.fromCodePoint(parseInt(low.slice(2), 16) || 0);
    if (low.startsWith('#')) return String.fromCodePoint(parseInt(low.slice(1), 10) || 0);
    return m;
  });
}

function parseXmlAttrs(raw) {
  const attrs = {};
  for (const m of raw.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const val = decodeXml(m[2] ?? m[3] ?? '');
    attrs[m[1]] = val;
    const local = m[1].includes(':') ? m[1].split(':').pop() : m[1];
    if (!(local in attrs)) attrs[local] = val;
  }
  return attrs;
}

// Lightweight non-validating XML tree builder (safe in MV3 service workers where DOMParser is absent).
export function parseXml(xml) {
  const clean = String(xml || '')
    .replace(/^\ufeff/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '');

  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const tokenRe = /<!\[CDATA\[([\s\S]*?)\]\]>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)(\s[^<>]*?)?(\/?)>|([^<]+)/g;

  for (const m of clean.matchAll(tokenRe)) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) {
      top.text += m[1];
    } else if (m[2] !== undefined) {
      const closeLocal = m[2].includes(':') ? m[2].split(':').pop() : m[2];
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === closeLocal) {
          stack.length = i;
          break;
        }
      }
    } else if (m[3] !== undefined) {
      const tag = m[3].includes(':') ? m[3].split(':').pop() : m[3];
      const node = { tag, rawTag: m[3], attrs: parseXmlAttrs(m[4] || ''), children: [], text: '' };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] !== undefined) {
      top.text += decodeXml(m[6]);
    }
  }
  return root.children[0] || null;
}

// ISO-8601 duration ("PT1H2M3.5S", "P0Y0M0DT10M0S") -> seconds.
export function parseIsoDuration(s) {
  if (!s || typeof s !== 'string') return 0;
  const m = s.trim().match(/^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
  if (!m) return 0;
  const [, y, mo, w, d, h, min, sec] = m.map(v => Number(v) || 0);
  return y * 31536000 + mo * 2592000 + w * 604800 + d * 86400 + h * 3600 + min * 60 + sec;
}

const kidsOf = (node, tag) => (node?.children || []).filter(c => c.tag === tag);
const firstOf = (node, tag) => (node?.children || []).find(c => c.tag === tag) || null;

function resolveBase(node, parentBase) {
  const b = firstOf(node, 'BaseURL')?.text?.trim();
  if (!b) return parentBase;
  try { return new URL(b, parentBase).href; } catch { return parentBase; }
}

function hasDrmNode(node) {
  for (const cp of kidsOf(node, 'ContentProtection')) {
    const val = (cp.attrs.value || '').trim().toLowerCase();
    if (val === 'none') continue;
    return true;
  }
  return false;
}

function isTrickPlay(asNode) {
  return kidsOf(asNode, 'Role').some(r => (r.attrs.value || '').toLowerCase() === 'trickmode')
    || kidsOf(asNode, 'EssentialProperty').some(p => /trickmode/i.test(p.attrs.schemeIdUri || ''));
}

// Substitutes DASH $RepresentationID$, $Bandwidth$, $Number%05d$, $Time$ template tokens.
export function formatDashTemplate(tpl, vars = {}) {
  return String(tpl || '').replace(/\$(RepresentationID|Number|Bandwidth|Time)(?:%0(\d+)d)?\$|\$\$/g, (full, key, width) => {
    if (full === '$$') return '$';
    const raw = vars[key] ?? '';
    return width ? String(raw).padStart(Number(width), '0') : String(raw);
  });
}

export function parseMpd(xmlText, baseUrl) {
  const mpd = parseXml(xmlText);
  if (!mpd || mpd.tag !== 'MPD') throw new Error('Not a DASH manifest');

  const type = (mpd.attrs.type || 'static').toLowerCase();
  const live = type === 'dynamic';
  const mpdBase = resolveBase(mpd, baseUrl);
  const mpdDrm = hasDrmNode(mpd);

  let duration = parseIsoDuration(mpd.attrs.mediaPresentationDuration);
  let periodSum = 0;

  const video = [];
  const audio = [];
  const hosts = new Set();
  try { hosts.add(new URL(baseUrl).hostname); hosts.add(new URL(mpdBase).hostname); } catch { /* ignore */ }
  const addHost = u => { try { if (u) hosts.add(new URL(u).hostname); } catch { /* ignore */ } };

  let sawClearVideo = false, sawDrmVideo = false;
  let sawClearAudio = false, sawDrmAudio = false;

  const periods = kidsOf(mpd, 'Period');
  for (const period of periods) {
    periodSum += parseIsoDuration(period.attrs.duration);
    const periodBase = resolveBase(period, mpdBase);
    addHost(periodBase);
    const periodDrm = mpdDrm || hasDrmNode(period);
    const periodTpl = firstOf(period, 'SegmentTemplate');

    for (const as of kidsOf(period, 'AdaptationSet')) {
      if (isTrickPlay(as)) continue;
      const asBase = resolveBase(as, periodBase);
      addHost(asBase);
      const asDrm = periodDrm || hasDrmNode(as);
      const asMime = (as.attrs.mimeType || '').toLowerCase();
      const asContent = (as.attrs.contentType || '').toLowerCase();
      const asCodecs = as.attrs.codecs || '';
      const asWidth = Number(as.attrs.width) || 0;
      const asHeight = Number(as.attrs.height) || 0;
      const asTpl = firstOf(as, 'SegmentTemplate') || periodTpl;

      for (const rep of kidsOf(as, 'Representation')) {
        const repBase = resolveBase(rep, asBase);
        addHost(repBase);
        const drm = asDrm || hasDrmNode(rep);
        const mime = (rep.attrs.mimeType || asMime).toLowerCase();
        const codecs = rep.attrs.codecs || asCodecs;
        const width = Number(rep.attrs.width) || asWidth;
        const height = Number(rep.attrs.height) || asHeight;
        const bandwidth = Number(rep.attrs.bandwidth) || 0;
        const id = rep.attrs.id || '';

        if (/^(text|image|application\/ttml|application\/mp4.*stpp)/.test(mime) || asContent === 'text' || asContent === 'image') {
          continue;
        }

        const tpl = firstOf(rep, 'SegmentTemplate') || asTpl;
        if (tpl) {
          for (const attr of [tpl.attrs.initialization, tpl.attrs.media]) {
            if (attr) {
              const sample = formatDashTemplate(attr, { RepresentationID: id, Bandwidth: bandwidth, Number: 1, Time: 0 });
              try { addHost(new URL(sample, repBase).href); } catch { /* ignore */ }
            }
          }
        }
        const segList = firstOf(rep, 'SegmentList') || firstOf(as, 'SegmentList');
        if (segList) {
          const initEl = firstOf(segList, 'Initialization');
          if (initEl?.attrs.sourceURL) { try { addHost(new URL(initEl.attrs.sourceURL, repBase).href); } catch { /* ignore */ } }
          for (const su of kidsOf(segList, 'SegmentURL').slice(0, 3)) {
            if (su.attrs.media) { try { addHost(new URL(su.attrs.media, repBase).href); } catch { /* ignore */ } }
          }
        }

        const isAudio = asContent === 'audio' || mime.startsWith('audio/')
          || (!mime.startsWith('video/') && asContent !== 'video' && !height && (rep.attrs.audioSamplingRate || as.attrs.audioSamplingRate || /^mp4a|opus|vorbis|ac-3|ec-3|flac/i.test(codecs)));
        const isVideo = !isAudio && (asContent === 'video' || mime.startsWith('video/') || height > 0 || width > 0 || /^avc1|hev1|hvc1|vp0?9|av01/i.test(codecs));

        if (isVideo) {
          if (drm) sawDrmVideo = true; else sawClearVideo = true;
          const muxed = /mp4a|opus|vorbis|ac-3|ec-3/i.test(codecs) && codecs.includes(',');
          video.push({ id, url: repBase, mimeType: mime, codecs, width, height, bandwidth, drm, muxed });
        } else if (isAudio) {
          if (drm) sawDrmAudio = true; else sawClearAudio = true;
          audio.push({ id, url: repBase, mimeType: mime, codecs, bandwidth, drm, lang: as.attrs.lang || '' });
        }
      }
    }
  }

  if (!duration && periodSum) duration = periodSum;

  // A manifest is blocked by DRM if its video (or audio, when audio-only) has no clear representations,
  // or if MPD-level ContentProtection was declared without any clear stream.
  const hasAnyStream = video.length > 0 || audio.length > 0;
  const encrypted = hasAnyStream
    ? ((video.length > 0 && !sawClearVideo && sawDrmVideo) || (video.length === 0 && !sawClearAudio && sawDrmAudio))
    : mpdDrm;
  const encryption = encrypted ? 'drm' : 'none';

  const usableVideo = encrypted ? video : video.filter(v => !v.drm);
  const usableAudio = encrypted ? audio : audio.filter(a => !a.drm);

  usableVideo.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  usableAudio.sort((a, b) => b.bandwidth - a.bandwidth);

  const heights = [...new Set(usableVideo.filter(v => v.height > 0).map(v => v.height))].sort((a, b) => b - a);
  const bestAudioBw = usableAudio[0]?.bandwidth || 0;
  const audioSize = duration && bestAudioBw ? Math.round((bestAudioBw / 8) * duration) : 0;

  const sizes = {};
  if (duration) {
    for (const h of heights) {
      const vids = usableVideo.filter(v => v.height === h);
      const h264 = vids.filter(v => /^avc1/i.test(v.codecs));
      const pool = h264.length ? h264 : vids;
      const best = pool.reduce((a, b) => (b.bandwidth > a.bandwidth ? b : a), pool[0]);
      if (best?.bandwidth) {
        sizes[h] = Math.round(((best.bandwidth + (best.muxed ? 0 : bestAudioBw)) / 8) * duration);
      }
    }
  }

  return {
    live,
    duration,
    encryption,
    encrypted,
    heights,
    hasVideo: usableVideo.length > 0 || ( !hasAnyStream && !usableAudio.length ),
    video: usableVideo,
    audio: usableAudio,
    sizes,
    audioSize,
    hosts: [...hosts],
  };
}
