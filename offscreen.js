// Offscreen page: downloads HLS streams (decrypting AES-128) and files the server refused to Chrome's own
// downloader, with the page's Referer / Origin and your cookies, then hands a blob: URL back for saving.
// (Service workers can't create blob URLs, which is why this lives in a hidden document.)
//
// Built to survive bad hosts: requests that stall are timed out, refusals (403 / 429 / 5xx) slow us down and
// are retried with growing waits, expired links are refreshed from the playlist, error pages and cut-off
// responses are rejected, and finished data is packed into Blobs as it arrives so memory stays bounded
// (Chrome can keep large Blobs on disk).
import { parsePlaylist, segmentIv, downloadParts, playlistHosts } from './hls.js';

const MAX_PARALLEL = 4;          // requests at once per host (shrinks when the host pushes back)
const MAX_TRIES = 8;             // per segment: waits of 1, 2, 4, 8, 16, 30, 30 s in between
const STALL_MS = 45_000;         // no bytes for this long = dead connection
const AHEAD = 48;                // how far workers may run ahead of the oldest unfinished segment
const PACK_BYTES = 16e6;         // pack finished data into a Blob every ~16 MB
const HEARTBEAT_MS = 10_000;     // keeps the background worker awake and in sync during long waits

const running = new Map();       // jobId -> job
const blobs = new Set();         // blob: URLs handed out and not yet revoked

let toWorker = msg => chrome.runtime.sendMessage(msg).catch(() => undefined);
export function setOffscreenSink(fn) { toWorker = fn; }
const cancelled = () => Object.assign(new Error('Cancelled'), { cancelled: true });
const fail = (message, status = 0, extra = {}) => Object.assign(new Error(message), { status, ...extra });

// Waits, unless the job is cancelled first. The abort listener is removed again when the wait ends normally,
// so thousands of waits in a long download don't pile up listeners on the job's signal.
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancelled());
    const onAbort = () => { clearTimeout(t); reject(cancelled()); };
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function startJob(jobId, meta, hosts) {
  const ctrl = new AbortController();
  const job = {
    id: jobId, meta, ctrl, signal: ctrl.signal, hosts: new Set(hosts), note: '',
    send: m => toWorker({ jobId, meta, ...m }),
  };
  running.set(jobId, job);
  return job;
}

// The background's Referer / Origin rule only covers hosts it knows; tell it about new ones before using them.
async function ensureHosts(job, hosts) {
  const fresh = hosts.filter(h => h && !job.hosts.has(h));
  if (!fresh.length) return false;
  fresh.forEach(h => job.hosts.add(h));
  await job.send({ type: 'job-hosts', hosts: [...job.hosts] });
  return true;
}

// ---------- one request, checked ----------
function httpError(r) {
  return fail(`HTTP ${r.status}`, r.status, { retryAfter: Number(r.headers.get('retry-after')) || 0 });
}

async function fetchOnce(job, { url, range }) {
  const req = new AbortController();
  const signal = AbortSignal.any([job.signal, req.signal]);
  let timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => req.abort(), STALL_MS); };
  arm();
  try {
    const r = await fetch(url, { credentials: 'include', headers: range ? { Range: `bytes=${range.start}-${range.end}` } : {}, signal });
    // Redirected to a host our header rule doesn't cover yet: cover it, then ask again.
    if (await ensureHosts(job, [new URL(r.url).hostname]) && !r.ok) throw fail(`HTTP ${r.status} after a redirect`, r.status, { rehost: true });
    if (!r.ok) throw httpError(r);
    if (/^text\/html/i.test(r.headers.get('content-type') || '')) throw fail('got a web page instead of video data');
    const expected = r.headers.get('content-encoding') ? 0 : Number(r.headers.get('content-length')) || 0;
    const chunks = [];
    let n = 0;
    if (r.body) {
      const reader = r.body.getReader();
      for (;;) {
        arm();
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        n += value.length;
      }
    }
    if (!n) throw fail('empty response');
    if (expected && n !== expected) throw fail(`cut off (${n} of ${expected} bytes)`);
    let out = new Uint8Array(n);
    for (let o = 0, i = 0; i < chunks.length; o += chunks[i].length, i++) out.set(chunks[i], o);
    if (range && r.status === 200) out = out.slice(range.start, range.end + 1); // server ignored the byte range
    return out.buffer;
  } catch (e) {
    if (job.signal.aborted) throw cancelled();
    if (req.signal.aborted) throw fail('connection stalled');
    if ('status' in e) throw e;
    throw fail(`network error (${e.message})`);
  } finally {
    clearTimeout(timer);
  }
}

