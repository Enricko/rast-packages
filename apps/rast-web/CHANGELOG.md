# Changelog — RAST Web

## 0.1.0

- A web browser written in Rust: pages are drawn on your own device by the
  Blitz engine (WebAssembly), so scrolling, hovering and typing respond at
  once. RAST's server fetches the pages.
- A start page with a search box and shortcuts to the sites you open most
  (kept per account), filled up with sites that work well without
  JavaScript; a Home button (Alt+Home).
- Address bar that opens addresses or searches (Bing, DuckDuckGo, Brave
  Search or Wikipedia); Back, Forward, Reload and Stop; Ctrl+L, Alt+←/→,
  Ctrl+R.
- Links, forms (sent with GET or POST; Enter in a text field presses the
  form's send button, so sign-in forms work from the keyboard), text
  selection and copying, page anchors, images, web fonts and SVG.
- Links open in a new window with a middle click or Ctrl+click; a right click
  on a link offers to open or copy it.
- Pages built entirely with JavaScript (YouTube, Gmail, …) get a note saying
  why they look empty.
- A scroll bar for the page: drag it, or click above or below it to move a
  page. Scrolling boxes inside a page show their own bars while they scroll.
- Files that aren't pages are offered for saving to Home → Downloads.
- Sign-ins and cookies are kept per account; Clear browsing data forgets
  them and the start page's sites.
- Opens public web addresses only: addresses on the server or on a private
  network are refused, also after a redirect.
- Downloads and clearing are recorded in RAST's activity log; the pages you
  visit are not.
