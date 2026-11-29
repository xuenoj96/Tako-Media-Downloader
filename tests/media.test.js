import assert from 'node:assert/strict';
import {
  classify, cookieUrlsFor, extFor, isPrivateHost, isYouTube,
  normalizePlaylistItems, parseRanges, playlistItemsWithout, PLAYLIST_END,
  safeName, siteOf, wholeFileUrl, youtubePlaylist, ytdlpPage,
} from '../media.js';

Deno.test('classify distinguishes HLS, DASH, direct media files, and rejects segments or HTML', () => {
  assert.equal(classify('https://cdn.example.com/master.m3u8', 'application/vnd.apple.mpegurl'), 'hls');
  assert.equal(classify('https://cdn.example.com/play?stream=index.m3u8', 'application/octet-stream'), 'hls');
  assert.equal(classify('https://cdn.example.com/manifest.mpd', 'application/dash+xml'), 'dash');
  assert.equal(classify('https://cdn.example.com/api/stream?file=video.mpd', 'text/plain'), 'dash');
  assert.equal(classify('https://cdn.example.com/movie.mp4', 'video/mp4'), 'file');
  assert.equal(classify('https://cdn.example.com/track.opus', 'audio/ogg'), 'file');

  // Rejects individual segments and non-media types
  assert.equal(classify('https://cdn.example.com/seg-001.m4s', 'video/iso.segment'), null);
  assert.equal(classify('https://cdn.example.com/chunk_12.ts', 'video/mp2t'), null);
  assert.equal(classify('https://cdn.example.com/video.mp4', 'text/html; charset=utf-8'), null);
});

Deno.test('wholeFileUrl strips byte-range query parameters', () => {
  assert.equal(
    wholeFileUrl('https://video.example.com/clip.mp4?token=abc&bytestart=0&byteend=50000'),
    'https://video.example.com/clip.mp4?token=abc',
  );
  assert.equal(wholeFileUrl('https://video.example.com/clip.mp4?token=abc'), 'https://video.example.com/clip.mp4?token=abc');
});

Deno.test('isPrivateHost blocks loopback, RFC1918, link-local, IPv6 local, and intranet names', () => {
  for (const priv of ['localhost', 'nas', 'printer.local', '127.0.0.1', '10.0.0.5', '172.16.5.1', '192.168.1.20', '169.254.169.254', '100.64.1.1', '[::1]', '[fe80::1]', '[fd00::1]']) {
    assert.equal(isPrivateHost(priv), true, `expected private for ${priv}`);
  }
  for (const pub of ['example.com', 'cdn.video.co.uk', '8.8.8.8', '172.32.0.1', '[2606:4700:4700::1111]']) {
    assert.equal(isPrivateHost(pub), false, `expected public for ${pub}`);
  }
});

Deno.test('siteOf extracts registrable domain approximation including multi-part ccTLDs', () => {
  assert.equal(siteOf('player.vimeo.com'), 'vimeo.com');
  assert.equal(siteOf('ichef.bbci.co.uk'), 'bbci.co.uk');
  assert.equal(siteOf('media.abc.net.au'), 'abc.net.au');
});

Deno.test('YouTube URL canonicalization and playlist/channel detection', () => {
  assert.equal(isYouTube('https://youtu.be/dQw4w9WgXcQ'), true);
  assert.equal(ytdlpPage('https://youtu.be/dQw4w9WgXcQ?t=42'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(ytdlpPage('https://www.youtube-nocookie.com/embed/abc123_-XYZ'), 'https://www.youtube.com/watch?v=abc123_-XYZ');
  assert.equal(ytdlpPage('https://m.youtube.com/shorts/shortId123'), 'https://www.youtube.com/shorts/shortId123');

  assert.equal(
    youtubePlaylist('https://www.youtube.com/watch?v=abc&list=PL12345'),
    'https://www.youtube.com/playlist?list=PL12345',
  );
  // Radio mixes are skipped
  assert.equal(youtubePlaylist('https://www.youtube.com/watch?v=abc&list=RDabc'), null);
  // Watch later requires YouTube cookies
  assert.equal(youtubePlaylist('https://www.youtube.com/playlist?list=WL', { allowCookies: false }), null);
  assert.equal(youtubePlaylist('https://www.youtube.com/playlist?list=WL', { allowCookies: true }), 'https://www.youtube.com/playlist?list=WL');
  // Channel tabs
  assert.equal(youtubePlaylist('https://www.youtube.com/@SomeCreator/videos/'), 'https://www.youtube.com/@SomeCreator/videos');
});

Deno.test('cookieUrlsFor includes companion domains for X/Twitter, Reddit, and YouTube', () => {
  const xUrls = cookieUrlsFor(['https://x.com/user/status/123']);
  assert.ok(xUrls.includes('https://x.com/'));
  assert.ok(xUrls.includes('https://twitter.com/'));

  const ytUrls = cookieUrlsFor(['https://youtu.be/abc']);
  assert.ok(ytUrls.includes('https://www.youtube.com/'));
});

Deno.test('safeName and normalizePlaylistItems sanitize filenames and playlist ranges', () => {
  assert.equal(safeName('CON'), '_CON');
  assert.equal(safeName('  My:Video*Title?.mp4.. '), 'My_Video_Title_.mp4');
  assert.equal(extFor('https://cdn.example.com/stream', 'audio/flac; charset=binary'), 'flac');
  assert.equal(normalizePlaylistItems(' 1 - 5 , 8, 10-12 '), '1-5,8,10-12');
  assert.equal(normalizePlaylistItems('1-5; rm -rf'), '');
});

Deno.test('parseRanges sorts, merges and fixes reversed ranges', () => {
  assert.deepEqual(parseRanges('9-5,1-3,4,20'), [[1, 9], [20, 20]]);
  assert.deepEqual(parseRanges('0-2'), [[1, 2]]);
  assert.deepEqual(parseRanges('nope'), []);
});

Deno.test('playlistItemsWithout keeps videos past the 200 the helper listed', () => {
  // Nothing to skip: the selection is passed through unchanged ('' = the whole playlist).
  assert.equal(playlistItemsWithout('', { count: 500, skip: [] }), '');
  assert.equal(playlistItemsWithout('5-9', { count: 500, skip: [] }), '5-9');
  // 500 videos, only the first 200 known, two of them already downloaded: 201-500 must stay.
  assert.equal(playlistItemsWithout('', { count: 500, skip: [4, 100] }), '1-3,5-99,101-500');
  // Length unknown: open-ended up to PLAYLIST_END, which yt-dlp stops at the real end of.
  assert.equal(playlistItemsWithout('', { count: 0, skip: [1] }), `2-${PLAYLIST_END}`);
  // A selection reaching past the listed videos keeps its unlisted part.
  assert.equal(playlistItemsWithout('150-300', { count: 500, skip: [150, 151, 200] }), '152-199,201-300');
  // Everything selected is already downloaded.
  assert.equal(playlistItemsWithout('1-3', { count: 500, skip: [1, 2, 3] }), null);
  assert.equal(playlistItemsWithout('', { count: 2, skip: [1, 2] }), null);
  // The result always passes the helper's --playlist-items check.
  assert.match(playlistItemsWithout('', { count: 0, skip: [7] }), /^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/);
});
