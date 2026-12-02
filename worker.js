// Serves video files with byte-range support so viewers can skip around in the VSL.
// Cloudflare's static assets always send the whole file, which stops seeking.
// Only requests matching "run_worker_first" in wrangler.jsonc reach this code;
// everything else on the site is served straight from the assets as before.

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start, end;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "invalid";
    start = Math.max(size - suffix, 0);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

function sliceBody(body, start, end) {
  const reader = body.getReader();
  let pos = 0;
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }
        const chunkStart = pos;
        pos += value.byteLength;
        if (pos <= start) continue;
        const from = Math.max(start - chunkStart, 0);
        const to = Math.min(end + 1 - chunkStart, value.byteLength);
        if (to > from) controller.enqueue(value.subarray(from, to));
        if (pos > end) { controller.close(); reader.cancel().catch(() => {}); }
        return;
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

export default {
  async fetch(request, env) {
    const res = await env.ASSETS.fetch(request);
    const isVideo = /\.(mp4|webm|mov)$/i.test(new URL(request.url).pathname);
    if (!isVideo || res.status !== 200) return res;

    const headers = new Headers(res.headers);
    headers.set("Accept-Ranges", "bytes");
    const rangeHeader = request.headers.get("Range");
    let size = Number(res.headers.get("Content-Length")) || 0;
    if (!size) {
      // Some asset responses arrive without a length; ask for it with a HEAD request.
      const head = await env.ASSETS.fetch(new Request(request.url, { method: "HEAD" }));
      size = Number(head.headers.get("Content-Length")) || 0;
    }
    headers.set("X-Range-Debug", [rangeHeader || "none", res.headers.get("Content-Length") || "nolen", size, [...res.headers.keys()].join(",")].join(" | "));
    if (!rangeHeader || !size || request.method !== "GET") {
      return new Response(res.body, { status: 200, headers });
    }

    const range = parseRange(rangeHeader, size);
    if (range === null) return new Response(res.body, { status: 200, headers });
    if (range === "invalid") {
      res.body && res.body.cancel();
      headers.set("Content-Range", `bytes */${size}`);
      headers.delete("Content-Length");
      return new Response(null, { status: 416, headers });
    }

    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    headers.set("Content-Length", String(range.end - range.start + 1));
    return new Response(sliceBody(res.body, range.start, range.end), { status: 206, headers });
  },
};
