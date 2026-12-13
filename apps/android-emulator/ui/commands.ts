// RAST AI at work on the phone: the methods of its `use_app` tool, answered
// by this window (RAST's `ctx.onRequest`). Points are the phone's own pixels,
// as in the picture `ui.screenshot` gives.

import { phoneKey } from "./keys";
import type { PhoneLink, PhoneState } from "./link";

interface Command {
  id: string;
  label: string;
  params: Record<string, string>;
}

export const COMMANDS: Command[] = [
  { id: "app.install", label: "Install an app (an .apk in the person's files)", params: { path: "like /site/app-debug.apk" } },
  { id: "app.start", label: "Start an installed app", params: { package: "like com.example.app" } },
  { id: "app.stop", label: "Stop an app", params: { package: "like com.example.app" } },
  { id: "app.list", label: "The apps the person installed", params: {} },
  { id: "app.uninstall", label: "Remove an app and its data", params: { package: "like com.example.app" } },
  { id: "logs.read", label: "The phone's log (logcat), newest last", params: { search: "a word, such as the package or FATAL", lines: "how many to look through (default 1000)" } },
  { id: "shell.run", label: "Run a command in the phone's shell (adb shell)", params: { command: "like dumpsys battery" } },
  { id: "phone.rotate", label: "Turn the phone (upright, or on its side)", params: {} },
  { id: "phone.restart", label: "Turn the phone off and on", params: {} },
  { id: "phone.location", label: "Set the phone's GPS position", params: { latitude: "like -6.2088", longitude: "like 106.8456" } },
  { id: "phone.battery", label: "Set the phone's battery", params: { level: "0 to 100", charger: "ac or none" } },
  { id: "phone.network", label: "Set the phone's mobile network", params: { network: "full, lte, hsdpa, umts, edge, gprs or gsm", signal: "0 (none) to 4 (great)" } },
  { id: "phone.call", label: "Call the phone from a number", params: { number: "like +16505551212" } },
  { id: "phone.sms", label: "Send the phone a text message", params: { number: "like +16505551212", text: "the message" } },
];

const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const PAUSE_MS = 1500;
const PAUSE_LIMIT_MS = 30_000;

