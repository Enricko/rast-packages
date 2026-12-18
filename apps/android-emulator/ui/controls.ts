// The emulator's extended controls, as in Android Studio (the toolbar's "…"):
// location, cellular network, battery, phone calls and messages, fingerprint,
// the device itself and the keyboard's shortcuts. Each one is a command of the
// emulator's console, sent by the phone program (`control`).

import { h } from "../../core/dom";
import { errorMessage } from "../../core/ui";
import { toolIcon } from "./icons";
import { memoryLabel, modelLabel, PLACES, readPlace, SHORTCUTS, type DeviceChoices } from "./data";
import { shortcutLabel } from "./keys";

export type Section = "location" | "cellular" | "battery" | "phone" | "fingerprint" | "device" | "shortcuts";

export interface Device {
  name: string;
  android: string;
  api: number;
  abi: string;
  width: number;
  height: number;
  density: number;
  memory: number;
  cores: number;
  storage: string;
  serial: string;
  state?: string;
  /** One of `choices.models`; empty for a phone made otherwise. */
  model?: string;
  choices?: DeviceChoices;
}

export interface Battery {
  level?: number;
  charger?: "ac" | "none";
  status?: string;
  health?: string;
}

export interface ControlsHost {
  ask<T = unknown>(type: string, params?: Record<string, unknown>): Promise<T>;
  failed(error: unknown): void;
  confirm(title: string, message: string, label: string, danger?: boolean): Promise<boolean>;
  /** Turn the phone off, start it cold, or wipe its data (the device panel). */
  power(what: "off" | "coldboot" | "wipe"): void;
  closed(): void;
  mac: boolean;
}

export interface Controls {
  el: HTMLElement;
  open(section?: Section): void;
  close(): void;
  isOpen(): boolean;
}

const SECTIONS: Array<[Section, string, string]> = [
  ["location", "Location", "location"],
  ["cellular", "Cellular", "cellular"],
  ["battery", "Battery", "battery"],
  ["phone", "Phone", "phone"],
  ["fingerprint", "Fingerprint", "fingerprint"],
  ["device", "Device", "device"],
  ["shortcuts", "Shortcuts", "keyboard"],
];

type Choice = [value: string, label: string];

const NETWORKS: Choice[] = [
  ["full", "Full speed"],
  ["lte", "LTE"],
  ["hsdpa", "HSDPA"],
  ["umts", "UMTS (3G)"],
  ["edge", "EDGE"],
  ["gprs", "GPRS"],
  ["gsm", "GSM"],
];
const DELAYS: Choice[] = [
  ["none", "None"],
  ["umts", "UMTS"],
  ["edge", "EDGE"],
  ["gprs", "GPRS"],
];
const SIGNALS: Choice[] = [
  ["4", "Great"],
  ["3", "Good"],
  ["2", "Moderate"],
  ["1", "Poor"],
  ["0", "None"],
];
const REGISTRATIONS: Choice[] = [
  ["home", "Home"],
  ["roaming", "Roaming"],
  ["searching", "Searching"],
  ["denied", "Denied (emergency calls only)"],
  ["unregistered", "Unregistered (off)"],
];
const CHARGERS: Choice[] = [
  ["ac", "AC charger"],
  ["none", "None"],
];
const STATUSES: Choice[] = [
  ["charging", "Charging"],
  ["discharging", "Discharging"],
  ["not-charging", "Not charging"],
  ["full", "Full"],
  ["unknown", "Unknown"],
];
const HEALTHS: Choice[] = [
  ["good", "Good"],
  ["overheat", "Overheated"],
  ["dead", "Dead"],
  ["overvoltage", "Overvoltage"],
  ["failure", "Failed"],
  ["unknown", "Unknown"],
];

