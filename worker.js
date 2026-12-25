// Workers static assets ignore Range requests. Without them Chrome can't seek the recordings and
// Apple's players refuse to load them. wrangler.jsonc sends only /media/* here.
export default {
  async fetch(request, env) {
    const response = await env.ASSETS.fetch(request);
    if (request.method !== "GET" || response.status !== 200) return response;

    const headers = new Headers(response.headers);
    headers.set("accept-ranges", "bytes");

    const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "") ?? [];
    const ifRange = request.headers.get("if-range");
    const stale = ifRange && ifRange !== headers.get("etag");
    if ((!from && !to) || stale) return new Response(response.body, { headers });

    const body = await response.arrayBuffer();
    const size = body.byteLength;
    const start = from ? Number(from) : Math.max(0, size - Number(to));
    const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
    headers.delete("content-length");
    if (start > end) {
      headers.set("content-range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set("content-range", `bytes ${start}-${end}/${size}`);
    return new Response(body.slice(start, end + 1), { status: 206, headers });
  },
};
