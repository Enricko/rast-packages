# RAST AI 2 (preview)

Claude Code and Codex in a RAST window (package and app `assistant`), beside
RAST AI (`agent`), which stays as it is.

Each chat is its maker's own VS Code extension from Open VSX, unchanged, in the
person's own VS Code (`code-server`, 4.151.0.1 or newer). The window opens VS
Code on a workspace file of its own (`~/.local/share/rast-ai/`) that shows one
chat and nothing around it; RAST's extension there
(`../code-server/extension`, `rast.chat`) opens the chat and says how it goes.

- **Signing in** happens on the extension's page, with the person's own
  account. RAST reads, keeps and passes on no token, sends no request to a
  model, and turns no way of signing in off. One person, one account: nothing
  here shares or rotates accounts.
- **Trust** is the person's answer on VS Code's own page. Chats start in the
  folder `RAST AI`.
- **RAST's apps** are reached with `rast` in the agent's terminal (RAST's
  `docs/CLI.md`). The window writes a short skill, `rast`, for each agent, and
  leaves a skill of that name alone when somebody else wrote it.

Administrators only: other accounts' VS Code has no network.

    scripts/build-ui.sh <RAST checkout> [out dir] [--check]
