// Open real websites in the browser's page and say how they went.
//   node e2e/look.mjs <out folder> <seconds> <url> ...
// Environment: HEAD=1 draws on a screen (with sound, for videos), DARK=1
// prefers dark pages, LOGS=1 prints the pages' own messages.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openPage, pause, startChrome, until } from "./chrome.mjs";
import { startRelay, startSite, startWindow } from "./stand-in.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [out, seconds, ...urls] = process.argv.slice(2);
const site = await startSite(join(root, process.env.SITE ?? "site-build"));
const relay = await startRelay(join(root, "target/release/rast-web-browser"), [site]);
const port = await startWindow(relay, site);
const head = process.env.HEAD ? ["--autoplay-policy=no-user-gesture-required"] : ["--headless=new"];
const dark = process.env.DARK ? ["--blink-settings=preferredColorScheme=0"] : [];
const chrome = await startChrome({ args: [...head, ...dark, ...(process.env.GPU ?? "--disable-gpu").split(" ")] });
const page = await openPage(chrome, `http://localhost:${port}/`);
await until(() => page.evaluate("typeof start === 'function'"), "the window");
await page.evaluate('Promise.all([start("local", ["web", "local"]), start("web", ["web"])])');

if (process.env.PLAIN) {
  // The same websites in this Chrome by itself, to compare.
  let n = 0;
  for (const url of urls) {
    const tab = await openPage(chrome, url);
    await pause(Number(seconds) * 1000);
    const said = await tab.evaluate(`JSON.stringify({ url: ${JSON.stringify(url)}, at: location.href, title: document.title, text: (document.body?.innerText ?? "").replace(/\\s+/g, " ").slice(0, 160) })`).catch((error) => error.message);
    console.log(said);
    const slow = await tab.evaluate(`JSON.stringify((() => {
      const [page] = performance.getEntriesByType("navigation");
      const all = performance.getEntriesByType("resource");
      const slowest = [...all].sort((a, b) => b.duration - a.duration).slice(0, 8);
      return { answered: Math.round(page.responseStart), content: Math.round(page.domContentLoadedEventEnd), load: Math.round(page.loadEventEnd), requests: all.length, slowest: slowest.map((one) => [Math.round(one.startTime), Math.round(one.duration), one.nextHopProtocol, one.name.slice(0, 90)]) };
    })())`).catch((error) => error.message);
    console.log(" ", slow);
    const { data } = await chrome.send("Page.captureScreenshot", { format: "jpeg", quality: 60 }, tab.sessionId).catch(() => ({}));
    if (data) writeFileSync(join(out, `${++n}.jpg`), Buffer.from(data, "base64"));
    await chrome.send("Target.closeTarget", { targetId: tab.targetId });
  }
  chrome.stop();
  relay.stop();
  process.exit(0);
}

const LOOK = `(() => {
  const frame = document.querySelector("iframe.shown");
  const inner = frame.contentDocument;
  const video = inner.querySelector("video");
  const quality = video?.getVideoPlaybackQuality();
  return {
    text: (inner.body?.innerText ?? "").replace(/\\s+/g, " ").slice(0, 160),
    images: [...inner.images].filter((one) => one.complete && one.naturalWidth > 0).length + "/" + inner.images.length,
    frames: inner.querySelectorAll("iframe").length,
    ...(video && { video: { at: +video.currentTime.toFixed(1), paused: video.paused, muted: video.muted, size: video.videoWidth + "x" + video.videoHeight, frames: quality.totalVideoFrames, dropped: quality.droppedVideoFrames, error: video.error?.message ?? null } }),
  };
})()`;
const origin = `http://web.localhost:${site}`;
if (process.env.TRACE) {
  // Needs a build with `--open`: what every request came to.
  await page.inFrame(origin, "!!globalThis.rastBrowser", `(() => {
    globalThis.trace = [];
    const { network } = rastBrowser;
    const request = network.request.bind(network);
    network.request = async (url, method, body, headers, signal) => {
      const entry = { url: url.href.slice(0, 140), method, at: Math.round(performance.now()) };
      if (${JSON.stringify(process.env.TRACE)} === "headers") entry.sent = headers;
      trace.push(entry);
      try {
        const answer = await request(url, method, body, headers, signal);
        entry.ms = Math.round(performance.now() - entry.at);
        entry.status = answer.status;
        if (${JSON.stringify(process.env.TRACE)} === "headers") entry.got = answer.headers;
        return answer;
      } catch (error) {
        entry.ms = Math.round(performance.now() - entry.at);
        entry.error = String(error.end ?? error);
        entry.why = network.last;
        throw error;
      }
    };
  })()`);
}
let n = 0;
for (const url of urls) {
  const tab = `t${++n}`;
  const began = Date.now();
  await page.evaluate(`(tell("web", { do: "open", tab: "${tab}", url: ${JSON.stringify(url)} }), show("web", "${tab}"))`);
  const state = () => page.evaluate(`tabs["${tab}"] ?? null`);
  let shown = null;
  let loaded = null;
  while (Date.now() - began < Number(seconds) * 1000) {
    const now = await state();
    if (!shown && now?.title) shown = Date.now() - began;
    if (!loaded && now?.url && !now.loading) loaded = Date.now() - began;
    if (loaded && !process.env.STAY && Date.now() - began > loaded + 2500) break;
    if (process.env.STAY && (Date.now() - began) % 10_000 < 300) {
      console.log(`  at ${Math.round((Date.now() - began) / 1000)} s`, JSON.stringify(await page.inFrame(origin, '!!document.querySelector("iframe.shown")', LOOK).catch((error) => error.message)));
    }
    await pause(250);
  }
  const { url: at, title } = (await state()) ?? {};
  const look = await page.inFrame(origin, '!!document.querySelector("iframe.shown")', LOOK).catch((error) => error.message);
  console.log(JSON.stringify({ url, at, title, titleMs: shown, loadedMs: loaded, ...(typeof look === "string" ? { look } : look), relayMb: Math.round(relay.memory().most) }));
  if (process.env.EVAL) {
    // An expression with `inner`, the website's document.
    const code = `(async () => { const inner = document.querySelector("iframe.shown").contentDocument; return (${process.env.EVAL}); })()`;
    console.log("  eval:", JSON.stringify(await page.inFrame(origin, '!!document.querySelector("iframe.shown")', code).catch((error) => error.message)));
  }
  await pause(400);
  const { data } = await chrome.send("Page.captureScreenshot", { format: "jpeg", quality: 60 }, page.sessionId).catch(() => ({}));
  if (data) writeFileSync(join(out, `${n}.jpg`), Buffer.from(data, "base64"));
  if (!process.env.KEEP) await page.evaluate(`tell("web", { do: "close", tab: "${tab}" })`);
}
if (process.env.TRACE) {
  const trace = await page.inFrame(origin, "!!globalThis.trace", "trace");
  writeFileSync(join(out, "trace.json"), JSON.stringify(trace, null, 1));
  const failed = trace.filter(({ error, ms }) => error || ms === undefined);
  console.log(`${trace.length} requests, ${failed.length} without an answer`);
  for (const one of failed.slice(0, 25)) console.log(`  ${JSON.stringify(one)}`);
}
if (process.env.LOGS) {
  const counted = new Map();
  for (const line of page.logs) {
    const short = line.slice(0, 260);
    counted.set(short, (counted.get(short) ?? 0) + 1);
  }
  for (const [line, times] of counted) if (!/quirky|focus-without/.test(line)) console.log(`log ${times}x: ${line}`);
}
chrome.stop();
relay.stop();
process.exit(0);
