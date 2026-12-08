# RAST Browser window protocol

Version 1, first draft (tasks 15 and 16 of `docs/BROWSER-DESIGN.md` §18.11).
The window and the server program (`bin/rast-browser`) talk over one
WebSocket. Tasks 17 and 18 add the video, the input and the clipboard; the
messages they need are listed at the end so the window and the server can be
built against the same page.

## Connection

- URL: `wss://<RAST>/api/browser/ws`, no query string and no subprotocol
  (manifest `app.server.webSockets`).
- RAST checks the person's sign-in, the CSRF token, the `Origin` and the
  access to the app before the upgrade. The window sends
  `{"type": "rast.start", "csrf": "<token>"}` as its first message; RAST
  answers `{"type": "rast.ready"}` and passes the messages after it
  unchanged (`docs/APP-PACKAGES.md`, `hostApi` 12). Messages from the window
  are at most 1 MiB.
- The server receives the account in `X-Rast-User`. **The account is never
  part of a message**: a session is started, attached and stopped for that
  account only, whatever a message says. A session id in `attach` is a hint
  that has to name the account's own session.
- Text messages are JSON objects with a `type`; field names are camelCase.
  Binary messages (video, audio, uploads) arrive with tasks 17 and 18.
- Addresses, titles and searches travel in these messages and are never
  written to a log.

## Window → server

| `type` | Fields | Does |
| --- | --- | --- |
| `start` | `width`, `height`, `scale?` (1, 1.25, 1.5, 2), `audio?`, `locale?` (`en-US`), `timezone?` (`Europe/Berlin`) | Starts the account's browser, or picks up the one that runs. Sizes are cut to RAST's range (320 to 3840 by 240 to 2160) and to even numbers; a locale or time zone RAST would refuse is left out. |
| `attach` | `sessionId` | Picks up the account's running browser, for a reconnect or a second window. Answers `error` `no_session` when the account has no session with that id. |
| `tab.new` | `url?` | Opens a tab (a blank one without `url`). Up to 10 tabs. |
| `tab.close` | `tabId` | Closes a tab. Closing the last tab opens a blank one first. |
| `tab.activate` | `tabId` | Brings a tab to the front. |
| `navigate` | `url`, `tabId?` | Opens an address or searches for words in the tab (the front tab without `tabId`). Only `http` and `https` addresses, bare host names (`example.org`) and searches open; other schemes answer `error` `bad_address`. |
| `back`, `forward`, `reload`, `stop` | `tabId?` | History and loading of the tab (the front tab without `tabId`). |
| `close` | — | Stops the account's browser (RAST ends the session and its encoder lease). |

A `tabId` is a tab's id from a `tabs` message; the server refuses any other
id with `unknown_tab`.

## Server → window

| `type` | Fields | Means |
| --- | --- | --- |
| `starting` | — | The browser is starting (usually 3 s, at most 30 s). |
| `ready` | `sessionId`, `browser {name, version}`, `encoder {api, element}`, `width`, `height`, `scale`, `audio` | The browser runs. Sent first to every window that starts or attaches. |
| `tabs` | `tabs [{id, title, url}]`, `active` | The tabs in the order Chrome created them, and the one in front. Sent on every change, and after `ready`. |
| `nav` | `tabId`, `canGoBack`, `canGoForward` | What Back and Forward offer for the front tab. |
| `ended` | `reason`, `detail?` | The browser ended. `reason` is RAST's (`stopped`, `revoked`, `ended-by-admin`, `access-lost`, `device-gone`, `server-stopped`, `exited` with `detail` `sandbox`, `uplink`, `display`, `crashed`, `disconnected` or `missing`, `rast-stopped`) or `idle` (no window for 30 minutes). |
| `error` | `code`, `message` | A request failed. `message` is for people. |

The window's state follows from these: `starting` → starting, `ready` →
running, `ended` → ended (with the reason).

Error codes: `bad_message`, `not_started`, `no_session`, `unknown_tab`,
`too_many_tabs`, `bad_address`, `empty_address`, `browser_closed`,
`browser_slow`, `browser_refused`, and the start's refusals `not_granted`,
`no_access`, `not_ready`, `too_many_sessions`, `low_memory`, `busy`,
`encoder_busy`, `helper`, `start_failed`, `control_failed`,
`rast_unreachable`.

## HTTP

`GET /api/browser/status` → `{version, hostApi, supported, running,
granted?, ready?}`. `supported` is false below host API 13 ("This RAST needs
an update"). `granted` and `ready` follow `GET /v1/sessions`.

## Reserved for tasks 17 and 18

The server accepts and drops `ack`, `pause`, `resume`, `input` and
`clipboard` now, so a newer window works with it. Later versions add
(`docs/BROWSER-DESIGN.md` §18.9): window → server `input`, `ack {seq}`,
`pause`, `resume`, `clipboard {text}`, `rtc.offer`, `rtc.answer`,
`rtc.candidate`, `upload.*`, `dialog.answer`; server → window `cursor`,
`clipboard {text}`, `download.*`, `chooser`, `dialog`, `rtc.*`; binary
messages for H.264 frames (type 1) and Opus audio (type 3).