// ---------- per-host politeness, shared by all jobs ----------
const pools = new Map(); // host -> pool
function poolFor(host) {
  if (!pools.has(host)) {
    const pool = { limit: MAX_PARALLEL, active: 0, waiting: [], streak: 0, pauseUntil: 0 };
    pool.wake = () => pool.waiting.splice(0).forEach(r => r());
    pool.acquire = async signal => {
      for (;;) {
        if (signal.aborted) throw cancelled();
        const pause = pool.pauseUntil - Date.now();
        if (pause > 0) { await sleep(pause, signal); continue; }
        if (pool.active < pool.limit) break;
        await new Promise(r => {
          const done = () => { signal.removeEventListener('abort', done); r(); }; // no leftover listener either way
          pool.waiting.push(done);
          signal.addEventListener('abort', done, { once: true });
        });
      }
      pool.active++;
    };
    pool.release = () => { pool.active--; pool.wake(); };
    pool.slowDown = pauseMs => {
      pool.limit = Math.max(1, pool.limit - 1);
      pool.streak = 0;
      if (pauseMs) pool.pauseUntil = Math.max(pool.pauseUntil, Date.now() + pauseMs);
    };
    pool.ok = () => {
      if (++pool.streak >= 20 && pool.limit < MAX_PARALLEL) { pool.limit++; pool.streak = 0; pool.wake(); }
    };
    pools.set(host, pool);
  }
  return pools.get(host);
}

// ---------- AES-128 ----------
// Each segment is AES-CBC encrypted (PKCS#7 padded) with a key the playlist links to; keys are cached per URL.
function keyLoader(job) {
  const keys = new Map(); // key URL -> Promise<CryptoKey>
  return url => {
    if (!keys.has(url)) {
      const p = (async () => {
        const raw = await fetchOnce(job, { url, range: null })
          .catch(e => { throw e.cancelled ? e : fail(`couldn't get the decryption key (${e.message})`, e.status, { retryAfter: e.retryAfter }); });
        if (raw.byteLength !== 16) throw fail(`the decryption key is ${raw.byteLength} bytes, expected 16`, 0, { badData: true });
        return crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']);
      })();
      p.catch(() => keys.delete(url)); // a failed key is fetched again on the next try
      keys.set(url, p);
    }
    return keys.get(url);
  };
}

async function decrypt(data, key, getKey) {
  try {
    return await crypto.subtle.decrypt({ name: 'AES-CBC', iv: segmentIv(key) }, await getKey(key.url), data);
  } catch (e) {
    if (e.name === 'OperationError') throw fail('decryption failed', 0, { badData: true }); // corrupt data or wrong key
    throw e;
  }
}

// ---------- packing finished data in order ----------
function makePacker() {
  const pending = new Map();
  const packed = [];
  let chunk = [], chunkBytes = 0;
  const p = {
    next: 0,
    add(i, data) {
      pending.set(i, data);
      while (pending.has(p.next)) {
        const d = pending.get(p.next);
        pending.delete(p.next++);
        if (!d) continue; // skipped segment
        chunk.push(d); chunkBytes += d.byteLength;
        if (chunkBytes >= PACK_BYTES) { packed.push(new Blob(chunk)); chunk = []; chunkBytes = 0; }
      }
    },
    finish(type) {
      if (chunk.length) packed.push(new Blob(chunk));
      return new Blob(packed, { type });
    },
  };
  return p;
}

