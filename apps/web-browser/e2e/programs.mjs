// Websites for these tests: programs on this computer's localhost that say
// what a test wants to hear, and run a test's script in a page of theirs.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

/** One WebSocket: answers each message with itself, after a first one with its request's headers. */
function socket(request, client) {
  const accept = createHash("sha1")
    .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  client.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const say = (kind, payload) => {
    const head = payload.length < 126 ? [0x80 | kind, payload.length] : [0x80 | kind, 126, payload.length >> 8, payload.length & 255];
    client.write(Buffer.concat([Buffer.from(head), payload]));
  };
  say(1, Buffer.from(JSON.stringify(request.headers)));
  let rest = Buffer.alloc(0);
  client.on("error", () => {});
  client.on("data", (data) => {
    rest = Buffer.concat([rest, data]);
    while (rest.length >= 6) {
      let length = rest[1] & 127;
      let at = 2;
      if (length === 126) {
        length = rest.readUInt16BE(2);
        at = 4;
      }
      if (rest.length < at + 4 + length) return;
      const mask = rest.subarray(at, at + 4);
      const payload = Buffer.from(rest.subarray(at + 4, at + 4 + length).map((byte, n) => byte ^ mask[n % 4]));
      const kind = rest[0] & 15;
      rest = rest.subarray(at + 4 + length);
      if (kind === 8) {
        say(8, payload);
        client.end();
        return;
      }
      if (kind === 1 || kind === 2) say(kind, payload);
    }
  });
}

/** A program that listens on localhost under every name ending in it. */
export async function startProgram(address = "127.0.0.1") {
  const asked = [];
  const runs = new Map();
  const heard = new Map();
  let next = 1;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://program");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const { method, headers } = request;
    asked.push({ method, path: url.pathname, query: url.search, headers, body });
    const [, what, id] = url.pathname.split("/");
    if (what === "run" && runs.has(id)) {
      const { html, script, head } = runs.get(id);
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", ...head });
      response.end(`<!doctype html><title>run ${id}</title><body>${html}<script>
const report = (value) => fetch("/report/${id}", { method: "POST", body: JSON.stringify(value ?? null) });
const attempt = async (what) => { try { return await what(); } catch (error) { return "refused: " + error.name; } };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (ms = 1500) => new Promise((resolve) => {
  addEventListener("message", ({ data, origin, source }) => resolve({ data, origin, source }), { once: true });
  setTimeout(() => resolve(null), ms);
});
const loaded = (frame) => new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
(async () => {
  try { await report(await (async () => { ${script} })()); }
  catch (error) { await report({ failed: String(error?.stack ?? error) }); }
})();</script>`);
      return;
    }
    if (what === "report") {
      heard.get(id)?.(JSON.parse(body));
      response.end("ok");
      return;
    }
    if (what === "events") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      let n = 0;
      const timer = setInterval(() => {
        response.write(`data: ${++n}\n\n`);
        if (n === 3) {
          clearInterval(timer);
          setTimeout(() => response.end(), 3000);
        }
      }, 60);
      return;
    }
    if (what === "bytes") {
      const size = Number(id);
      const range = /^bytes=(\d+)-(\d*)$/.exec(headers.range ?? "");
      const [from, to] = range ? [Number(range[1]), range[2] ? Number(range[2]) : size - 1] : [0, size - 1];
      response.writeHead(range ? 206 : 200, {
        "content-type": "application/octet-stream",
        "accept-ranges": "bytes",
        "content-length": to - from + 1,
        ...(range ? { "content-range": `bytes ${from}-${to}/${size}` } : {}),
      });
      response.end(Buffer.alloc(to - from + 1, 7));
      return;
    }
    if (what === "steps") {
      // An address that leads on `id` times; "round" never ends.
      const left = Number(id);
      if (left === 0) response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>arrived</title>");
      else response.writeHead(302, { location: `/steps/${left ? left - 1 : id}` }).end();
      return;
    }
    if (what === "broken") {
      response.writeHead(200, { "content-length": 1000 });
      response.write("x".repeat(100));
      setTimeout(() => response.destroy(), 50);
      return;
    }
    // Everything else says what its address tells it to.
    const told = JSON.parse(url.searchParams.get("say") ?? "{}");
    const { status = 200, headers: said = {}, body: text } = (method === "OPTIONS" ? told.options : told) ?? { status: 405 };
    const mine = Object.fromEntries(
      Object.entries(said).map(([name, value]) => [
        name,
        Array.isArray(value) ? value : String(value).replace("$origin", headers.origin ?? "none"),
      ]),
    );
    if (mine.etag && headers["if-none-match"] === mine.etag) {
      response.writeHead(304, { etag: mine.etag }).end();
      return;
    }
    response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...mine });
    response.end(text ?? JSON.stringify({ method, headers, body }));
  });
  server.on("upgrade", (request, client) => {
    asked.push({ method: "SOCKET", path: request.url, headers: request.headers });
    socket(request, client);
  });
  const port = await new Promise((resolve) => server.listen(0, address, () => resolve(server.address().port)));
  return {
    port,
    asked,
    /** An address that answers as told. */
    says: (host, told = {}, path = "/says") => `http://${host}.localhost:${port}${path}?say=${encodeURIComponent(JSON.stringify(told))}`,
    /** A page with this script; `value` gives what the script returned. */
    page: (host, script, { html = "", head = {} } = {}) => {
      const id = String(next++);
      runs.set(id, { html, script, head });
      const value = new Promise((resolve) => heard.set(id, resolve));
      return { url: `http://${host}.localhost:${port}/run/${id}`, value };
    },
    stop: () => server.close(),
  };
}

