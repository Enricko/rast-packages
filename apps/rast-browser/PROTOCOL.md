# RAST Browser window protocol

Version 1 (tasks 15–24 of `docs/BROWSER-DESIGN.md` §18.11 in the RAST
repository). The window and the server program (`bin/rast-browser`) talk over
one WebSocket; the server program and the stream program
(`bin/rast-browser-stream`) over the session's stream socket (the last
section). Both programs and the window ship together in one package, so the
version moves with them.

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

### Reconnect

A socket that closes is opened again at once, then after 0.25 s, doubling
up to 8 s while the server stays away; a window that reaches `rast.ready`
starts the count again. The window sends `attach` with the session id it
knew, and the server answers `ready`, makes it the viewer and asks the
stream program for a key frame first, so the page shows again within about
2 s. Input typed while the socket was away is dropped.

A socket can also go quiet without closing (a cut the device does not
notice). The shown window sends `ping` when it heard nothing for 1 s, and
drops the socket and opens another when it heard nothing for 3 s. A hidden
window does neither.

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
| `fit` | as `start` | "Fit to window": stops the account's browser and starts it again at this size (see "Screen size"). Nothing happens when the size, cut as `start` cuts it, is the screen's already. Taken from the viewer only (from any window when the session has no picture), and at most once every 5 s per account (`resize_failed` otherwise). |

A `tabId` is a tab's id from a `tabs` message; the server refuses any other
id with `unknown_tab`.

## Server → window

| `type` | Fields | Means |
| --- | --- | --- |
| `starting` | — | The browser is starting (usually 3 s, at most 30 s). |
| `ready` | `sessionId`, `browser {name, version}`, `encoder {api, element}`, `width`, `height`, `scale`, `audio` | The browser runs. Sent first to every window that starts or attaches. |
| `tabs` | `tabs [{id, title, url}]`, `active` | The tabs in the order Chrome created them, and the one in front. Sent on every change, and after `ready`. |
| `nav` | `tabId`, `canGoBack`, `canGoForward` | What Back and Forward offer for the front tab. |
| `ended` | `reason`, `detail?` | The browser ended. `reason` is RAST's (`stopped`, `revoked`, `ended-by-admin`, `access-lost`, `device-gone`, `server-stopped`, `exited` with `detail` `sandbox`, `uplink`, `display`, `crashed`, `disconnected` or `missing`, `rast-stopped`), `idle` (no window for 30 minutes) or `resized` (a window asked for `fit`: the browser comes back at the new size, and a window's `start` picks it up). |
| `error` | `code`, `message` | A request failed. `message` is for people. |

The window's state follows from these: `starting` → starting, `ready` →
running, `ended` → ended (with the reason).

Error codes: `bad_message`, `not_started`, `no_session`, `unknown_tab`,
`too_many_tabs`, `bad_address`, `empty_address`, `browser_closed`,
`browser_slow`, `browser_refused`, and the start's refusals `not_granted`,
`no_access`, `not_ready`, `too_many_sessions`, `low_memory`, `busy`,
`encoder_busy`, `helper`, `start_failed`, `control_failed`,
`rast_unreachable`, and `fit`'s `resize_failed` (RAST could not stop the
browser: it runs on at its old size).

## Screen size