// ---------- HLS ----------
async function runHls({ jobId, meta, playlistUrl, filename }) {
  const job = startJob(jobId, meta, [new URL(playlistUrl).hostname]);
  const { signal } = job;
  let done = 0, total = 0, skipped = 0;
  const report = () => job.send({ type: 'progress', done, total, skipped, note: job.note });
  const beat = setInterval(report, HEARTBEAT_MS);
  try {
    const loadPlaylist = async () => {
      for (let attempt = 1; ; attempt++) {
        // Same stall protection as segments: a server that never answers (or stops halfway) can't hang the job.
        const req = new AbortController();
        const timer = setTimeout(() => req.abort(), STALL_MS);
        try {
          const r = await fetch(playlistUrl, { credentials: 'include', signal: AbortSignal.any([signal, req.signal]) });
          if (await ensureHosts(job, [new URL(r.url).hostname]) && !r.ok) continue;
          if (!r.ok) throw httpError(r);
          const pl = parsePlaylist(await r.text(), r.url); // r.url: links are relative to where we ended up
          if (pl.master) throw fail('Pick a quality first (got a master playlist)', -1);
          if (pl.encrypted) throw fail('DRM-protected stream (Widevine / PlayReady / FairPlay) — it can’t be downloaded', -1);
          if (!pl.segments.length) throw fail('The playlist has no segments', -1);
          await ensureHosts(job, playlistHosts(pl, r.url));
          return pl;
        } catch (caught) {
          if (signal.aborted) throw cancelled();
          const e = req.signal.aborted ? fail('the playlist didn’t arrive (connection stalled)') : caught;
          if (e.status === -1 || attempt >= 3) throw e;           // 3 tries: a refused playlist should reach yt-dlp quickly
          await sleep(1000 * 2 ** attempt, signal);
        } finally {
          clearTimeout(timer);
        }
      }
    };

    const pl = await loadPlaylist();
    const parts = downloadParts(pl);
    total = parts.length;
    const maxSkip = Math.max(2, Math.floor(total * 0.01)); // a few lost segments = a short glitch, not a failed download
    const getKey = keyLoader(job);
    const packer = makePacker();
    report();

    // Segment links can carry tokens that expire; refused segments get freshly loaded links (at most every 20 s).
    // Matched by media sequence number, so event / DVR playlists that have grown (or slid) since still match;
    // init sections are refreshed through the segment that uses them. The set of parts to fetch stays as it was.
    let lastRefresh = Date.now(), refreshing = null;
    const refreshLinks = () => {
      if (refreshing || Date.now() - lastRefresh < 20_000) return refreshing;
      refreshing = loadPlaylist().then(fresh => {
        const bySeq = new Map(fresh.segments.map(s => [s.seq, s]));
        const maps = new Map(); // old init section -> fresh one
        for (const p of parts) {
          if (p.isMap) continue;
          const f = bySeq.get(p.seq);
          if (!f) continue;
          if (p.map && f.map && !maps.has(p.map)) maps.set(p.map, f.map);
          Object.assign(p, { url: f.url, key: f.key, range: f.range });
        }
        for (const p of parts) {
          const f = p.isMap && maps.get(p);
          if (f) Object.assign(p, { url: f.url, key: f.key, range: f.range });
        }
      }).catch(() => {}).finally(() => { lastRefresh = Date.now(); refreshing = null; });
      return refreshing;
    };

    const getSegment = async i => {
      let badData = 0;
      for (let attempt = 1; ; attempt++) {
        const part = parts[i];
        const pool = poolFor(new URL(part.url).hostname);
        let failure;
        await pool.acquire(signal);
        try {
          const data = await fetchOnce(job, part);
          const out = part.key ? await decrypt(data, part.key, getKey) : data;
          pool.ok();
          return out;
        } catch (e) {
          if (signal.aborted) throw cancelled();
          if (!('status' in e)) throw e;
          failure = e;
        } finally {
          pool.release();
        }
        if (failure.rehost) { attempt--; continue; }
        if (failure.badData && ++badData >= 3) throw fail(`Segment ${i + 1} of ${total} can’t be decrypted — the key doesn’t match this stream.`);
        const s = failure.status;
        // Refused before anything at all came through: the browser route is blocked, so hand over to yt-dlp soon.
        const tries = done === 0 && (s === 401 || s === 403) ? 3 : (s === 404 || s === 410) ? 4 : MAX_TRIES;
        if (attempt >= tries) {
          if (part.isMap || done === 0 || skipped >= maxSkip) {
            throw fail(`Segment ${i + 1} of ${total} kept failing (${failure.message}) — the host stopped serving this video.`, s);
          }
          skipped++;
          job.note = `skipped ${skipped} segment${skipped > 1 ? 's' : ''} the host wouldn’t give (a brief glitch)`;
          return null;
        }
        const wait = failure.retryAfter ? Math.min(failure.retryAfter, 120) * 1000
          : Math.min(30_000, 1000 * 2 ** (attempt - 1)) + Math.random() * 500;
        pool.slowDown(s === 429 || s === 503 ? wait : 0);
        if ([401, 403, 404, 410].includes(s) && attempt >= 2) await refreshLinks();
        job.note = `host is busy (${failure.message}) — waiting ${Math.round(wait / 1000)} s, then continuing`;
        report();
        await sleep(wait, signal);
      }
    };

    let next = 0;
    const worker = async () => {
      for (;;) {
        while (next < total && next - packer.next >= AHEAD) await sleep(200, signal); // bound memory
        if (next >= total) return;
        const i = next++;
        packer.add(i, await getSegment(i));
        done++;
        if (!/skipped/.test(job.note)) job.note = poolFor(new URL(parts[Math.min(i + 1, total - 1)].url).hostname).limit < MAX_PARALLEL ? 'going slower to keep the host happy' : '';
        report();
      }
    };
    await Promise.all(Array.from({ length: MAX_PARALLEL }, worker));

    // fMP4 (with init sections) joins into .mp4; MPEG-TS segments join into a playable .ts.
    const isMp4 = !!pl.init;
    const blobUrl = URL.createObjectURL(packer.finish(isMp4 ? 'video/mp4' : 'video/mp2t'));
    blobs.add(blobUrl);
    await job.send({ type: 'blob-done', blobUrl, filename: `${filename}.${isMp4 ? 'mp4' : 'ts'}`, skipped, live: pl.live });
  } catch (e) {
    // `progressed` tells the background not to restart from zero with yt-dlp once part of it is downloaded.
    const error = signal.aborted ? 'Cancelled' : e.message;
    job.ctrl.abort(); // stop the other parallel requests right away, before reporting
    await job.send({ type: 'job-error', error, progressed: done > 0 });
  } finally {
    clearInterval(beat);
    running.delete(jobId);
  }
}