export function createCommands(options: {
  link(): PhoneLink | null;
  state(): PhoneState;
  /** When the person last touched or typed, and how often since asked. */
  person: { at: number; times: number };
}): (method: string, params: unknown) => Promise<unknown> {
  const link = (): PhoneLink => {
    const now = options.link();
    const state = options.state();
    if (state.state === "licence") throw new Error("The phone is not set up yet: the person reads and accepts Google's licence in the Android Emulator window first.");
    if (state.state === "failed") throw new Error(state.message ?? "The phone could not start.");
    if (!now || state.state !== "ready") throw new Error(`The phone is still starting (${state.step ?? state.state}); try again in half a minute.`);
    return now;
  };
  const number = (params: Record<string, unknown>, name: string): number => {
    const value = params[name];
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`give ${name} as a number`);
    return value;
  };
  const word = (params: Record<string, unknown>, name: string): string => {
    const value = params[name];
    if (typeof value !== "string" || !value.trim()) throw new Error(`give ${name}`);
    return value;
  };
  const app = (params: Record<string, unknown>): string => {
    const name = word(params, "package").trim();
    if (!PACKAGE.test(name)) throw new Error("give the app's package, like com.example.app");
    return name;
  };
  const here = () => {
    const { state, width, height } = options.state();
    return { path: null, name: null, dirty: false, holder: null, saved: [], active: null, documents: false, phone: state, width, height };
  };

  async function execute(command: string, params: Record<string, unknown>): Promise<unknown> {
    switch (command) {
      case "app.install":
        return { installed: await link().ask("install", { path: word(params, "path") }) };
      case "app.start":
        return link().ask("shell", { command: `monkey -p ${app(params)} -c android.intent.category.LAUNCHER 1 2>&1 | tail -n 2` });
      case "app.stop":
        return link().ask("shell", { command: `am force-stop ${app(params)}` });
      case "app.list":
        return link().ask("shell", { command: "pm list packages -3" });
      case "app.uninstall":
        return link().ask("shell", { command: `pm uninstall ${app(params)}` });
      case "logs.read":
        return link().ask("logs", { lines: typeof params.lines === "number" ? params.lines : 1000, search: typeof params.search === "string" ? params.search : "" });
      case "shell.run":
        return link().ask("shell", { command: word(params, "command") });
      case "phone.rotate":
        return link().ask("rotate");
      case "phone.restart":
        return link().ask("restart");
      case "phone.location":
        return link().ask("control", { what: "location", latitude: number(params, "latitude"), longitude: number(params, "longitude") });
      case "phone.battery":
        return link().ask("control", {
          what: "battery",
          ...(typeof params.level === "number" ? { level: params.level } : {}),
          ...(typeof params.charger === "string" ? { charger: params.charger } : {}),
        });
      case "phone.network":
        return link().ask("control", {
          what: "cellular",
          ...(typeof params.network === "string" ? { network: params.network } : {}),
          ...(typeof params.signal === "number" ? { signal: params.signal } : {}),
        });
      case "phone.call":
        return link().ask("control", { what: "call", number: word(params, "number") });
      case "phone.sms":
        return link().ask("control", { what: "sms", number: word(params, "number"), text: word(params, "text") });
      default:
        throw new Error(`unknown command ${command}; engine.commands lists them`);
    }
  }

  return async (method, raw) => {
    const params = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    switch (method) {
      case "rast.state":
        return here();
      case "rast.pause": {
        // The person's own touches and keys come first.
        const until = Date.now() + PAUSE_LIMIT_MS;
        while (Date.now() - options.person.at < PAUSE_MS && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 200));
        const worked = options.person.times;
        options.person.times = 0;
        return { ...here(), worked };
      }
      case "rast.openFile": {
        const path = word(params, "path");
        if (!/\.apk$/i.test(path)) throw new Error("the phone installs .apk files");
        await link().ask("install", { path });
        return here();
      }
      case "ui.screenshot": {
        const png = await link().ask<string>("screenshot");
        const { width, height } = options.state();
        return { png, width, height };
      }
      case "ui.inspect":
      case "document.inspect":
        return link().ask("screen");
      case "ui.click":
        await link().ask("tap", { x: number(params, "x"), y: number(params, "y"), count: typeof params.count === "number" ? params.count : 1, hold: params.button === "right" ? 0.8 : 0.05 });
        return "tapped";
      case "ui.drag":
        await link().ask("drag", { x: number(params, "x"), y: number(params, "y"), toX: number(params, "toX"), toY: number(params, "toY") });
        return "swiped";
      case "ui.scroll": {
        const x = number(params, "x");
        const y = number(params, "y");
        const far = (value: unknown) => (typeof value === "number" ? Math.max(Math.min(value, 600), -600) : 0);
        await link().ask("drag", { x, y, toX: x - far(params.dx), toY: y - far(params.dy) });
        return "scrolled";
      }
      case "ui.text":
        await link().ask("text", { text: word(params, "text") });
        return "typed";
      case "ui.key": {
        const name = word(params, "key");
        const key = phoneKey(name);
        if (!key) throw new Error(`the phone has no key ${name}; it has Back, Home, Recents, Power, VolumeUp, VolumeDown, Enter, Backspace, Tab and the arrows`);
        await link().ask("key", { key });
        return `pressed ${name}`;
      }
      case "engine.commands": {
        const search = typeof params.search === "string" ? params.search.toLowerCase() : "";
        return { commands: COMMANDS.filter((one) => `${one.id} ${one.label}`.toLowerCase().includes(search)) };
      }
      case "engine.execute":
        return execute(word(params, "command"), (params.params && typeof params.params === "object" ? params.params : {}) as Record<string, unknown>);
      default:
        throw new Error(`unknown method ${method}`);
    }
  };
}