The browser's screen keeps the size it started with: Xvfb cannot change it
in place. A window of another size shows the picture letterboxed. When the
window's size, cut as `start` cuts it, differs from the screen's by 16 px or
more, the shown viewer offers "Fit to window" in its toolbar. It says what
follows, then sends `fit` with its size. The server ends the session
(RAST's `DELETE /v1/sessions/{id}`; every window hears `ended` `resized`)
and starts a new one at that size, under the same per-account turn as a
start, so a `start` from another window waits and picks up the new session.
Chrome brings the tabs back (`RestoreOnStartup`); a page's unsent input is
lost.

## HTTP

`GET /api/browser/status` → `{version, hostApi, supported, running,
granted?, ready?}`. `supported` is false below host API 13 ("This RAST needs
an update"). `granted` and `ready` follow `GET /v1/sessions`.

## Video and input (W)

The window that sent `start` or `attach` last is the session's **viewer**:
it gets the video and its input counts. An earlier window of the account
stays connected for tabs and control and gets `viewer {active: false}`; it
takes the video back with `resume`.

### Window → server

| `type` | Fields | Does |
| --- | --- | --- |
| `input` | `kind` and the fields below | One input event, in the session's screen pixels (`ready.width` × `ready.height`); coordinates are clamped to the screen. Dropped unless the window is the viewer. |
| `text` | `text` (1 to 4096 characters) | Text the key table lacks (an emoji, a character typed through a dead key) goes to the page as typed text. |
| `ack` | `seq` | Frame `seq` was decoded (not drawn). |
| `keyframe` | — | The decoder needs a key frame (an error, or after a reconnect). |
| `pause` | — | The window is hidden: no video until `resume`. |
| `resume` | — | The window is shown: video again, starting with a key frame. A window that is not the viewer becomes it. |

`input` kinds:

| `kind` | Fields |
| --- | --- |
| `move` | `x`, `y` |
| `button` | `button` (0 left, 1 middle, 2 right, 3 back, 4 forward), `down` (bool), `x`, `y` |
| `wheel` | `dx`, `dy` (pixels, as `WheelEvent` in `DOM_DELTA_PIXEL`), `x`, `y` |
| `key` | `code` (DOM `KeyboardEvent.code`, e.g. `KeyA`, `Enter`, `ShiftLeft`), `down` (bool) |
| `release` | — (the window lost focus: every key and button held is let go) |

Keys go by `code` on a US layout; the window maps Mac shortcuts before it
sends them (Cmd+C → Ctrl+C, …). Unknown codes are dropped.

### Server → window

| `type` / binary | Means |
| --- | --- |
| binary, type 1 | One H.264 access unit (Annex B), header big-endian: `u8 type` (1), `u8 flags` (bit 0: key frame), `u32 seq`, `f64 serverMs` (the stream program's clock when it was encoded, ms), then the data. 14 bytes of header. |
| binary, type 3 | One Opus packet: 20 ms of 48 kHz stereo, 96 kbit/s. The same 14-byte header (`type` 3, `flags` 0, `seq` counting packets). Sent only to the viewer, without acks; a window that is behind loses packets, not the picture. Long silence sends nothing (sound starts again with the next packet). |
| `viewer` | `active` (bool): whether this window gets the video. |
| `cursor` | `serial`, and the first time a shape is sent `width`, `height`, `xhot`, `yhot`, `rgba` (base64 of `width × height × 4` bytes, straight alpha; at most 128 × 128). A `cursor` with only `serial` names a shape sent before. |

## WebRTC (R)

A window that has `RTCPeerConnection` and is the shown viewer asks for R.
The stream program offers H.264 video (NACK, PLI, FIR), Opus sound and an
ordered data channel `input`. Its candidates are UDP host candidates on
real interfaces only (LAN, Tailscale; no loopback, link-local or container
bridges). The window answers over this socket. The window's candidates are
never sent or added (nor `a=candidate` lines in its answer): the path forms
from the window's own checks (peer-reflexive).

GStreamer accepts any DTLS certificate, so the stream program checks the
window's certificate itself. The answer must carry exactly one SHA-256
`a=fingerprint` (the same on every line), and the certificate must match it.
Until it does, no input from the channel is taken and `rtc.use` stays off.
A mismatch ends R (`rtc.state failed`). When the channel opens, the window compares the
round trip of R's candidate pair with the socket's (`ping`/`pong`). R is
used only when it takes at most 80 % of the socket's time, as on a LAN or
over Tailscale. Through the Tunnel alone, ICE finds no path and W stays.

| `type` | Direction | Fields | Means |
| --- | --- | --- | --- |
| `rtc.start` | window → server | — | Make an offer (a new one replaces the old). Viewer only, not while paused. |
| `rtc.offer` | server → window | `sdp` | The stream program's offer (at most 64 KiB). |
| `rtc.answer` | window → server | `sdp` | The window's answer (at most 64 KiB, one per offer). |
| `rtc.candidate` | server → window | `candidate`, `sdpMLineIndex` | One of the stream program's ICE candidates (at most 1 KiB). |
| `rtc.state` | server → window | `state` | The ICE state: `new`, `checking`, `connected`, `completed`, `failed`, `disconnected`, `closed`. |
| `rtc.channel` | server → window | `open` | The `input` channel opened or closed. |
| `rtc.use` | window → server | `on` | Picture and sound go over R (`true`, starting with a key frame; refused with `rtc.state failed` before the certificate check passes), or back over this socket (`false`). |
| `rtc.stop` | window → server | — | End R. |
| `ping` | window → server | `t` | Answered at once with `pong {t}`. |

While R is in use, input events go on the `input` channel as the socket's
`input` messages, from the first picture R shows (before it, the stream
program has not taken `rtc.use` yet and drops channel input). The stream
program holds coordinates to the screen itself. Channel input is taken only while R is in use. The window's key
frame requests (PLI, FIR) are taken at most every 0.5 s. Typed text, acks and everything else stay on the socket. The
picture plays in a `<video>` under the canvas, which keeps the pointer and
the keys, with `jitterBufferTarget` 0.

From R's first picture on, the window sends `{"type": "ping", "t"}` on the
`input` channel every 0.5 s, and the stream program answers `{"type":
"pong", "t"}` on it (at most every 0.1 s, only while R is in use, from a
thread of its own: webrtcbin's callbacks never call into webrtcbin).

R ends, and W takes over with a key frame, when:
- the ICE connection fails or closes, or the channel closes;
- no pong came for 2 s (the path broke, or stalled);
- no picture comes within 3 s of the switch;
- the window is hidden, or another window becomes the viewer.

A failed try is repeated after 30 s, three times at most.

## Clipboard

Plain text both ways, from and to the shown viewer only, never logged.

| `type` | Direction | Fields | Means |
| --- | --- | --- | --- |
| `clipboard` | window → server | `text` (at most 1 MiB of UTF-8; the whole message stays under RAST's 1 MiB limit), `paste` (default `false`) | The device's text. The stream program owns X's `CLIPBOARD` with it and, with `paste`, types Ctrl+V (pressing Control only when no Control key is held). |
| `clipboard` | server → window | `text` (at most 1 MiB) | The page copied this text. The window writes it to the device's clipboard at once only within 5 s of the person's click or key in the window; otherwise, or when the browser refuses or asks first, on the next click or key there. A text that waits over 60 s is dropped. |

Paste starts from the device's shortcut: Cmd+V on a Mac, and Ctrl+V or
Shift+Insert elsewhere. The window lets the browser fire its own `paste`
event on the hidden text box. The device's text comes from that event, so
no clipboard permission is asked for. Copy needs nothing from the window:
the page's Ctrl+C (Cmd+C on a Mac) reaches Chrome as usual, and the stream
program sees the new `CLIPBOARD` owner (XFixes).

The stream program answers `TARGETS`, `UTF8_STRING`, `TEXT` and
`text/plain;charset=utf-8` for its own text. It reads the page's text as
`UTF8_STRING` in one piece and passes over an `INCR` transfer, which Chrome
uses only far above 1 MiB.

## Downloads

Chrome handles every download itself (`Browser.setDownloadBehavior`
`default`, events on) into the session's `downloads/` folder, which RAST's
policy names (`DownloadDirectory`), so RAST's `DownloadRestrictions` and
Safe Browsing apply; a download they block ends `cancelled`. (`allow` and
`allowAndName` would skip both.) A finished one is taken only when the path
Chrome reports (`filePath`) is a plain name right in that folder; it is
opened without following links and taken only as a regular file with one
link, owned by the browser's user, at most 4 GiB. A download Chrome holds
for a warning of its own stays `downloading` until it is stopped. It moves into the
account's Home → Downloads (`/Downloads`, made when missing) with RAST's
chunked upload in 8 MiB pieces, is recorded in the activity log
(`browser.download`, the file's path and size) and leaves the session's
folder. RAST adds ` (1)` to a name that is taken. At most 20 downloads run
at once.

| `type` | Direction | Fields | Means |
| --- | --- | --- | --- |
| `download` | server → window | `id` (Chrome's), `name`, `state`, `received`, `total` (0 while unknown), `path` (once `done`), `code` (once `failed`) | `state`: `downloading` (Chrome fetches it), `saving` (it moves into the account's files), `done`, `failed` or `cancelled`. Notes come at most every 250 ms per download, and to every window of the account; a window that joins hears the downloads under way. |
| `download.cancel` | window → server | `id` | Stops it, while Chrome fetches it or while it moves. |

Failure codes: `too_large` (over 4 GiB), `quota` (the account's storage is
full), `too_many`, `unsafe_file` (not the browser's own plain file),
`no_access`, `unavailable` (RAST busy or unreachable), `failed`.

## File choosers

Every tab is attached as Chrome reports it, with `Page.enable`,
`Page.setInterceptFileChooserDialog` and `Target.setAutoAttach` for frames of
other sites, which get the same in turn. RAST's policy turns Chrome's own
file dialogs off (`AllowFileSelectionDialogs` false), so a chooser opens
only here. Page dialogs (`alert`, `confirm`, `prompt`) stay Chrome's own:
they show in the picture and answer to the pointer and keys.

| `type` | Direction | Fields | Means |
| --- | --- | --- | --- |
| `chooser` | server → window | `id`, `multiple`, `accept` (the input's, at most 1024 characters) | A page asks for files. The shown window asks where they come from: this device or the account's RAST files. A newer chooser closes the open one. |
| `upload.device` | window → server | `id`, `files` (`[{name, size}]`) | The device's files, from the shown viewer; their bytes follow as binary messages. |
| (binary) | window → server | byte 0 = 4, bytes 1–4 the chooser's `id` (big-endian), then at most 512 KiB of file bytes | The files' bytes, in order, file after file. The window keeps at most 2 MiB unacknowledged. |
| `upload.rast` | window → server | `id`, `paths` (absolute paths in the account's files, from File Station's picker) | The server reads them through the host API in 8 MiB ranges, as the account. |
| `upload.progress` | server → window | `id`, `received`, `total` | Bytes written so far; also the device upload's acknowledgement. |
| `upload.cancel` | window → server | `id` | The person closed the chooser or stopped the upload. |
| `chooser.closed` | server → window | `id`, `done`, `code` | The files are in the page (`done`), or the chooser closed without them. |

One chooser takes at most 100 files (one where the input takes one) and
2 GiB; a session's uploads take at most 4 GiB in all. Each file is written
as `uploads/c<id>-<n>/<name>` (0640, the browser's group; the name cleaned
of folders and control characters), so it keeps its name in the page, and
`DOM.setFileInputFiles` hands the files to the input. They stay until the
session ends, as the page reads them when it sends them. Failure codes:
`too_many_files`, `too_large`, `too_many_bytes`, `write_failed`,
`interrupted` (the sending window left), `page_gone`, `bad_path`,
`not_found`, `no_access`, `unavailable`, `no_chooser`.

## Stream socket (server ↔ stream program)

`stream.sock` in the session's `stream/` folder (RAST waits for it; mode
0660, the package's group). The server connects as the package's user and
checks `SO_PEERCRED` = RAST's `peers.streamUid`; the stream program accepts
one client, checks `SO_PEERCRED` = the session's `packageUid`, and drops an
earlier client when a new one connects.

Each message: `u32` big-endian length of what follows, `u8` kind, payload.
Kind 0 is a JSON object (UTF-8), kind 1 a video frame exactly as the window
gets it (the 14-byte header and the data), kind 2 an audio packet exactly as
the window gets it (binary type 3). A message is at most 8 MiB; a
longer one ends the connection.

Server → stream program (JSON):

| `type` | Fields | Does |
| --- | --- | --- |
| `config` | `element` (`nvh264enc`, `vah264enc` or `x264enc`: the lease's), `fps` (30 or 60), `kbps` (start bitrate), `maxKbps` | First message, once per connection. Builds the encoder; nothing is captured before it. A second `config` is refused. |
| `resume` | — | A viewer is there: capture and send, beginning with a key frame. |
| `pause` | — | No viewer: stop capturing and sending (input still works). |
| `ack` | `seq`, `queued` (bytes the server still holds for the viewer) | A frame was decoded. |
| `keyframe` | — | The next frame is a key frame. |
| `input` | as the window's, coordinates already clamped | XTest event. |
| `rtc.start`, `rtc.answer`, `rtc.use`, `rtc.stop` | as the window's, with only the known fields | R (see "WebRTC (R)"). `pause` ends R too. |
| `clipboard` | `text`, `paste` | The viewer's text (see "Clipboard"). |

Stream program → server (JSON):

| `type` | Fields | Means |
| --- | --- | --- |
| `hello` | `version`, `width`, `height` (the X screen) | Sent once after the client is accepted. |
| `cursor` | as the window's | The pointer's shape changed (XFixes), relayed to the viewer as is. |
| `error` | `code`, `message` | The encoder or the capture failed; the program goes on with input. |
| `rtc.offer`, `rtc.candidate`, `rtc.state`, `rtc.channel` | as the window's | R, relayed to the viewer only. |
| `clipboard` | `text` | The page copied text, relayed to the shown viewer only. |

Flow control lives in the stream program: it holds frames before the
encoder while too many are unacknowledged, and moves the bitrate (AIMD) by
the ack delay and `queued` (`docs/BROWSER-DESIGN.md` §6 and §18.9). The ack
delay counts as rising, and as late, past the best of the last 30 s plus a
margin that follows its jitter (RFC 3550's estimate over consecutive
delays): 4 and 8 times the jitter, at least 25 and 60 ms, at most 150 and
300 ms.

Sound: with `audio` in the session, the stream program reads PulseAudio's
pipe all the time and encodes it to Opus only while a viewer watches
(between `resume` and `pause`); 500 ms of silence after a sound still goes
out, longer silence is dropped.

Every 10 s while a viewer watches, the stream program logs one `stats:` line
to its unit's journal: frames and bitrate sent, the ack delay
(min/avg/max ms: the trip to the window and its decoder), grab and encode
times, how long a key, click or wheel turn took to show in a frame grabbed
after it, frames that waited for the window, and dropped access units.
Numbers only.

## Later

TURN for R arrives with phase 5.
