// An Android phone as a RAST window. RAST runs the account's phone program in
// a container (`POST /api/android/start`); this window shows its screen,
// takes the person's touches and keys to it, and answers RAST AI. The phone
// belongs to the account, not to the window: every window of the account
// shows the same one, and it goes on when they close.
//
// It looks and works like Android Studio's emulator window: the phone in its
// frame, fitted to the window as it is resized or at a zoom; the side
// toolbar (power, volume, rotate, screenshot, zoom, Back, Home, Overview);
// the extended controls (`controls.ts`); and its keyboard shortcuts.

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { confirmDialog, errorMessage, pickFiles } from "../../core/ui";
import { isApk, mayBringApps, pathsOf, putApk, RAST_FILES } from "./apks";
import { createCommands } from "./commands";
import { createControls } from "./controls";
import { toolIcon } from "./icons";
import { phonePoint, shortcut, shortcutLabel, typed, type Action } from "./keys";
import { deviceLayout, zoomLabel, zoomStep, type Zoom } from "./layout";
import { connectPhone, type PhoneLink, type PhoneState } from "./link";
import { createScreen, showsVideo, type PhoneScreen } from "./screen";

interface Started {
  state: "running" | "preparing";
  message?: string;
}

interface Licence {
  text: string;
  hash: string;
  parts: string[];
  size: number;
}

const PREPARING_RETRY_MS = 5000;
/** Letters typed quickly go together. */
const TYPING_MS = 60;
/** Holding the power button this long opens Android's power menu. */
const LONG_PRESS_MS = 600;
const MAC = /mac|iphone|ipad/i.test(`${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`);