/**
 * A website other websites sign people in with, as Google's does: it asks who
 * is there once, keeps that in a cookie, and from then on answers at once. An
 * answer goes back in one of the ways such websites have (`way`): an address
 * to go on to, a form, or a message to the page that opened the window.
 */
export async function startSignIn() {
  const asked = [];
  const text = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://sign-in");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const fields = new URLSearchParams(Buffer.concat(chunks).toString());
    asked.push({ method: request.method, path: url.pathname });
    const page = (body, headers = {}) =>
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "cross-origin-opener-policy": "same-origin-allow-popups", ...headers }).end(`<!doctype html>${body}`);
    if (request.method === "POST") {
      response.writeHead(303, { location: fields.get("next"), "set-cookie": "who=ann; Path=/; HttpOnly; SameSite=Lax" }).end();
      return;
    }
    if (url.pathname === "/button") {
      // The button that a website puts in its page, in a frame.
      const next = `/authorize?way=frame`;
      page(`<title>button</title><body style="margin:0"><button style="width:300px;height:40px">Continue</button><script>
        document.querySelector("button").onclick = () => open(${text(next)}, "signin", "width=500,height=600");
        addEventListener("message", ({ data, origin, source }) => { if (data.code && origin === location.origin) parent.postMessage(data, "*"); });
      </script>`, { "x-frame-options": "ALLOWALL" });
      return;
    }
    if (!/(^|; )who=ann(;|$)/.test(request.headers.cookie ?? "")) {
      page(`<title>who is there</title><form method=post style="position:fixed;left:0;top:0"><input type=hidden name=next value="${request.url.replaceAll("&", "&amp;")}">
        <input name=password type=password value=x hidden><button style="width:300px;height:40px">I am Ann</button></form>`);
      return;
    }
    const { back, way, state } = Object.fromEntries(url.searchParams);
    if (way === "message" || way === "frame") {
      const to = back ? new URL(back).origin : null;
      page(`<title>done</title><script>opener.postMessage({ code: "ann" }, ${to ? text(to) : "location.origin"}); close();</script>`);
    } else if (way === "form") {
      page(`<title>back</title><form method=post action="${back.replaceAll("&", "&amp;")}"><input type=hidden name=code value=ann></form><script>document.forms[0].submit()</script>`);
    } else {
      const to = new URL(back);
      to.searchParams.set("code", "ann");
      if (state) to.searchParams.set("state", state);
      response.writeHead(302, { location: to.href }).end();
    }
  });
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  return {
    port,
    asked,
    origin: `http://id.localhost:${port}`,
    authorize: (back, more = {}) => `http://id.localhost:${port}/authorize?${new URLSearchParams({ back, ...more })}`,
    stop: () => server.close(),
  };
}
