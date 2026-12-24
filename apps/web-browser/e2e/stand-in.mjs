// What stands around the browser's page in these tests: RAST (the app's
// host socket, and the way to its WebSockets), RAST's own page with the
// window in it, and the browser's two addresses.
import { spawn } from "node:child_process";
import { createServer as createHttp } from "node:http";
import { connect } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { pause } from "./chrome.mjs";

const TOKEN = "test-token";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".wasm": "application/wasm" };

const listen = (server, where = [0, "127.0.0.1"]) => new Promise((resolve) => server.listen(...where, () => resolve(server.address())));

/** The relay as RAST runs it. */
export async function startRelay(binary, ownPorts) {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  mkdirSync(join(dir, "data"));
  const host = createHttp((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(request.url === "/v1/info" ? JSON.stringify({ hostApi: 19, ownPorts }) : "{}");
  });
  await listen(host, [join(dir, "host.sock")]);
  const socket = join(dir, "app.sock");
  const child = spawn(binary, [], {
    env: { RAST_APP_SOCKET: socket, RAST_HOST_SOCKET: join(dir, "host.sock"), RAST_APP_DATA: join(dir, "data"), RAST_APP_TOKEN: TOKEN },
    stdio: "inherit",
  });
  for (let n = 0; n < 50; n++) {
    try {
      statSync(socket);
      break;
    } catch {
      await pause(50);
    }
  }
  const memory = () => {
    const status = readFileSync(`/proc/${child.pid}/status`, "utf8");
    return { now: Number(/VmRSS:\s+(\d+)/.exec(status)[1]) / 1024, most: Number(/VmHWM:\s+(\d+)/.exec(status)[1]) / 1024 };
  };
  return { socket, stop: () => (child.kill(), host.close()), memory };
}

/** The browser's addresses: the files of its site and nothing else. */
export async function startSite(folder) {
  const server = createHttp((request, response) => {
    const { pathname, searchParams } = new URL(request.url, "http://x");
    const path = normalize(decodeURIComponent(pathname));
    try {
      const file = join(folder, path === "/" ? "index.html" : path);
      const body = readFileSync(file);
      response.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "cache-control": searchParams.has("v") ? "max-age=86400, immutable" : "no-cache",
        "origin-agent-cluster": "?1",
      });
      response.end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  return (await listen(server)).port;
}

const WINDOW = (site) => `<!doctype html><meta charset="utf-8"><title>stand-in</title>
<style>body{margin:0}iframe{position:absolute;inset:0;width:100%;height:100%;border:0;visibility:hidden}iframe.on{visibility:visible}</style>
<script>
const said = [], tabs = {}, ports = {}, sockets = {};
const frames = {};
function bridge(place) {
  const socket = new WebSocket("ws://" + location.host + "/relay/" + place);
  socket.binaryType = "arraybuffer";
  sockets[place] = socket;
  return new Promise((resolve) => {
    socket.onopen = () => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => socket.readyState === 1 && socket.send(data);
      socket.onmessage = ({ data }) => port1.postMessage(data, [data]);
      resolve(port2);
    };
  });
}
async function start(place, relays) {
  const origin = "http://" + place + ".localhost:${site}";
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-pointer-lock allow-presentation");
  frame.allow = "autoplay; fullscreen; encrypted-media; picture-in-picture; clipboard-write";
  frames[place] = frame;
  const hello = new Promise((resolve) => addEventListener("message", (event) => {
    if (event.source === frame.contentWindow && event.origin === origin && event.data.type === "rast-browser.hello") resolve();
  }));
  frame.src = origin + "/";
  document.body.append(frame);
  await hello;
  const { port1, port2 } = new MessageChannel();
  ports[place] = port1;
  const ready = new Promise((resolve, reject) => {
    port1.onmessage = ({ data }) => {
      said.push({ place, ...data });
      if (data.is === "ready") resolve("ready");
      if (data.is === "unable") reject(new Error(data.message));
      if (data.is === "tab") tabs[data.tab] = data.state;
      if (data.is === "closed") delete tabs[data.tab];
    };
  });
  frame.contentWindow.postMessage({ type: "rast-browser.start", place }, origin, [port2]);
  await ready;
  for (const relay of relays) port1.postMessage({ do: "relay", place: relay }, [await bridge(relay)]);
  return "ready";
}
function tell(place, message) { ports[place].postMessage(message); }
function show(place, tab) {
  for (const [name, frame] of Object.entries(frames)) frame.classList.toggle("on", name === place);
  tell(place, { do: "show", tab });
}
</script>`;

/** RAST's page, with the way to the relay. */
export async function startWindow(relay, site, admin = true) {
  const server = createHttp((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-rast": "1" });
    response.end(WINDOW(site));
  });
  server.on("upgrade", (request, client) => {
    const place = request.url.split("/").pop();
    const app = connect(relay.socket, () => {
      const user = JSON.stringify({ id: 1, username: "t", displayName: "T", role: "admin", admin });
      app.write(
        `GET /api/webbrowser/${place} HTTP/1.1\r\nHost: rast-app\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${request.headers["sec-websocket-key"]}\r\n` +
          `X-Rast-Token: ${TOKEN}\r\nX-Rast-User: ${user}\r\n\r\n`,
      );
      app.pipe(client).pipe(app);
    });
    app.on("error", () => client.destroy());
    client.on("error", () => app.destroy());
  });
  return (await listen(server)).port;
}