export function createControls(host: ControlsHost): Controls {
  let section: Section = "location";
  let shown = false;
  let loaded = false;
  const cellular = { network: "full", delay: "none", signal: "4", voice: "home", data: "home" };

  const status = h("p", { class: "phone-x-status", ariaLive: "polite" });
  let statusTimer = 0;
  const done = (text: string): void => {
    status.textContent = text;
    window.clearTimeout(statusTimer);
    statusTimer = window.setTimeout(() => {
      status.textContent = "";
    }, 4000);
  };

  async function send(params: Record<string, unknown>, said: string, button?: HTMLButtonElement): Promise<boolean> {
    if (button) button.disabled = true;
    try {
      await host.ask("control", params);
      done(said);
      return true;
    } catch (error) {
      host.failed(error);
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }

  // ------------------------------------------------------------ helpers

  const field = (label: string, control: HTMLElement, hint?: string): HTMLElement =>
    h("label", { class: "phone-x-field" }, h("span", { class: "phone-x-label" }, label), control, hint ? h("span", { class: "phone-x-hint" }, hint) : null);

  const choose = (choices: Choice[], value: string, changed: (value: string) => void): HTMLSelectElement => {
    const select = h("select", { class: "input phone-x-select" });
    for (const [key, label] of choices) select.append(h("option", { value: key, selected: key === value }, label));
    select.addEventListener("change", () => changed(select.value));
    return select;
  };

  const button = (label: string, run: (button: HTMLButtonElement) => void, kind = "btn"): HTMLButtonElement => {
    const one = h("button", { class: kind, type: "button" }, label);
    one.addEventListener("click", () => run(one));
    return one;
  };

  const pane = (title: string, ...children: Array<HTMLElement | null>): HTMLElement =>
    h("div", { class: "phone-x-pane" }, h("h3", { class: "phone-x-title" }, title), ...children);

  // ----------------------------------------------------------- sections

  function location(): HTMLElement {
    const latitude = h("input", { class: "input", type: "text", inputMode: "decimal", placeholder: "-6.2088", value: "-6.2088" });
    const longitude = h("input", { class: "input", type: "text", inputMode: "decimal", placeholder: "106.8456", value: "106.8456" });
    const set = (go?: HTMLButtonElement): void => {
      const place = readPlace(latitude.value, longitude.value);
      if (!place) {
        host.failed(new Error("Give a latitude from -90 to 90 and a longitude from -180 to 180."));
        return;
      }
      void send({ what: "location", ...place }, `The phone is at ${place.latitude}, ${place.longitude}.`, go);
    };
    const places = h("div", { class: "phone-x-chips" });
    for (const [name, lat, lng] of PLACES) {
      places.append(
        button(
          name,
          () => {
            latitude.value = String(lat);
            longitude.value = String(lng);
            set();
          },
          "phone-x-chip",
        ),
      );
    }
    const mine =
      "geolocation" in navigator
        ? button("Use this computer's location", (one) => {
            one.disabled = true;
            navigator.geolocation.getCurrentPosition(
              (where) => {
                one.disabled = false;
                latitude.value = where.coords.latitude.toFixed(6);
                longitude.value = where.coords.longitude.toFixed(6);
                set();
              },
              (error) => {
                one.disabled = false;
                host.failed(new Error(error.message || "The browser did not give a location."));
              },
            );
          })
        : null;
    return pane(
      "Location",
      h("p", { class: "phone-x-text" }, "Apps on the phone see this as its GPS position."),
      h("div", { class: "phone-x-row" }, field("Latitude", latitude), field("Longitude", longitude)),
      h("div", { class: "phone-x-actions" }, button("Set location", (go) => set(go), "btn btn-primary"), mine),
      h("span", { class: "phone-x-label" }, "Places"),
      places,
    );
  }

  function cellularPane(): HTMLElement {
    const change = (key: keyof typeof cellular, param: string, said: string) => (value: string) => {
      cellular[key] = value;
      void send({ what: "cellular", [param]: param === "signal" ? Number(value) : value }, said);
    };
    return pane(
      "Cellular",
      h("p", { class: "phone-x-text" }, "How the phone's mobile network behaves: its speed, its delay and its signal."),
      field("Network type", choose(NETWORKS, cellular.network, change("network", "network", "The network type changed."))),
      field("Network delay", choose(DELAYS, cellular.delay, change("delay", "delay", "The network delay changed."))),
      field("Signal strength", choose(SIGNALS, cellular.signal, change("signal", "signal", "The signal strength changed."))),
      h(
        "div",
        { class: "phone-x-row" },
        field("Voice status", choose(REGISTRATIONS, cellular.voice, change("voice", "voice", "The voice status changed."))),
        field("Data status", choose(REGISTRATIONS, cellular.data, change("data", "data", "The data status changed."))),
      ),
    );
  }

  function battery(): HTMLElement {
    const level = h("input", { class: "phone-x-range", type: "range", min: "0", max: "100", step: "1", value: "100" });
    const shown = h("output", { class: "phone-x-value" }, "100%");
    level.addEventListener("input", () => {
      shown.textContent = `${level.value}%`;
    });
    level.addEventListener("change", () => void send({ what: "battery", level: Number(level.value) }, `The battery is at ${level.value}%.`));
    const charger = choose(CHARGERS, "ac", (value) => void send({ what: "battery", charger: value }, value === "ac" ? "The charger is plugged in." : "The charger is unplugged."));
    const state = choose(STATUSES, "charging", (value) => void send({ what: "battery", status: value }, "The battery status changed."));
    const health = choose(HEALTHS, "good", (value) => void send({ what: "battery", health: value }, "The battery health changed."));
    void host
      .ask<{ battery?: Battery }>("controls")
      .then(({ battery: now = {} }) => {
        if (typeof now.level === "number") {
          level.value = String(now.level);
          shown.textContent = `${now.level}%`;
        }
        if (now.charger) charger.value = now.charger;
        if (now.status) state.value = now.status;
        if (now.health) health.value = now.health;
      })
      .catch(() => undefined);
    return pane(
      "Battery",
      field("Charge level", h("div", { class: "phone-x-slider" }, level, shown)),
      field("Charger connection", charger),
      h("div", { class: "phone-x-row" }, field("Battery status", state), field("Battery health", health)),
    );
  }

  function phone(): HTMLElement {
    const number = h("input", { class: "input", type: "text", inputMode: "tel", value: "+16505551212", placeholder: "+16505551212" });
    const text = h("textarea", { class: "input phone-x-message", rows: 3, placeholder: "Write a message" });
    const send_sms = (go: HTMLButtonElement): void => {
      if (!text.value.trim()) {
        host.failed(new Error("Write the message first."));
        return;
      }
      void send({ what: "sms", number: number.value, text: text.value }, "The message arrived on the phone.", go).then((sent) => {
        if (sent) text.value = "";
      });
    };
    return pane(
      "Phone",
      h("p", { class: "phone-x-text" }, "Calls and text messages that come to the phone from this number."),
      field("From", number),
      h(
        "div",
        { class: "phone-x-actions" },
        button("Call the phone", (go) => void send({ what: "call", number: number.value }, "The phone is ringing.", go), "btn btn-primary"),
        button("Hang up", (go) => void send({ what: "hangup", number: number.value }, "The call ended.", go)),
      ),
      field("Message", text),
      h("div", { class: "phone-x-actions" }, button("Send message", send_sms)),
    );
  }

  function fingerprint(): HTMLElement {
    const fingers: Choice[] = Array.from({ length: 10 }, (_, i) => [String(i + 1), `Finger ${i + 1}`]);
    let finger = "1";
    const which = choose(fingers, finger, (value) => {
      finger = value;
    });
    const touch = button(
      "Touch the sensor",
      (go) => {
        void send({ what: "fingerprint", finger: Number(finger) }, `Finger ${finger} touched the sensor.`, go).then(() =>
          window.setTimeout(() => void host.ask("control", { what: "fingerprint-up" }).catch(() => undefined), 400),
        );
      },
      "btn btn-primary",
    );
    return pane(
      "Fingerprint",
      h("p", { class: "phone-x-text" }, "Add a fingerprint in the phone's Settings → Security first (it asks for a screen lock), touching the sensor when Android asks."),
      field("Finger", which),
      h("div", { class: "phone-x-actions" }, touch),
    );
  }

  function device(): HTMLElement {
    const facts = h("dl", { class: "phone-x-facts" }, h("dt", {}, "Reading the phone…"));
    const card = h(
      "div",
      { class: "phone-x-device" },
      h("div", { class: "phone-x-device-icon" }, toolIcon("device", 28)),
      h("div", { class: "phone-x-device-name" }, h("strong", {}, "RAST phone"), h("span", {}, "One phone for your account")),
    );
    void host
      .ask<Device>("device")
      .then((it) => {
        const name = card.querySelector("strong");
        if (name) name.textContent = it.name;
        const rows: Array<[string, string]> = [
          ["System", `${it.android} (API ${it.api}), ${it.abi}`],
          ["Screen", `${it.width} × ${it.height}, ${it.density} dpi`],
          ["Memory", memoryLabel(it.memory)],
          ["CPU cores", String(it.cores)],
          ["Storage", it.storage.replace(/G$/, " GB")],
          ["Serial", it.serial],
        ];
        facts.replaceChildren(...rows.flatMap(([key, value]) => [h("dt", {}, key), h("dd", {}, value)]));
        if (it.choices) hardware.replaceChildren(...settings(it, it.choices));
      })
      .catch((error: unknown) => facts.replaceChildren(h("dt", {}, errorMessage(error))));
    const hardware = h("div", { class: "phone-x-hardware" });
    return pane(
      "Device",
      card,
      facts,
      hardware,
      h(
        "div",
        { class: "phone-x-actions" },
        button("Cold boot", () => host.power("coldboot")),
        button("Power off", () => host.power("off")),
        button(
          "Wipe data",
          () => {
            void host
              .confirm("Wipe the phone's data?", "Every app you installed on the phone, and what they saved, is deleted. The phone starts as new.", "Wipe data", true)
              .then((yes) => {
                if (yes) host.power("wipe");
              });
          },
          "btn btn-danger",
        ),
      ),
      h("p", { class: "phone-x-hint" }, "From VS Code, adb finds this phone as emulator-5554."),
    );
  }

  /** The model, memory and cores to choose; saved, they apply at the
   * phone's next start (now, when it is on). */
  function settings(it: Device, offered: DeviceChoices): HTMLElement[] {
    const models: Choice[] = offered.models.map((model) => [model.id, modelLabel(model)]);
    if (!it.model) models.unshift(["", `Its own screen — ${it.width} × ${it.height}, ${it.density} dpi`]);
    const model = choose(models, it.model ?? "", () => {});
    const memory = choose(offered.memory.map((mb) => [String(mb), memoryLabel(mb)]), String(it.memory), () => {});
    const cores = choose(offered.cores.map((n) => [String(n), `${n} cores`]), String(it.cores), () => {});
    const on = it.state === "ready" || it.state === "booting";
    const save = button(
      on ? "Save and restart" : "Save",
      (go) => {
        go.disabled = true;
        void host
          .ask<Device>("settings", { model: model.value, memory: Number(memory.value), cores: Number(cores.value) })
          .then(() => done(on ? "Saved. The phone is starting again with them." : "Saved. The phone starts with them next time."))
          .catch((error: unknown) => host.failed(error))
          .finally(() => {
            go.disabled = false;
          });
      },
      "btn btn-primary",
    );
    return [
      h("span", { class: "phone-x-label" }, "Model, memory and processor"),
      field("Model", model, "A larger screen draws slower: the phone draws in software."),
      h("div", { class: "phone-x-row" }, field("Memory", memory), field("CPU cores", cores)),
      h("div", { class: "phone-x-actions" }, save),
      h("p", { class: "phone-x-hint" }, on ? "Saving restarts the phone. Its apps and files are kept." : "Its apps and files are kept."),
    ];
  }

  function shortcuts(): HTMLElement {
    const list = h("dl", { class: "phone-x-facts phone-x-keys" });
    for (const [action, label] of SHORTCUTS) list.append(h("dt", {}, label), h("dd", {}, h("kbd", {}, shortcutLabel(action, host.mac))));
    list.append(h("dt", {}, "Back"), h("dd", {}, h("kbd", {}, "Esc"), " or the right mouse button"));
    list.append(h("dt", {}, "Swipe"), h("dd", {}, "Drag, or the mouse wheel"));
    return pane("Keyboard shortcuts", h("p", { class: "phone-x-text" }, "With the phone's screen selected."), list);
  }

  const builders: Record<Section, () => HTMLElement> = {
    location,
    cellular: cellularPane,
    battery,
    phone,
    fingerprint,
    device,
    shortcuts,
  };

  // ------------------------------------------------------------- window

  const nav = h("nav", { class: "phone-x-nav", role: "tablist", ariaLabel: "Extended controls" });
  const tabs = new Map<Section, HTMLButtonElement>();
  for (const [id, label, icon] of SECTIONS) {
    const tab = h("button", { class: "phone-x-tab", type: "button", role: "tab" }, toolIcon(icon, 18), h("span", {}, label));
    tab.addEventListener("click", () => show(id));
    tabs.set(id, tab);
    nav.append(tab);
  }
  const body = h("div", { class: "phone-x-body", role: "tabpanel" });
  const shut = h("button", { class: "phone-x-close", type: "button", title: "Close", ariaLabel: "Close the extended controls" }, toolIcon("close", 18));
  shut.addEventListener("click", () => close());
  const el = h(
    "aside",
    { class: "phone-x", hidden: true, ariaLabel: "Extended controls" },
    h("header", { class: "phone-x-head" }, h("h2", {}, "Extended controls"), shut),
    h("div", { class: "phone-x-main" }, nav, h("div", { class: "phone-x-content" }, body, status)),
  );
  el.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  });

  function show(next: Section): void {
    section = next;
    for (const [id, tab] of tabs) {
      tab.classList.toggle("is-active", id === next);
      tab.setAttribute("aria-selected", String(id === next));
    }
    status.textContent = "";
    body.replaceChildren(builders[next]());
    loaded = true;
  }

  function open(next?: Section): void {
    shown = true;
    el.hidden = false;
    if (next || !loaded) show(next ?? section);
    (tabs.get(section) as HTMLButtonElement).focus({ preventScroll: true });
  }

  function close(): void {
    if (!shown) return;
    shown = false;
    el.hidden = true;
    host.closed();
  }

  return { el, open, close, isOpen: () => shown };
}
