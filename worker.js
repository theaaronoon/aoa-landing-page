// Serves video files with byte-range support so viewers can skip around in the VSL.
// Cloudflare's static assets always send the whole file, which stops seeking.
// Only requests matching "run_worker_first" in wrangler.jsonc reach this code;
// everything else on the site is served straight from the assets as before.

// Size of each video, matched to its ETag so a replaced file is never sliced with a stale size.
// When you replace a video, update its entry or delete it (an unknown file still works, just slower).
// The ETag is the first 32 hex characters of blake3(base64(file bytes) + extension), as Wrangler computes it.
const KNOWN_SIZES = {
  "/assets/vsl-2.mp4": { size: 21582926, etag: '"6b1f3b29d6a837079241e442650ec67d"' },
};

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
    if (!rangeHeader || request.method !== "GET") {
      return new Response(res.body, { status: 200, headers });
    }

    // The asset store does not report a length, which a range reply needs.
    // Known videos carry their size here; any other file is measured by reading it.
    let body = res.body;
    const known = KNOWN_SIZES[new URL(request.url).pathname];
    let size = Number(res.headers.get("Content-Length")) || 0;
    const tag = (e) => (e || "").replace(/^W\//, "").replace(/"/g, "");
    if (!size && known && tag(known.etag) === tag(res.headers.get("ETag"))) size = known.size;
    if (!size) {
      const buf = await res.arrayBuffer();
      size = buf.byteLength;
      body = new Response(buf).body;
    }
    const range = parseRange(rangeHeader, size);
    if (range === null) return new Response(body, { status: 200, headers });
    if (range === "invalid") {
      body && body.cancel();
      headers.set("Content-Range", `bytes */${size}`);
      headers.delete("Content-Length");
      return new Response(null, { status: 416, headers });
    }

    const length = range.end - range.start + 1;
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    headers.set("Content-Length", String(length));
    let out = sliceBody(body, range.start, range.end);
    if (typeof FixedLengthStream !== "undefined") {
      // Lets Cloudflare send a real Content-Length for the slice.
      const fixed = new FixedLengthStream(length);
      out.pipeTo(fixed.writable).catch(() => {});
      out = fixed.readable;
    }
    return new Response(out, { status: 206, headers });
  },
};
