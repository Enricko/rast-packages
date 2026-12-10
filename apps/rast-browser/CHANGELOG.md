# Changelog — RAST Browser

## 0.1.0

- Security review of the whole package (gate B, task 25): approved. Two
  hardening fixes came with it:
  - `install-preview.sh` unpacks and writes the package folder as RAST's
    user instead of root, so a link placed in that folder never leads
    root's writes elsewhere.
  - A release by hand (`workflow_dispatch`) runs on `main` only; other
    releases come from a `rast-browser-v*` tag.
- Docs (task 26): the README says what the browser does, how to set it up,
  what the window's refusals mean, and what stays private.
- Fallbacks and the screen (task 24):
  - A WebSocket that drops is opened again at once (then after 0.25 s,
    doubling up to 8 s), and the server sends the window that attaches a
    key frame first, so the page shows again within about 2 s. A socket that
    stays quiet is pinged after 1 s and dropped after 3 s, for cuts the
    device does not notice.
  - R is watched over its `input` channel: a ping every 0.5 s, and W takes
    over with a key frame when the stream program's pongs stop for 2 s.
  - W's bitrate thresholds follow the ack delay's jitter (RFC 3550's
    estimate: 4 and 8 times it, 25 to 150 ms and 60 to 300 ms). A noisy path
    (Wi-Fi, the Tunnel) no longer steps the bitrate down by itself; a queue
    that builds still does.
  - The picture stays letterboxed when the window's size differs from the
    browser's screen (Xvfb cannot change size in place). From 16 px of
    difference the toolbar offers "Fit to window": after a word on what it
    means, the browser restarts at the window's size, its other windows
    follow, and Chrome brings the tabs back.
  - "Start the browser" after an end works on the same socket again (the
    window's start was ignored while it still held the ended session).
- Downloads and uploads (task 23):
  - Downloads move into the account's Home → Downloads as they finish,
    up to 4 GiB each, with a line per download under the page (progress,
    Stop, Show in File Station) and an activity-log entry.
  - A page's file chooser asks where the files come from: this device or
    the account's RAST files (File Station's picker). Up to 100 files and
    2 GiB per chooser, in frames of other sites too. RAST's policy turns
    Chrome's own file dialogs off alongside.
  - Chrome handles downloads its own way (`default`), so RAST's
    `DownloadRestrictions` and Safe Browsing apply to them; the package
    takes a finished file only right in the session's folder.
  - Checked against Chrome 158 (headless, `files_with_chrome`): a chooser
    with `accept` and `multiple`, the device's file reaching the input, a
    download moving out in pieces.
- Clipboard (task 22), plain text both ways, at most 1 MiB, from and to the
  shown viewer only:
  - Paste: Cmd+V on a Mac, Ctrl+V or Shift+Insert elsewhere. The window
    takes the device's text from the browser's own `paste` event, so no
    permission is asked for. The stream program owns X's `CLIPBOARD` with
    the text and types Ctrl+V.
  - Copy: the page's copied text reaches the device's clipboard, at once
    within 5 s of the person's click or key in the window, otherwise on the
    next one (a text that waits over 60 s is dropped). RAST's session policy
    refuses pages' clipboard reads and gesture-less writes.
  - Checked against Xvfb with xclip, and against Chrome 158 on Xvfb
    (`scripts/clipboard-e2e.py`).
- WebRTC (R, task 20) for windows with a direct path to the server (LAN,
  Tailscale). The stream program offers H.264 with NACK/PLI/FIR, Opus sound
  and an `input` data channel over UDP host candidates.
  - The window switches when R's round trip is at most 80 % of the
    WebSocket's. It falls back to the WebSocket on any failure, or when no
    picture comes within 3 s.
  - R's bitrate follows the window's receiver reports.
  - The stream program checks the window's DTLS certificate against the
    answer's SHA-256 fingerprint. GStreamer does not, so without this check
    someone on the LAN path could take the input channel.
  - The window's ICE candidates are never added; the path forms from its
    own checks.
  - Only LAN and Tailscale addresses are offered.
  - Key frame requests come at most every 0.5 s.
  - GStreamer and libnice debug variables are cleared at start.
  - Checked against Chrome 158 with the narrowed plugin set:
    - the picture decodes, and sound and input arrive;
    - an answer with a wrong fingerprint ends with no input taken.
- preview.10 fixes:
  - The first input over R no longer stalls the stream program.
    - The certificate check ran inside webrtcbin's own callback, which
      waits on its own lock. It now runs on the stats thread and the
      reader. Callbacks only read the verdict.
    - The window sends input over R only once R's picture shows.
    - The hand-run check now sends input before the verdict exists, and
      asks for the verdict from another thread.
  - libnice's UPnP is turned off before any candidate goes out, so the
    router is never asked to open ports.
  - A closed window ends its socket, sound and WebRTC. RAST calls
    `onDispose`, not the instance `mount` gives back.
- Sound (W): the window asks for sound when its browser has WebCodecs'
  `AudioDecoder`; the session's PulseAudio pipe is encoded to Opus (48 kHz
  stereo, 96 kbit/s, 20 ms) while the window watches and played through Web
  Audio about 60 ms behind. Sound starts with the first click or key in the
  window. Long silence sends nothing.
- A `stats:` line every 10 s in the stream unit's journal while a window
  watches: where a picture's time goes and how long input took to show.

- First version: RAST Browser's server program starts a browser session for
  the account that opens the window (RAST's host API 13), keeps it per
  account, watches RAST's list of sessions for its end, and controls the
  tabs: open, navigate, Back, Forward, Reload, Stop, close.
- The window shows the session's state (starting, running, ended with the
  reason), the tabs and an address bar.
- The stream program is a placeholder that keeps the session's stream unit
  alive; video, input, sound and the clipboard follow.
