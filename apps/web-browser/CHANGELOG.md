# RAST Browser changelog

## 0.1.0

- Websites in a RAST window: tabs, an address bar that searches (Bing,
  Google, DuckDuckGo or Brave Search), back and forward, favorites, full
  screen, and files saved on the device. The device draws the pages and plays
  their sound; the server passes connections on and runs no browser engine.
- This server's localhost for administrators: `localhost:3001` in the address
  bar, or **Local** for the programs that answer now, by name.
- Websites, localhost and RAST have an address each. A website that leads to
  localhost asks first, and RAST's own ports, SSH, databases and the local
  network stay closed.
- The window opens on all of an account's devices with the same tabs; the
  one in use loads them.