// ---------- a single file the server wouldn't give Chrome's downloader ----------
// Streams it in, resuming with a Range request where it broke off if the connection drops.
async function runFile({ jobId, meta, url, filename }) {
  const job = startJob(jobId, meta, [new URL(url).hostname]);
  const { signal } = job;
  let got = 0, totalBytes = 0, ctype = '', lastSent = 0, restarts = 0;
  let packed = [], chunk = [], chunkBytes = 0;
  const report = () => job.send({ type: 'progress', bytes: got, totalBytes, note: job.note });
  const beat = setInterval(report, HEARTBEAT_MS);
  const restart = why => {
    if (++restarts > 3) throw fail('The server kept dropping the connection and doesn’t support resuming', -1);
    packed = []; chunk = []; chunkBytes = 0; got = 0; job.note = why;
  };
  try {
    for (let attempt = 1; ; attempt++) {
      const req = new AbortController();
      const both = AbortSignal.any([signal, req.signal]);
      let timer;
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => req.abort(), STALL_MS); };
      let failure = null;
      try {
        arm();
        const r = await fetch(url, { credentials: 'include', headers: got ? { Range: `bytes=${got}-` } : {}, signal: both });
        if (await ensureHosts(job, [new URL(r.url).hostname]) && !r.ok) { attempt--; continue; }
        if (r.status === 416 && got) {                            // nothing left to send
          if (totalBytes && got >= totalBytes) break;
          restart('the server can’t resume — starting this file over'); continue;
        }
        if (!r.ok) throw httpError(r);
        const ct = r.headers.get('content-type') || '';
        if (/^text\/html/i.test(ct)) throw fail('got a web page instead of the video');
        if (got) {
          const start = Number((r.headers.get('content-range') || '').match(/bytes\s+(\d+)-/)?.[1]);
          if (r.status === 206 && start !== got) {               // a piece from the wrong place: unusable
            r.body?.cancel().catch(() => {});
            restart('the server can’t resume — starting this file over');
            continue;
          }
          if (r.status !== 206) restart('the server can’t resume — starting this file over'); // 200: the whole file again
          else job.note = '';
        }
        ctype ||= ct;
        const rangeTotal = Number((r.headers.get('content-range') || '').split('/')[1]) || 0;
        const length = r.headers.get('content-encoding') ? 0 : Number(r.headers.get('content-length')) || 0;
        totalBytes = rangeTotal || (r.status === 200 && length) || totalBytes;
        if (!r.body) throw fail('empty response');
        const reader = r.body.getReader();
        for (;;) {
          arm();
          const { value, done } = await reader.read();
          if (done) break;
          chunk.push(value); chunkBytes += value.length; got += value.length;
          if (chunkBytes >= PACK_BYTES) { packed.push(new Blob(chunk)); chunk = []; chunkBytes = 0; }
          attempt = 0; // data is flowing: the next failure starts the retry count afresh
          if (Date.now() - lastSent > 500) { lastSent = Date.now(); report(); }
        }
        if (totalBytes && got < totalBytes) throw fail(`connection closed early (${got} of ${totalBytes} bytes)`);
        if (!got) throw fail('empty response');
        break;
      } catch (e) {
        if (signal.aborted) throw cancelled();
        failure = req.signal.aborted ? fail('connection stalled') : ('status' in e ? e : fail(`network error (${e.message})`));
      } finally {
        clearTimeout(timer);
      }
      const s = failure.status;
      if (s === -1) throw failure;
      if (s === 404 || s === 410) throw fail(`The file is gone from the server (HTTP ${s})`, s);
      if (attempt >= MAX_TRIES) throw fail(`The download kept failing (${failure.message})`, s);
      const wait = failure.retryAfter ? Math.min(failure.retryAfter, 120) * 1000 : Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1));
      job.note = `${failure.message} — ${got ? 'resuming' : 'retrying'} in ${Math.round(wait / 1000)} s`;
      report();
      await sleep(wait, signal);
    }
    if (chunk.length) packed.push(new Blob(chunk));
    const blobUrl = URL.createObjectURL(new Blob(packed, { type: ctype || 'application/octet-stream' }));
    blobs.add(blobUrl);
    await job.send({ type: 'blob-done', blobUrl, filename });
  } catch (e) {
    const error = signal.aborted ? 'Cancelled' : e.message;
    job.ctrl.abort();
    await job.send({ type: 'job-error', error, progressed: got > 0 });
  } finally {
    clearInterval(beat);
    running.delete(jobId);
  }
}

// ---------- messages ----------
export function handleOffscreenMessage(msg) {
  switch (msg.type) {
    case 'ping': return true;
    case 'hls': if (!running.has(msg.jobId)) runHls(msg); return true;
    case 'file': if (!running.has(msg.jobId)) runFile(msg); return true;
    case 'cancel': running.get(msg.jobId)?.ctrl.abort(); return true;
    case 'revoke': URL.revokeObjectURL(msg.blobUrl); blobs.delete(msg.blobUrl); return true;
    case 'status': return { jobs: [...running.keys()], blobs: blobs.size };
  }
  return undefined;
}

if (typeof location !== 'undefined' && location.pathname.endsWith('/offscreen.html') && globalThis.chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg?.target !== 'offscreen') return;
    const res = handleOffscreenMessage(msg);
    if (res !== undefined) reply(res);
  });
}
