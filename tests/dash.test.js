import assert from 'node:assert/strict';
import { formatDashTemplate, parseIsoDuration, parseMpd, parseXml } from '../dash.js';

const BASE = 'https://cdn.example.com/dash/manifest.mpd';

Deno.test('parseIsoDuration parses hours, minutes, fractional seconds, and days', () => {
  assert.equal(parseIsoDuration('PT1H2M3.5S'), 3723.5);
  assert.equal(parseIsoDuration('P0Y0M0DT0H4M20.000S'), 260);
  assert.equal(parseIsoDuration('PT45S'), 45);
  assert.equal(parseIsoDuration('P1DT2H'), 93600);
  assert.equal(parseIsoDuration(''), 0);
  assert.equal(parseIsoDuration('not-a-duration'), 0);
});

Deno.test('formatDashTemplate expands RepresentationID, Bandwidth, zero-padded Number, and escaped $$', () => {
  const url = formatDashTemplate('chunk-$RepresentationID$-$Number%05d$-$Bandwidth$-$$.m4s', {
    RepresentationID: 'v1080',
    Number: 42,
    Bandwidth: 4500000,
  });
  assert.equal(url, 'chunk-v1080-00042-4500000-$.m4s');
});

Deno.test('parseXml handles BOM, comments, namespaces, and entities', () => {
  const xml = '\ufeff<?xml version="1.0"?><!-- comment --><mpd:MPD xmlns:mpd="urn:mpeg:dash:schema:mpd:2011" type="static"><mpd:BaseURL>https://a.example.com/x?a=1&amp;b=2</mpd:BaseURL></mpd:MPD>';
  const root = parseXml(xml);
  assert.equal(root.tag, 'MPD');
  assert.equal(root.attrs.type, 'static');
  assert.equal(root.children[0].text, 'https://a.example.com/x?a=1&b=2');
});

Deno.test('parseMpd parses static VOD manifest qualities, size estimates, trickmode skip, and CDN hosts', () => {
  const mpdXml = `<?xml version="1.0" encoding="UTF-8"?>
  <MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT2M0S">
    <Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <SegmentTemplate initialization="https://vcdn.example.com/$RepresentationID$/init.mp4" media="https://vcdn.example.com/$RepresentationID$/seg-$Number%04d$.m4s" />
        <Representation id="v720" width="1280" height="720" bandwidth="2000000" codecs="avc1.64001f" />
        <Representation id="v1080" width="1920" height="1080" bandwidth="4000000" codecs="avc1.640028" />
      </AdaptationSet>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <Role schemeIdUri="urn:mpeg:dash:role:2011" value="trickmode" />
        <Representation id="trick" width="320" height="180" bandwidth="100000" />
      </AdaptationSet>
      <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
        <BaseURL>https://acdn.example.com/audio/</BaseURL>
        <Representation id="a1" bandwidth="128000" codecs="mp4a.40.2" />
      </AdaptationSet>
    </Period>
  </MPD>`;

  const mpd = parseMpd(mpdXml, BASE);
  assert.equal(mpd.live, false);
  assert.equal(mpd.duration, 120);
  assert.equal(mpd.encrypted, false);
  assert.equal(mpd.encryption, 'none');
  assert.deepEqual(mpd.heights, [1080, 720]);
  assert.equal(mpd.audioSize, Math.round((128000 / 8) * 120));
  assert.equal(mpd.sizes[1080], Math.round(((4000000 + 128000) / 8) * 120));
  assert.equal(mpd.sizes[720], Math.round(((2000000 + 128000) / 8) * 120));
  assert.ok(mpd.hosts.includes('cdn.example.com'));
  assert.ok(mpd.hosts.includes('vcdn.example.com'));
  assert.ok(mpd.hosts.includes('acdn.example.com'));
});

Deno.test('parseMpd detects dynamic live streams and Widevine/PlayReady DRM', () => {
  const drmXml = `<?xml version="1.0"?>
  <MPD type="dynamic">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" />
        <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" />
        <Representation id="1" height="1080" bandwidth="5000000" />
      </AdaptationSet>
    </Period>
  </MPD>`;

  const mpd = parseMpd(drmXml, BASE);
  assert.equal(mpd.live, true);
  assert.equal(mpd.encrypted, true);
  assert.equal(mpd.encryption, 'drm');

  assert.throws(() => parseMpd('<html>not dash</html>', BASE), /Not a DASH manifest/);
});
