import assert from 'node:assert/strict';
import { downloadParts, parseAttrs, parsePlaylist, playlistHosts, segmentIv } from '../hls.js';

const BASE = 'https://cdn.example.com/videos/stream/index.m3u8';

Deno.test('parseAttrs parses quoted, unquoted, and hyphenated attributes', () => {
  const attrs = parseAttrs('BANDWIDTH=1280000,RESOLUTION=1280x720,GROUP-ID="audio-hi",NAME="English"');
  assert.deepEqual(attrs, {
    BANDWIDTH: '1280000',
    RESOLUTION: '1280x720',
    'GROUP-ID': 'audio-hi',
    NAME: 'English',
  });
});

Deno.test('parsePlaylist rejects non-HLS text and handles BOM + CRLF', () => {
  assert.throws(() => parsePlaylist('<html>not a playlist</html>', BASE), /Not an HLS playlist/);

  const vod = '\ufeff#EXTM3U\r\n#EXT-X-TARGETDURATION:6\r\n#EXTINF:6.0,\r\nseg0.ts\r\n#EXTINF:4.5,\r\nseg1.ts\r\n#EXT-X-ENDLIST\r\n';
  const pl = parsePlaylist(vod, BASE);
  assert.equal(pl.master, false);
  assert.equal(pl.live, false);
  assert.equal(pl.duration, 10.5);
  assert.equal(pl.encryption, 'none');
  assert.equal(pl.encrypted, false);
  assert.deepEqual(pl.segments.map(s => s.url), [
    'https://cdn.example.com/videos/stream/seg0.ts',
    'https://cdn.example.com/videos/stream/seg1.ts',
  ]);
  assert.deepEqual(pl.segments.map(s => s.seq), [0, 1]);
});

Deno.test('parsePlaylist marks streams without EXT-X-ENDLIST as live', () => {
  const live = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:42\n#EXTINF:4,\nchunk42.ts\n#EXTINF:4,\nchunk43.ts\n';
  const pl = parsePlaylist(live, BASE);
  assert.equal(pl.live, true);
  assert.deepEqual(pl.segments.map(s => s.seq), [42, 43]);
});

Deno.test('parsePlaylist detects I-frame-only trick-play playlists', () => {
  const pl = parsePlaylist('#EXTM3U\n#EXT-X-I-FRAMES-ONLY\n#EXTINF:2,\niframe0.ts\n#EXT-X-ENDLIST\n', BASE);
  assert.equal(pl.iframesOnly, true);
});

Deno.test('parsePlaylist parses master playlists, sorts variants, and flags separate audio', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="audio/en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"',
    '360p.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"',
    '1080p.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
    '720p.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720',
    '720p-hi.m3u8',
  ].join('\n');

  const pl = parsePlaylist(master, BASE);
  assert.equal(pl.master, true);
  assert.deepEqual(pl.audio, [{
    group: 'aud',
    name: 'English',
    url: 'https://cdn.example.com/videos/stream/audio/en.m3u8',
  }]);
  assert.deepEqual(pl.variants.map(v => [v.height, v.bandwidth, v.separateAudio]), [
    [1080, 5000000, true],
    [720, 3000000, false],
    [720, 2500000, false],
    [360, 800000, true],
  ]);
});

Deno.test('AES-128 streams are decryptable (not treated as DRM)', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:10',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/k.bin",IV=0x0000000000000000000000000000002a',
    '#EXTINF:5,',
    's10.ts',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:5,',
    's11.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const pl = parsePlaylist(text, BASE);
  assert.equal(pl.encryption, 'aes-128');
  assert.equal(pl.encrypted, false);
  assert.deepEqual(pl.segments[0].key, {
    url: 'https://keys.example.com/k.bin',
    iv: '0x0000000000000000000000000000002a',
    seq: 10,
  });
  assert.equal(pl.segments[1].key, null);
});

Deno.test('DRM schemes (SAMPLE-AES, FairPlay skd:, Widevine, PlayReady) are marked encrypted', () => {
  const cases = [
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://keys.example.com/k.bin"',
    '#EXT-X-KEY:METHOD=AES-128,URI="skd://asset-123"',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/wv",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/pr",KEYFORMAT="com.microsoft.playready"',
  ];

  for (const keyLine of cases) {
    const pl = parsePlaylist(`#EXTM3U\n${keyLine}\n#EXTINF:5,\nseg.ts\n#EXT-X-ENDLIST`, BASE);
    assert.equal(pl.encryption, 'drm', `expected drm for ${keyLine}`);
    assert.equal(pl.encrypted, true, `expected encrypted=true for ${keyLine}`);
  }
});

