# Third-party notices — VS Code (code-server)

The package's `code-server/` folder is code-server's own Linux release
from https://github.com/coder/code-server/releases. One folder is added to it,
RAST's own extension (`lib/vscode/extensions/rast-ai`, AGPL-3.0-only):

| Software | License |
| --- | --- |
| code-server, Copyright (c) 2019 Coder Technologies Inc. | MIT |
| Visual Studio Code – Open Source ("Code – OSS"), Copyright (c) 2015 – present Microsoft Corporation | MIT |
| Node.js, bundled by code-server | MIT and others (its own `LICENSE`) |

Each one's license and its own third-party notices are in that folder as
code-server ships them. This package is not made or endorsed by Microsoft or
Coder; "Visual Studio Code" and "VS Code" are trademarks of Microsoft.

The window (`ui/`) is built with RAST's frontend (MIT License, Copyright (c)
2026 Enricko Putra Hartono and RAST contributors) at the commit named in
`rast-commit.txt`, and has no packages of its own.
