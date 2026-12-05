# Changelog — RAST Web

## 0.1.0

- A web browser written in Rust: pages are drawn on your own device by the
  Blitz engine (WebAssembly), so scrolling, hovering and typing respond at
  once. RAST's server fetches the pages.
- Pages run their JavaScript, each in a worker of its own on your device
  (opaque origin): the DOM and its events, `location` and `history`,
  `localStorage` and `sessionStorage` (kept per account), `document.cookie`,
  `fetch` and `XMLHttpRequest` with CORS, timers and animation frames,
  observers, custom elements, Web Animations, classic and module scripts
  with import maps. React, Vue and Vite-built sites and GitHub work, also in
  browsers that load no `blob:` script in a page's worker (Chrome 157 on a
  Mac): there RAST Web runs a page's modules with its own module loader.
- A start page with a search box and shortcuts to the sites you open most
  (kept per account), filled up with well-known sites; a Home button
  (Alt+Home).
- Address bar that opens addresses or searches (Bing, DuckDuckGo, Brave
  Search or Wikipedia); Back, Forward, Reload and Stop; Ctrl+L, Alt+←/→,
  Ctrl+R.
- Links, forms (sent with GET or POST; Enter in a text field presses the
  form's send button, so sign-in forms work from the keyboard), text
  selection and copying, page anchors, images, web fonts and SVG.
- Links open in a new window with a middle click or Ctrl+click; a right click
  on a link offers to open or copy it.
- A scroll bar for the page: drag it, or click above or below it to move a
  page. Scrolling boxes inside a page show their own bars while they scroll.
- Files that aren't pages are offered for saving to Home → Downloads.
- Sign-ins, cookies and site storage are kept per account; Clear browsing
  data forgets them and the start page's sites.
- Opens public web addresses only: addresses on the server or on a private
  network are refused, also after a redirect.
- Downloads and clearing are recorded in RAST's activity log; the pages you
  visit are not.
- A RAST tab opened before an update offers a reload to use the new RAST
  Web.
- Pages with long header lists (Bing's search results) open behind a proxy
  in front of RAST, such as nginx: the server program describes each answer
  in its body, not in headers.