Deno.test('alternative KEY lines prefer usable AES-128 over adjacent DRM keyformat', () => {
  const aesFirst = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,AAAA",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"',
    '#EXTINF:5,',
    'seg0.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const pl1 = parsePlaylist(aesFirst, BASE);
  assert.equal(pl1.encryption, 'aes-128');
  assert.equal(pl1.encrypted, false);
  assert.equal(pl1.segments[0].key?.url, 'https://cdn.example.com/videos/stream/key.bin');

  const drmFirst = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,AAAA",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXTINF:5,',
    'seg0.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const pl2 = parsePlaylist(drmFirst, BASE);
  assert.equal(pl2.encryption, 'aes-128');
  assert.equal(pl2.encrypted, false);
});

Deno.test('master playlist EXT-X-SESSION-KEY reports aes-128 vs drm', () => {
  const masterAes = '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nv.m3u8\n';
  const plAes = parsePlaylist(masterAes, BASE);
  assert.equal(plAes.encryption, 'aes-128');
  assert.equal(plAes.encrypted, false);

  const masterDrm = '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://123"\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nv.m3u8\n';
  const plDrm = parsePlaylist(masterDrm, BASE);
  assert.equal(plDrm.encryption, 'drm');
  assert.equal(plDrm.encrypted, true);
});

Deno.test('EXT-X-MAP and EXT-X-BYTERANGE produce ordered downloadParts and ranges', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init1.mp4",BYTERANGE="100@0"',
    '#EXTINF:4,',
    '#EXT-X-BYTERANGE:200@100',
    'media.mp4',
    '#EXTINF:4,',
    '#EXT-X-BYTERANGE:300',
    'media.mp4',
    '#EXT-X-MAP:URI="init2.mp4"',
    '#EXTINF:4,',
    '#EXT-X-BYTERANGE:150@600',
    'media.mp4',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const pl = parsePlaylist(text, BASE);
  const parts = downloadParts(pl);
  assert.equal(parts.length, 5);
  assert.equal(parts[0].isMap, true);
  assert.deepEqual(parts[0].range, { start: 0, end: 99 });
  assert.deepEqual(parts[1].range, { start: 100, end: 299 });
  assert.deepEqual(parts[2].range, { start: 300, end: 599 });
  assert.equal(parts[3].isMap, true);
  assert.equal(parts[3].url, 'https://cdn.example.com/videos/stream/init2.mp4');
  assert.deepEqual(parts[4].range, { start: 600, end: 749 });
});

Deno.test('playlistHosts collects unique hosts from playlist, maps, segments, and keys', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/k"',
    '#EXT-X-MAP:URI="https://init.example.com/init.mp4"',
    '#EXTINF:4,',
    'https://seg1.example.com/a.m4s',
    '#EXTINF:4,',
    'https://seg1.example.com/b.m4s',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const pl = parsePlaylist(text, BASE);
  assert.deepEqual(playlistHosts(pl, BASE), [
    'cdn.example.com',
    'init.example.com',
    'keys.example.com',
    'seg1.example.com',
  ]);
});

Deno.test('segmentIv decodes explicit hex IVs and falls back to big-endian media sequence', () => {
  assert.deepEqual(
    Array.from(segmentIv({ iv: '0x000102030405060708090a0b0c0d0e0f', seq: 99 })),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  );
  // Short hex IV is left-padded to 16 bytes
  assert.deepEqual(
    Array.from(segmentIv({ iv: '0x1a2b', seq: 0 })),
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x1a, 0x2b],
  );
  // Sequence-number fallback (big-endian uint64 in low 8 bytes)
  assert.deepEqual(
    Array.from(segmentIv({ iv: null, seq: 0x01020304 })),
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4],
  );
  // Sequence number > 2^32
  assert.deepEqual(
    Array.from(segmentIv({ iv: null, seq: 2 ** 32 + 5 })),
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 5],
  );
});
