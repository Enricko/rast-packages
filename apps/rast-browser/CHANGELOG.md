# Changelog — RAST Browser

## 0.1.0

- First version: RAST Browser's server program starts a browser session for
  the account that opens the window (RAST's host API 13), keeps it per
  account, watches RAST's list of sessions for its end, and controls the
  tabs: open, navigate, Back, Forward, Reload, Stop, close.
- The window shows the session's state (starting, running, ended with the
  reason), the tabs and an address bar.
- The stream program is a placeholder that keeps the session's stream unit
  alive; video, input, sound and the clipboard follow.
