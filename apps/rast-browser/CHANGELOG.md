# Changelog — RAST Browser

## 0.1.0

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