export function mountPhone(ctx: AppContext): AppInstance {
  let disposed = false;
  let retry = 0;
  let link: PhoneLink | null = null;
  let screen: PhoneScreen | null = null;
  let state: PhoneState = { state: "connecting", width: 720, height: 1600 };
  /** An .apk the window was opened with: installed once the phone is on. */
  let wanted: string | null = null;
  const person = { at: 0, times: 0 };

  ctx.root.classList.add("phone");
  const canvas = h("canvas", { class: "phone-screen" });
  canvas.width = state.width;
  canvas.height = state.height;
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "application");
  canvas.setAttribute("aria-label", "The phone's screen: click to touch, type to write");
  const note = h("div", { class: "phone-note", hidden: true });
  const device = h("div", { class: "phone-device" }, h("div", { class: "phone-camera", ariaHidden: true }), canvas, note);
  const badge = h("div", { class: "phone-zoom-badge", hidden: true, ariaLive: "polite" });
  const busy = h("div", { class: "phone-busy", hidden: true, role: "status" });
  const drop = h("div", { class: "phone-drop", hidden: true }, "Drop an .apk to install it");
  const view = h("div", { class: "phone-view" }, device);

  // ---------------------------------------------------------- the toolbar

  const buttons = new Map<Action | "install", HTMLButtonElement>();
  const tool = (action: Action | "install", icon: string, label: string): HTMLButtonElement => {
    const keys = action === "install" ? "" : shortcutLabel(action, MAC);
    const button = h("button", { class: "phone-tool", type: "button", title: keys ? `${label} (${keys})` : label }, toolIcon(icon));
    button.setAttribute("aria-label", label);
    if (action !== "power") {
      button.addEventListener("click", () => {
        if (action === "install") void choose();
        else run(action);
        if (action !== "controls") canvas.focus({ preventScroll: true });
      });
    }
    buttons.set(action, button);
    return button;
  };
  const group = (...items: HTMLElement[]): HTMLElement => h("div", { class: "phone-tool-group" }, ...items);
  const power = tool("power", "power", "Power (hold for the power menu)");
  let pressed = 0;
  power.addEventListener("pointerdown", (event) => {
    if (event.button === 0) pressed = Date.now();
  });
  power.addEventListener("click", () => {
    const held = pressed > 0 && Date.now() - pressed >= LONG_PRESS_MS;
    pressed = 0;
    key("power", held);
    canvas.focus({ preventScroll: true });
  });
  const toolbar = h(
    "div",
    { class: "phone-toolbar", role: "toolbar", ariaLabel: "The phone's controls" },
    group(power, tool("volumeup", "volumeUp", "Volume up"), tool("volumedown", "volumeDown", "Volume down")),
    group(tool("rotateLeft", "rotateLeft", "Rotate left"), tool("rotateRight", "rotateRight", "Rotate right")),
    group(tool("screenshot", "camera", "Take a screenshot"), tool("zoomIn", "zoomIn", "Zoom in"), tool("zoomOut", "zoomOut", "Zoom out"), tool("fit", "fit", "Fit to window")),
    group(tool("back", "back", "Back"), tool("home", "home", "Home"), tool("overview", "overview", "Overview")),
    group(tool("install", "install", "Install an app (.apk)"), tool("controls", "more", "Extended controls")),
  );
  const controls = createControls({
    ask: (type, params) => (link ? link.ask(type, params) : Promise.reject(new Error("The phone is still starting."))),
    failed: (error) => failed(error),
    confirm: (title, message, confirmLabel, danger) => confirmDialog({ title, message, confirmLabel, danger, within: ctx.root }),
    power: (what) => {
      controls.close();
      if (what === "off") void link?.ask("poweroff").catch(failed);
      else if (what === "coldboot") void link?.ask("restart").catch(failed);
      else void link?.ask("wipe").catch(failed);
    },
    closed: () => canvas.focus({ preventScroll: true }),
    mac: MAC,
  });
  const stage = h("div", { class: "phone-stage", hidden: true }, h("div", { class: "phone-port" }, view, badge, busy, drop), toolbar);
  const page = h("div", { class: "phone-page" });
  ctx.root.append(stage, controls.el, page);

  // ------------------------------------------------------------ the size

  let zoom: Zoom = "fit";
  let frame = 0;
  let badgeTimer = 0;
  function relayout(): void {
    frame = 0;
    const layout = deviceLayout({ width: view.clientWidth, height: view.clientHeight }, state, zoom);
    device.style.setProperty("--bezel", `${layout.bezel}px`);
    device.style.width = `${layout.frame.width}px`;
    device.style.height = `${layout.frame.height}px`;
    canvas.style.width = `${layout.screen.width}px`;
    canvas.style.height = `${layout.screen.height}px`;
    device.classList.toggle("is-side", state.width > state.height);
    view.classList.toggle("is-zoomed", zoom !== "fit");
    const zoomIn = buttons.get("zoomIn");
    if (zoomIn) zoomIn.title = `Zoom in (${shortcutLabel("zoomIn", MAC)}), now ${zoomLabel(zoom, layout.scale)}`;
    (buttons.get("fit") as HTMLButtonElement).classList.toggle("is-on", zoom === "fit");
  }
  const later = (): void => {
    if (!frame) frame = window.requestAnimationFrame(relayout);
  };
  const resized = new ResizeObserver(later);
  resized.observe(view);
  function zoomTo(next: Zoom): void {
    zoom = next;
    relayout();
    badge.textContent = zoomLabel(zoom, deviceLayout({ width: view.clientWidth, height: view.clientHeight }, state, zoom).scale);
    badge.hidden = false;
    window.clearTimeout(badgeTimer);
    badgeTimer = window.setTimeout(() => {
      badge.hidden = true;
    }, 1200);
  }

  // ------------------------------------------------------------ the pages

  function say(title: string, text: string, options: { progress?: number; busy?: boolean; action?: [string, () => void] } = {}): void {
    stage.hidden = true;
    page.hidden = false;
    const parts: HTMLElement[] = [h("h2", {}, title), h("p", {}, text)];
    if (options.progress !== undefined) {
      const bar = h("progress", { class: "phone-progress" });
      bar.max = 1;
      bar.value = options.progress;
      parts.push(bar);
    } else if (options.busy) parts.push(h("div", { class: "phone-spinner" }));
    if (options.action) {
      const [label, run] = options.action;
      const button = h("button", { class: "btn btn-primary", type: "button" }, label);
      button.addEventListener("click", run);
      parts.push(button);
    }
    page.replaceChildren(h("div", { class: "phone-message" }, ...parts));
  }

  async function licence(): Promise<void> {
    say("Set up your phone", "Reading Google's licence…", { busy: true });
    let terms: Licence;
    try {
      terms = await (link as PhoneLink).ask<Licence>("licence");
    } catch (error) {
      if (!disposed) say("Google's licence did not arrive", errorMessage(error), { action: ["Try again", () => void licence()] });
      return;
    }
    if (disposed || state.state !== "licence") return;
    const agree = h("input", { type: "checkbox" });
    const go = h("button", { class: "btn btn-primary", type: "button" }, "Accept and download");
    go.disabled = true;
    agree.addEventListener("change", () => {
      go.disabled = !agree.checked;
    });
    go.addEventListener("click", () => {
      go.disabled = true;
      link?.ask("accept", { hash: terms.hash }).catch((error: unknown) => {
        ctx.toast.error(errorMessage(error));
        void licence();
      });
    });
    const text = h("pre", { class: "phone-licence" }, terms.text);
    text.tabIndex = 0;
    stage.hidden = true;
    page.hidden = false;
    page.replaceChildren(
      h(
        "div",
        { class: "phone-setup" },
        h("h2", {}, "Set up your phone"),
        h(
          "p",
          {},
          `The phone is Google's Android Emulator. RAST downloads it from Google (${Math.round(terms.size / 1e6)} MB, about 3 GB once unpacked) into Android/Sdk in your home folder, after you accept Google's licence.`,
        ),
        text,
        h("label", { class: "phone-agree" }, agree, h("span", {}, "I have read and accept the Android SDK licence")),
        h("div", { class: "phone-actions" }, go),
      ),
    );
  }

  function onFrame(text: string | null): void {
    page.hidden = true;
    stage.hidden = false;
    note.hidden = text === null;
    if (text !== null) note.replaceChildren(h("div", { class: "phone-spinner" }), h("p", {}, text));
    later();
  }

  function show(next: PhoneState): void {
    const before = state.state;
    state = next;
    screen?.on(next.state === "ready");
    ctx.setTitle(next.state === "ready" ? "Android Emulator - RAST phone:5554" : "Android Emulator");
    if (next.state !== "ready" && next.state !== "booting" && next.state !== "connecting" && next.state !== "starting") controls.close();
    switch (next.state) {
      case "ready":
        onFrame(null);
        if (before !== "ready") canvas.focus({ preventScroll: true });
        if (wanted) {
          const path = wanted;
          wanted = null;
          void install(path);
        }
        break;
      case "licence":
        if (before !== "licence") void licence();
        break;
      case "installing":
        say("Setting up your phone", `${next.step ?? "Downloading"}…`, { progress: (next.done ?? 0) / Math.max(next.total ?? 1, 1) });
        break;
      case "off":
        say("The phone is off", "Its apps and files are kept.", { action: ["Turn it on", () => void link?.ask("start").catch(failed)] });
        break;
      case "failed":
        say("The phone stopped", next.message ?? "Android did not start.", { action: ["Try again", () => void link?.ask("start").catch(failed)] });
        break;
      case "booting":
        onFrame(next.note ?? "Android is starting. It takes about half a minute.");
        if (next.note && before !== "booting") ctx.toast.info(next.note);
        break;
      default:
        if (before === "ready" || before === "booting") onFrame("Connecting to the phone…");
        else say("Starting your phone", "Android takes about half a minute to start.", { busy: true });
    }
  }

  const failed = (error: unknown): void => {
    if (!disposed) ctx.toast.error(errorMessage(error));
  };

  // -------------------------------------------------------------- the phone

  async function open(): Promise<void> {
    window.clearTimeout(retry);
    link?.close();
    link = null;
    say("Starting your phone", "One moment…", { busy: true });
    let started: Started;
    try {
      started = await ctx.api.post<Started>("/api/android/start");
    } catch (error) {
      if (!disposed) say("The phone did not start", errorMessage(error), { action: ["Try again", () => void open()] });
      return;
    }
    if (disposed) return;
    if (started.state === "preparing") {
      say("Getting the server ready", started.message ?? "This takes a few minutes the first time.", { busy: true });
      retry = window.setTimeout(() => void open(), PREPARING_RETRY_MS);
      return;
    }
    const video = await showsVideo();
    if (disposed) return;
    screen?.close();
    screen = createScreen(canvas, video, () => void link?.ask("refresh").catch(() => undefined));
    state = { ...state, state: "connecting" };
    link = connectPhone({
      video,
      state: show,
      frame: (isKey, unit) => screen?.frame(isKey, unit),
      lost: () => {
        if (!disposed) void open();
      },
    });
  }

  function key(name: string, long = false): void {
    void link?.ask("key", long ? { key: name, long } : { key: name }).catch(failed);
  }

  async function turn(direction: "left" | "right"): Promise<void> {
    try {
      const now = await link?.ask<string>("rotate", { direction });
      if (now?.startsWith("kept")) ctx.toast.info("The app in front keeps the screen as it is. Apps that can turn follow the phone.");
    } catch (error) {
      failed(error);
    }
  }

  async function snap(): Promise<void> {
    const button = buttons.get("screenshot") as HTMLButtonElement;
    button.disabled = true;
    device.classList.remove("is-flash");
    void device.offsetWidth;
    device.classList.add("is-flash");
    try {
      const path = await (link as PhoneLink).ask<string>("snap");
      ctx.toast.success(`Saved the screenshot in your files: ${path.replace(/^\//, "")}`);
    } catch (error) {
      failed(error);
    } finally {
      button.disabled = false;
    }
  }

  function run(action: Action): void {
    switch (action) {
      case "power":
        return key("power");
      case "volumeup":
      case "volumedown":
      case "back":
      case "home":
      case "menu":
        return key(action);
      case "overview":
        return key("recents");
      case "rotateLeft":
        return void turn("left");
      case "rotateRight":
        return void turn("right");
      case "screenshot":
        return void snap();
      case "zoomIn":
      case "zoomOut": {
        const now = deviceLayout({ width: view.clientWidth, height: view.clientHeight }, state, zoom).scale;
        return zoomTo(zoomStep(now, action === "zoomIn" ? 1 : -1));
      }
      case "fit":
        return zoomTo("fit");
      case "controls":
        return controls.isOpen() ? controls.close() : controls.open();
    }
  }

  /** What goes on, until the last of it is done. */
  const works: string[] = [];
  function work(text: string): { say(next: string): void; end(): void } {
    let mine = text;
    const draw = (): void => {
      busy.hidden = works.length === 0;
      busy.replaceChildren(h("div", { class: "phone-spinner" }), h("span", {}, works.at(-1) ?? ""));
    };
    works.push(mine);
    draw();
    return {
      say(next) {
        works[works.indexOf(mine)] = next;
        mine = next;
        draw();
      },
      end() {
        works.splice(works.indexOf(mine), 1);
        draw();
      },
    };
  }

  async function install(path: string): Promise<void> {
    const going = work(`Installing ${path.split("/").pop()}…`);
    try {
      const name = await (link as PhoneLink).ask<string>("install", { path });
      ctx.toast.success(`${name} is installed. Find it among the phone's apps.`);
    } catch (error) {
      failed(error);
    } finally {
      going.end();
    }
  }

  /** The computer's file, by way of the person's files. */
  async function bring(file: File): Promise<void> {
    const going = work(`Uploading ${file.name}…`);
    let path: string;
    try {
      path = await putApk(ctx.api, file, (part) => going.say(`Uploading ${file.name}… ${Math.round(part * 100)}%`));
    } catch (error) {
      return failed(error);
    } finally {
      going.end();
    }
    if (!disposed) await install(path);
  }

  let over = 0;
  const landing = (event: DragEvent): boolean => state.state === "ready" && mayBringApps(event.dataTransfer?.types ?? []);
  stage.addEventListener("dragenter", (event) => {
    if (!landing(event)) return;
    event.preventDefault();
    over += 1;
    drop.hidden = false;
  });
  stage.addEventListener("dragover", (event) => {
    if (!landing(event)) return;
    event.preventDefault();
    event.dataTransfer!.dropEffect = "copy";
  });
  stage.addEventListener("dragleave", () => {
    over = Math.max(0, over - 1);
    if (over === 0) drop.hidden = true;
  });
  stage.addEventListener("drop", (event) => {
    over = 0;
    drop.hidden = true;
    if (!landing(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const paths = pathsOf(event.dataTransfer!.getData(RAST_FILES)).filter(isApk);
    // Files dragged inside RAST may come as files of the computer, too.
    const files = paths.length ? [] : [...event.dataTransfer!.files].filter((file) => isApk(file.name));
    if (paths.length + files.length === 0) {
      ctx.toast.info("Drop an .apk file to install it on the phone.");
      return;
    }
    void (async () => {
      for (const path of paths) await install(path);
      for (const file of files) await bring(file);
    })();
  });

  async function choose(): Promise<void> {
    const chosen = await pickFiles(ctx, { accept: ".apk", title: "Choose apps to install", multiple: true });
    for (const file of chosen) if (!disposed) await install(file.path);
  }

  // ------------------------------------------------------- touches and keys

  let touching: number | null = null;
  const worked = (): void => {
    person.at = Date.now();
  };
  const touch = (event: PointerEvent, down: boolean): void => {
    const { x, y } = phonePoint(event, canvas.getBoundingClientRect(), state);
    link?.touch(x, y, down);
    worked();
  };
  canvas.addEventListener("pointerdown", (event) => {
    if (touching !== null || event.button > 0) return;
    event.preventDefault();
    canvas.focus({ preventScroll: true });
    touching = event.pointerId;
    canvas.setPointerCapture(event.pointerId);
    person.times += 1;
    touch(event, true);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (event.pointerId === touching) touch(event, true);
  });
  for (const end of ["pointerup", "pointercancel"] as const) {
    canvas.addEventListener(end, (event) => {
      if (event.pointerId !== touching) return;
      touching = null;
      touch(event, false);
    });
  }
  // The right button is Back, as in Google's own window.
  canvas.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    key("back");
  });

  // The wheel swipes.
  let wheel = 0;
  let swiping = false;
  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      wheel += event.deltaMode === 1 ? event.deltaY * 30 : event.deltaY;
      if (swiping) return;
      swiping = true;
      const at = phonePoint(event, canvas.getBoundingClientRect(), state);
      window.setTimeout(() => {
        const far = Math.max(Math.min(wheel * 1.5, 700), -700);
        wheel = 0;
        person.times += 1;
        worked();
        const toY = Math.min(Math.max(at.y - far, 120), state.height - 160);
        void link
          ?.ask("drag", { x: at.x, y: at.y, toX: at.x, toY })
          .catch(() => undefined)
          .finally(() => {
            swiping = false;
          });
      }, 40);
    },
    { passive: false },
  );

  let letters = "";
  let typing = 0;
  let order: Promise<unknown> = Promise.resolve();
  const inOrder = (type: string, params: Record<string, unknown>): void => {
    order = order.then(() => link?.ask(type, params)).catch(failed);
  };
  const flush = (): void => {
    window.clearTimeout(typing);
    typing = 0;
    if (!letters) return;
    const text = letters;
    letters = "";
    inOrder("text", { text });
  };
  canvas.addEventListener("keydown", (event) => {
    const action = shortcut(event);
    if (action) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat || action.startsWith("volume")) run(action);
      return;
    }
    const what = typed(event);
    if (!what) return;
    event.preventDefault();
    event.stopPropagation();
    person.times += 1;
    worked();
    if ("text" in what) {
      letters += what.text;
      if (!typing) typing = window.setTimeout(flush, TYPING_MS);
      return;
    }
    flush();
    inOrder("key", { key: what.key });
  });
  canvas.addEventListener("paste", (event) => {
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!text) return;
    event.preventDefault();
    flush();
    inOrder("text", { text });
  });

  // ------------------------------------------------------------------ RAST

  const take = (params: unknown): void => {
    const path = params && typeof params === "object" ? (params as { path?: unknown }).path : undefined;
    if (typeof path !== "string" || !/\.apk$/i.test(path)) return;
    if (state.state === "ready") void install(path);
    else wanted = path;
  };
  ctx.onReopen(take);
  ctx.onRequest(createCommands({ link: () => link, state: () => state, person }));
  const dispose = (): void => {
    disposed = true;
    resized.disconnect();
    window.cancelAnimationFrame(frame);
    window.clearTimeout(badgeTimer);
    window.clearTimeout(retry);
    window.clearTimeout(typing);
    link?.close();
    screen?.close();
  };
  ctx.onDispose(dispose);
  take(ctx.params);
  void open();
  return { destroy: dispose };
}
