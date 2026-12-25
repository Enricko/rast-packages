# How the parts of RAST Browser speak to each other

Four parts: RAST's **window** (`ui/`, in RAST's own page), the browser's
**page** (`site/`, in a frame of the window at one of the browser's two
addresses), the website's **scripts** with ours before them (`site/src/inject.ts`,
in frames of the page), and the **server** (`src/`, behind RAST).

What each one trusts: the server trusts RAST alone; the window trusts RAST and
the server; the page is untrusted by the window (websites run at its address);
websites are untrusted by the page.

## The window and the page

The page posts `{type: "rast-browser.hello"}` to its parent. The window checks
the sender and its origin and answers with `{type: "rast-browser.start", place}`
and a `MessagePort`; everything after that goes over the port. The messages are
in `site/src/messages.ts`, which both are built from. The window takes a page's
words as claims: addresses must be `http(s)`, pictures `data:image/`, texts are
cut, and pages open at most 60 tabs in a window.

`place` is `web` or `local`. A tab belongs to one place; when it goes to an
address of the other, the page says `elsewhere` and the window goes on there.
From a website to localhost it asks the person first, naming who leads there:
the tab's page, or the address (`from`) that answered with a redirect.

`{do: "relay", place}` hands the page a port that carries the relay's frames as
`ArrayBuffer`s. The page for websites gets the `web` relay alone; the page for
localhost gets both. `relay-gone` says that the way out is interrupted; the
window opens it again and hands over a new port.

## The relay

`GET /api/webbrowser/web` and `/api/webbrowser/local` (administrators) are
WebSockets, opened by the window through RAST (RAST's rules for app
WebSockets: the first message is `{"type":"rast.start","csrf":…}`). Every message is binary
and one frame:

| Bytes | |
| --- | --- |
| 0 | kind |
| 1–4 | connection, little endian, chosen by the page |
| 5… | content |

| Kind | Page → server | Server → page |
| --- | --- | --- |
| 1 open | port (2 bytes, little endian), host name | the connection is open |
| 2 data | bytes | bytes |
| 3 room | bytes more the page takes (4 bytes) | bytes more the server takes |
| 4 close | the page is done with it | one byte: why it ended |

- At most 256 connections, 1 MiB on the way to a website and 4 MiB on the way
  to the page for each; whoever sends more than there is room for loses the
  WebSocket. A message is 256 KiB at most.
- A connection starts with a TLS greeting or an HTTP request line; anything
  else ends it, and nothing the other side says before that is passed on.
- One window has one WebSocket for each relay, also when both of its pages
  use it: the window sets the highest bit of the connection's number for the
  second page and takes it off on the way back.

Why a connection ended: 0 it was finished, 1 it broke off, 2 the name was not
found, 3 nothing answers there, 4 no answer in time, 5 the rules keep it
closed, 6 too many connections, 7 the first bytes were not a browser's.

### Where connections may go

`web`: a name is looked up on the server, and the connection goes to an address
that was checked: public, and neither this server's own nor on one of its
networks. RAST's own name (`public_url`) is closed, so nobody signs in to RAST
beside the websites. Ports that browsers keep closed (the Fetch standard's list)
are closed. What the server cannot know is the public address of a router in
front of it: one that shows its settings there to its own network shows them
here, too, and wants a good password.

`local`: the names `localhost`, `*.localhost`, `127.0.0.1` and `[::1]`, tried on
both 127.0.0.1 and ::1. Closed are RAST's own ports (`ownPorts` of RAST's host
API, and every port whose answer carries `x-rast: 1`), the Fetch standard's
list, and the ports of databases, queues, remote screens, debuggers and
container programs (`src/rules.rs`).

## The page, its service worker and a website

A website's document and everything in it have addresses below
`/~/sj/<window>/<tab>/` at the browser's own address. The service worker hands
each request to the page of that window over a port (`site/src/pour.ts`: the
head first, then the bytes as they are asked for) and keeps nothing itself.
The page checks it (`controller.ts`): cookies by their site, CORS and
preflights, framing (`X-Frame-Options`, `frame-ancestors`), and which page may
read what. Then it leaves over the relay, with HTTP and TLS spoken by libcurl
in the page. WebSockets go the same way (`sockets.ts`).

In the page for localhost, a website in a frame gets no way to localhost: only
localhost's own pages ask there.

A script in an address (`javascript:…`) begins with the site that wrote it and
runs in pages of that site alone, whichever window a link, a form or a frame
names. The page layer is changed for this when the pages are built
(`scripts/build-site.mjs`).

A content security policy on every website's page (`WALL` in `controller.ts`)
is the net below that: what a script does past the page layer reaches this
address alone, where there is nothing but these files.

## The server's other routes

| Route | |
| --- | --- |
| `GET`, `PUT /api/webbrowser/settings` | The account's `{search, favorites: [{title, url}]}`: 24 favorites at most. A change is told as the event `webbrowser.settings` to the account's other windows |
| `GET /api/webbrowser/ports` | Administrators: `{ports: [{port, title}]}`, the ports of localhost that answer with a web page |

The two addresses themselves are RAST's (`/api/appsites/web-browser`, see RAST's
`docs/APP-PACKAGES.md`).

Addresses, names and titles that a person opens reach no log, neither here nor
in RAST.
