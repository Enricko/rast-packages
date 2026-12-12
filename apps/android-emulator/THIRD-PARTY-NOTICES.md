# Third-party notices — Android Emulator

The package holds nothing of Google's. The Android Emulator, the platform
tools and the Android system image are downloaded by the person who uses the
phone, from Google, under the Android Software Development Kit License
Agreement they accept in the window. Android is a trademark of Google LLC; this
package is not made or endorsed by Google.

`lib/` holds these unmodified libraries of Ubuntu 24.04 (their licences are in
`licenses/`):

| Library | License |
| --- | --- |
| libX11, libX11-xcb, libXext, libXau, libXdmcp, libxcb (X.Org) | MIT / X11 |
| libbsd | BSD, ISC and others |
| libmd | BSD, ISC, Beerware, public domain |

The window (`ui/`) is built with RAST's frontend (MIT License, Copyright (c)
2026 Enricko Putra Hartono and RAST contributors) at the commit named in
`rast-commit.txt`, and has no packages of its own.
