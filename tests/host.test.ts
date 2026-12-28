import assert from 'node:assert/strict';
import {
  buildFfmpegArgs, formatArgs, formatNetscapeCookies, isValidLocalPath,
  isYouTubeUrl, optionArgs, outDirFor, safeBase, sizesOf, splitIntoRanges, urlToPath,
} from '../native/host.ts';

Deno.test('formatArgs builds expected yt-dlp arguments for video and audio containers', () => {
  const mp4 = formatArgs({ kind: 'video', container: 'mp4', height: 1080 });
  assert.ok(mp4.includes('mp4'));
  assert.ok(mp4.some(a => a.includes('height<=1080')));

  const mkv = formatArgs({ kind: 'video', container: 'mkv', height: 2160 });
  assert.ok(mkv.includes('mkv'));

  const opus = formatArgs({ kind: 'audio', container: 'opus' });
  assert.deepEqual(opus, ['-f', 'ba[acodec=opus]/ba/b', '-x', '--audio-format', 'opus', '--audio-quality', '0']);

  const flac = formatArgs({ kind: 'audio', container: 'flac' });
  assert.deepEqual(flac, ['-f', 'ba/b', '-x', '--audio-format', 'flac']);

  const wav = formatArgs({ kind: 'audio', container: 'wav' });
  assert.deepEqual(wav, ['-f', 'ba/b', '-x', '--audio-format', 'wav']);

  const keep = formatArgs({ kind: 'audio', container: 'keep' });
  assert.deepEqual(keep, ['-f', 'ba/b']);
});

Deno.test('optionArgs handles sections, subtitles, WAV thumbnail safety, SponsorBlock, and playlistItems', () => {
  // WAV skips --embed-thumbnail (unsupported by yt-dlp) while preserving --embed-metadata
  const wavOpts = optionArgs({ kind: 'audio', container: 'wav' }, { thumbnail: true, metadata: true });
  assert.ok(!wavOpts.includes('--embed-thumbnail'));
  assert.ok(wavOpts.includes('--embed-metadata'));

  // MP4 embeds thumbnail, metadata, chapters, subtitles, and extended SponsorBlock categories
  const mp4Opts = optionArgs(
    { kind: 'video', container: 'mp4', height: 1080 },
    { subs: true, subLangs: 'en.*,ja', thumbnail: true, metadata: true, sponsorblock: 'default', playlist: true, playlistItems: '1-5,9' },
  );
  assert.ok(mp4Opts.includes('--embed-thumbnail'));
  assert.ok(mp4Opts.includes('--embed-metadata'));
  assert.ok(mp4Opts.includes('--embed-chapters'));
  assert.ok(mp4Opts.includes('--embed-subs'));
  assert.ok(mp4Opts.includes('sponsor,selfpromo,interaction,intro,outro'));
  assert.ok(mp4Opts.includes('--playlist-items'));
  assert.ok(mp4Opts.includes('1-5,9'));

  // Section clipping suppresses SponsorBlock and chapters (timestamps wouldn't align)
  const clipOpts = optionArgs({ kind: 'video', container: 'mp4' }, { section: { start: '1:10', end: '2:30' }, sponsorblock: 'sponsor', metadata: true });
  assert.ok(clipOpts.includes('--download-sections'));
  assert.ok(clipOpts.includes('*1:10-2:30'));
  assert.ok(!clipOpts.includes('--sponsorblock-remove'));
});

Deno.test('urlToPath, isValidLocalPath, and outDirFor work across Windows and POSIX', () => {
  assert.equal(urlToPath(new URL('file:///C:/Users/Alice/Downloads/cookies.txt'), true), 'C:\\Users\\Alice\\Downloads\\cookies.txt');
  assert.equal(urlToPath(new URL('file:///Users/alice/Downloads/cookies.txt'), false), '/Users/alice/Downloads/cookies.txt');

  assert.equal(isValidLocalPath('C:\\Users\\Alice\\video.ts', true), true);
  assert.equal(isValidLocalPath('/home/alice/Downloads/video.ts', false), true);
  assert.equal(isValidLocalPath('relative/video.ts', false), false);
  assert.equal(isValidLocalPath('C:\\bad"quote.ts', true), false);

  assert.equal(outDirFor('../Videos/../../Courses', 'C:\\Downloads', '\\'), 'C:\\Downloads\\Videos\\Courses');
  assert.equal(outDirFor('Videos\\Courses', '/home/user/Downloads', '/'), '/home/user/Downloads/Videos/Courses');
  assert.equal(safeBase('NUL'), '_NUL');
});

