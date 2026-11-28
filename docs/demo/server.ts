// Tiny static server for the demo site, with Range support.
// Media fetched by anything other than a <video> element (i.e. the download) is throttled,
// so the progress bar is visible in the recordings.
const root = new URL("./site/", import.meta.url);
const types: Record<string, string> = { html: "text/html; charset=utf-8", css: "text/css", mp4: "video/mp4", jpg: "image/jpeg", png: "image/png" };
const RATE = Number(Deno.env.get("RATE") || 2_500_000); // bytes/s for downloads

Deno.serve({ hostname: "127.0.0.1", port: 8765 }, async (req) => {
  const path = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, "") || "watch.html";
  if (path.includes("..")) return new Response("no", { status: 400 });
  let file: Deno.FsFile;
  try { file = await Deno.open(new URL(path, root)); } catch { return new Response("not found", { status: 404 }); }
  const size = (await file.stat()).size;
  const type = types[path.split(".").pop()!] || "application/octet-stream";
  let start = 0, end = size - 1, status = 200;
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.get("range") || "");
  if (m) { start = m[1] ? +m[1] : size - +m[2]; end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1; status = 206; }
  const headers = new Headers({ "content-type": type, "accept-ranges": "bytes", "content-length": String(end - start + 1), "cache-control": "no-store" });
  if (status === 206) headers.set("content-range", `bytes ${start}-${end}/${size}`);
  if (req.method === "HEAD") { file.close(); return new Response(null, { status, headers }); }
  const throttle = type === "video/mp4" && req.headers.get("sec-fetch-dest") !== "video";
  console.log(req.method, path, req.headers.get("sec-fetch-dest"), req.headers.get("range") || "", throttle ? "throttled" : "");
  await file.seek(start, Deno.SeekMode.Start);
  let left = end - start + 1;
  const chunk = 64 * 1024;
  const body = new ReadableStream({
    async pull(ctrl) {
      if (left <= 0) { file.close(); ctrl.close(); return; }
      const buf = new Uint8Array(Math.min(chunk, left));
      const n = await file.read(buf);
      if (!n) { file.close(); ctrl.close(); return; }
      left -= n;
      ctrl.enqueue(buf.subarray(0, n));
      if (throttle) await new Promise((r) => setTimeout(r, (n / RATE) * 1000));
    },
    cancel() { try { file.close(); } catch { /* closed */ } },
  });
  return new Response(body, { status, headers });
});