Deno.test('formatNetscapeCookies formats HttpOnly, hostOnly, and strips control characters', () => {
  const txt = formatNetscapeCookies([
    { domain: '.example.com', hostOnly: false, path: '/', secure: true, httpOnly: true, expirationDate: 1800000000.9, name: 'sid', value: 'abc\tdef' },
    { domain: 'sub.example.com', hostOnly: true, path: '/app', secure: false, httpOnly: false, expirationDate: 0, name: 'pref', value: '1' },
  ]);
  const lines = txt.trim().split('\n');
  assert.equal(lines[0], '# Netscape HTTP Cookie File');
  assert.equal(lines[1], '#HttpOnly_.example.com\tTRUE\t/\tTRUE\t1800000000\tsid\tabcdef');
  assert.equal(lines[2], 'sub.example.com\tFALSE\t/app\tFALSE\t0\tpref\t1');
});

Deno.test('sizesOf and buildFfmpegArgs compute sizes and FFmpeg flags accurately', () => {
  const res = sizesOf({
    duration: 100,
    formats: [
      { vcodec: 'avc1.640028', acodec: 'none', height: 1080, filesize: 50_000_000 },
      { vcodec: 'none', acodec: 'mp4a.40.2', filesize: 4_000_000 },
    ],
  }, [1080]);
  assert.equal(res.sizes[1080], 54_000_000);
  assert.equal(res.audioSize, 4_000_000);

  const ffAudio = buildFfmpegArgs('/tmp/in.mp4', '/tmp/out.opus', { kind: 'audio', container: 'opus' }, { start: '0:30', end: '1:00' });
  assert.ok(ffAudio.includes('-ss'));
  assert.ok(ffAudio.includes('libopus'));
});

Deno.test('splitIntoRanges covers YouTube files exactly, drops their HLS twin, and leaves other formats alone', () => {
  const MB = 1 << 20;
  const yt = (o: Record<string, unknown>) => ({
    protocol: 'https', url: 'https://r1.googlevideo.com/videoplayback?itag=299', downloader_options: { http_chunk_size: 10 * MB },
    height: 1080, fps: 60, vcodec: 'avc1.64002A', dynamic_range: 'SDR', ...o,
  });
  const { formats } = splitIntoRanges({ formats: [
    yt({ format_id: 'big', filesize: 25 * MB }),
    yt({ format_id: 'small', filesize: 5 * MB }),
    yt({ format_id: 'nosize' }),
    yt({ format_id: 'other', filesize: 25 * MB, url: 'https://example.com/v.mp4' }),
    { format_id: 'twin', protocol: 'm3u8_native', height: 1080, fps: 60, vcodec: 'avc1.64002A', dynamic_range: 'SDR' },
    { format_id: 'hls4k', protocol: 'm3u8_native', height: 2160, fps: 60, vcodec: 'vp09.00.51.08', dynamic_range: 'SDR' },
  ] });
  assert.deepEqual(formats.map((f: any) => f.format_id), ['big', 'small', 'nosize', 'other', 'hls4k']);
  const ranges = formats[0].fragments.map((f: any) => new URL(f.url).searchParams.get('range'));
  assert.deepEqual(ranges, [`0-${10 * MB - 1}`, `${10 * MB}-${20 * MB - 1}`, `${20 * MB}-${25 * MB - 1}`]);
  assert.equal(formats[0].protocol, 'http_dash_segments');
  for (const f of formats.slice(1)) assert.ok(!f.fragments);
});

Deno.test('isYouTubeUrl accepts YouTube hosts only', () => {
  for (const u of ['https://www.youtube.com/watch?v=x', 'https://youtu.be/x', 'https://m.youtube.com/watch?v=x']) assert.ok(isYouTubeUrl(u));
  for (const u of ['https://notyoutube.com/x', 'https://youtube.com.evil.test/x', 'nonsense']) assert.ok(!isYouTubeUrl(u));
});
