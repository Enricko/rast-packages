# Changelog — RAST AI

RAST AI (called AI Agent until 1.16.0) is RAST's agent harness, an App Center app package (`ai-agent`,
app id `agent`). Versions follow `VERSION` in `src/app.rs`; each release is
the tag `ai-agent-v<version>` in this repository. What each version brings
to people is also in `ui/whats-new.ts`, shown once per version.

## [Unreleased]

## [1.26.0] - 2027-01-01

Needs RAST 0.13.2 or later.

### Added
- **A picture pasted on one device is in the message box on all of them** (`ui/attachments.ts`, RAST's `ctx.look`): paste a screenshot on the phone and send it from the computer, or the other way round. Taken out or sent on one, it is gone on the others, and a reload keeps it. Closing the page on one device leaves the files for the others; RAST AI removes its copies of unsent ones after a day, as before. Needs RAST 0.16.0; with an older RAST each page keeps its own.
- **A Paste button on touch screens** (`ui/index.ts`): a phone's own Paste offers text only, this one brings pictures too.

## [1.25.0] - 2026-12-31

Needs RAST 0.13.2 or later.

### Added
- **Continue after a failed reply** (`POST /api/ai/conversations/{id}/continue`): a reply that failed or was stopped goes on where it was. The files it read, the commands it ran and what it wrote before that stay, so the work goes on without a new message. **Choose another model** beside it opens the model list, and the reply goes on with the model you pick.

### Changed
- **A failed reply says what happened in plain words**, with the provider's own message under it. An answer that a gateway wraps in JSON, or a proxy's error page, is shown as its message.
- **A limit behind a gateway is noticed at once** (`provider/limits.rs`): 9router answers 503 when the plan behind it has reached its limit. RAST AI used to try again for five minutes; now the next account takes over, or the reply says until when the limit lasts. Reset times written as "10m 30s" or "2 hours" are read in full.
- **Long replies stay smooth while they are written** (`ui/index.ts`, `growMarkdown` in `ui/markdown.ts`): each piece of text draws the paragraph it belongs to and leaves the rest of the reply in place. Before, every piece turned all steps of the reply into JSON and drew its whole text again. After 60 steps a piece takes 4 ms instead of 15; on a computer four times slower that is 60 pictures a second instead of 17. Text selected in an earlier paragraph stays selected.
- **A subagent's live panel** (`ui/activity.ts`) works the same way, and a step's output or reasoning that you opened there stays open while the subagent goes on.
- **The window is the same on all your screens** (`ui/index.ts`, `ui/activity.ts`, `ui/harness-views.ts`): Chats or Artifacts, the filters, the workspace and Agents panels and the side panel say what they show (`aria-selected`, `aria-pressed`, `aria-haspopup`), so RAST shows the same on the account's other devices (RAST 0.16.0 or later).

### Fixed
- **A web page can no longer stop RAST AI** (`src/tools.rs`, `src/view.rs`, `src/naming.rs`): an `&` shortly before an accented letter, a curly quote or an emoji in a page that RAST AI read ended its whole program, and with it every running reply on the server. RAST AI started again and went on, only to stop at the same page.
- **A closed window ends its side panel's tabs** (`ui/index.ts`): the tabs that were open, such as Agents or a subagent, went on counting seconds in the background until the page was loaded again.

## [1.24.0] - 2026-12-25

Needs RAST 0.13.2 or later. 1.23.0 was a preview; what it brought is part of
this version.

### Added
- **Search in a workspace's documents** (`src/documents/`, tool `search_documents`, migration 0014): a chat in a workspace of the person's files, or in a group's space, searches inside PDF, Word, Excel, PowerPoint, OpenDocument, HTML, CSV and text files there, and links each passage to its file and place (page, slide, sheet, heading or line). It asks first like reading a file, and runs without asking where reading files does; Plan mode and Explorer have it.
- What was read is kept per account and folder in `agent.db` (SQLite's full-text search, no embedding model needed). A new or changed file is read at the next search. Every search lists the folder as the person asking first, so a file that was deleted, or is no longer shared with them, never comes up.
- PDFs and Office files are read in a process of their own (`rast-ai-agent --read-document`), with limited memory and time.
- A workspace's dialog shows how many of its documents are ready to search, and which were left out and why (`GET /api/ai/workspaces/{id}/documents`).
- Links to a PDF with a page (`/reports/q3.pdf#page=2`) open the viewer at that page.
- **Plan mode** (`migrations/0013_plan_and_compact.sql`, `tools::PLAN_SAFE`): the server allows the model reading tools only and asks it for a plan. `Shift+Tab` goes from Ask to Plan, Edits freely and Acts freely, and leaves Runs freely to a choice of its own.
- **`/compact`** (`POST /api/ai/conversations/{id}/compact`, `src/compact.rs`): earlier turns become a summary that takes their place in what the model gets; also in the context ring's menu.
- **Questions one at a time** (`ui/ask.ts`, `ui/dock.ts`): what RAST AI asks before it goes on opens above the message box, a step per question, with keys 1 to 9, a recommended answer and room for your own.
- **`@` in the message box** (`ui/mentions.ts`, `ui/composer-state.ts`) names files, folders and agents. A message sent while RAST AI works waits its turn, long pasted text folds into a chip, `↑` and `↓` bring back what you wrote before, and each chat keeps its draft.
- **Agents page as a workbench** (`ui/agents-page.ts`, `ui/agent-defs.ts`): the agents on the left (search, All / Built-in / Custom / Off), the one picked on the right, with templates (Code Reviewer, Architect, Debugger, Implementer, Researcher), tool presets (All, Read-only, Code & Files, Research & Web, Custom), Try in chat, Clone, an On switch and a bar for unsaved changes (Ctrl+S saves). What is written stays while the list updates live behind it. Accounts that are not administrators get the same page for the agents RAST AI made for them, and read the others.
- **Agents as Markdown**: the same definition as a file with YAML frontmatter, edited both ways. Claude Code's agent files (`.claude/agents/*.md`) can be pasted as they are: their tool names, `haiku`/`sonnet`/`opus`, lists and block text are understood, and anything RAST AI has no match for is named.
- **Skills**: search, All / Automatic / `/command` / Off, an On switch on every row, and badges for the skill's command and whether RAST AI picks it by itself.

### Changed
- **The chat window is rebuilt** (`ui/index.ts`, `ui/agent.css`): one compact header with Chat, Trajectory and Statistics, a new chat that starts in the middle of the window, a model picker and a thinking effort switch beside the message box, and a calmer list of steps, approvals and chats.
- **Settings pages look alike** (`ui/settings.ts`): live numbers on Overview and in the menu, `Esc` closes, and **Tools → Chats** sets the effort and permissions new chats start with (`/api/ai/chat-defaults`).

### Fixed
- Statistics, Trajectory, the Activity and subagent panels, opened tool output, the chat and the sidebar stay where they are scrolled while replies, ticks and events arrive; scrolling up stops following at once.
- Settings pages keep their scroll, open sections and the field being typed in when something changes behind them; Prices keeps its search and its built-in list open.
- A subagent step shows the subagent's name, what it was sent and its answer in place of an id and raw JSON.
- Limits and Usage open when the server sends no groups or accounts.

### Limits
- Pictures of pages (scans), password-protected files and the old `.doc`, `.xls` and `.ppt` formats are not searched. At most 2,000 documents in a workspace, 500 entries in one folder, 32 MB a document, 2 MB a text file, and 100 million characters of text for one account.

## [1.22.1] - 2026-12-15

Needs RAST 0.13.2 or later.

### Changed

- RAST AI opens text files in RAST's built-in **Notepad** at a file and line,
  in place of Code Editor, which left App Center (`open_app`, `use_app`).

## [1.22.0] - 2026-12-12

Needs RAST 0.13.2 or later.

### Changed
- Add files and a workspace's folder use File Station's dialog: files come
  from your RAST files or the computer you are using, and the server's
  folders can be browsed too.

## [1.21.0] - 2026-12-06

### Changed
- RAST AI runs under its own user on servers that support it: the app
  socket is mode 0660 (RAST reaches it through the group) and the token is
  read from the unit's credential `rast-app-token` first, then
  `RAST_APP_TOKEN`.

## [1.20.0] - 2026-12-03

### Added
- **RAST AI works in your own WordCraft window** (`src/desk.rs`, RAST host
  API 10): while your RAST is open, `open_app` and `use_app` of an app with
  commands of its own (WordCraft, PdfCraft) work in that app's window on
  your desktop, the one you see and edit in, in place of a live window of
  a window on the server. Each step waits until you pause, and says when
  you worked in the window or put another document in front. Save As with
  a path (`/Docs/Report.docx`) saves there, in your window and on the
  server; without a folder, beside the open file (Home for a new one).
- **The document goes on exactly as it was** when your window goes away:
  after each step, and before one when you edited, RAST AI keeps a
  checkpoint of the WordCraft document (WordCraft's own full .docx Save,
  kept out of your files, and where the cursor is). When your page loads
  again or the window closes during a step, the document opens from the
  checkpoint in a page of yours still open, or in WordCraft on the server
  when your browser closed, the cursor where it was, and the step runs
  again there: the chat goes on without a failed step and every paragraph,
  margin and style stays. When you open RAST again, the document comes
  back into your window, unsaved, the cursor where it was, within seconds;
  WordCraft's offer of missing fonts closes by itself. WordCraft keeps
  showing your document as unsaved after a checkpoint, its undo steps as
  they were (with RAST host API 11). A chat card's
  **Show** brings the app's window forward. With an older RAST (host API 9
  or before) the app works on the server with its live window as before.
- **A calm chat list with many chats**: the sidebar holds the chats of the
  last 7 days and the pinned ones; **Show older chats** at its end brings
  older ones 50 at a time, and the search finds every chat, its words
  included (`GET /api/ai/conversations?recentDays=7` answers `older` and
  `since`; `?before=<ms>` pages older chats, `more`). The list reads only
  its own chats' subagents.
- **Several chats in one WordCraft**: chats take turns in your WordCraft
  window, one step at a time, and each writes in its own document. When
  another document is in front (another chat's, or yours), the chat's own
  comes to the front before its step, so no chat's paragraphs land in
  another's document; when you close a chat's document, it opens again
  from its checkpoint and the chat goes on.

## [1.19.0] - 2026-12-03

### Added
- **Edit alongside RAST AI** (`POST /api/ai/live/{id}/{app}/input`,
  `app_window::person_input`): the live window is the app on the server
  itself. Click into it and type, scroll, paste and save (Ctrl+S, or
  Command+S on a Mac) while RAST AI works or waits for your answer. RAST
  AI's next step waits until you pause, and its result tells it you worked
  in the window, so it looks again before it changes your work. The live
  window gets pictures faster while you use it (15 a second). Your saves
  say "You saved Report.docx".

### Fixed
- A new document shows in the live window as it is written: after
  `file.new`, RAST AI leaves WordCraft's start screen (the document started
  behind it, and the live window kept showing "Good morning").

### Changed
- The live window's line says what a command does in words ("RAST AI is
  writing in Report.docx", "formats", "saves") rather than its id.

## [1.18.0] - 2026-12-03

### Added
- **Watch RAST AI work, live** (`src/live.rs`, `GET /api/ai/live/{id}/{app}`):
  when a chat's app window starts on the server, RAST (host API 9) puts a
  live window of the app on the person's desktop ("WordCraft · RAST AI").
  It shows the window as it changes (Chrome's screencast while someone
  watches, at most 8 pictures a second), RAST AI's pointer gliding to each
  click, drag and scroll, a line saying what it does ("RAST AI is typing in
  Report.docx"), and Open chat, Stop and Open Report.docx. The window is in
  the person's desktop session, so after they close the browser and open
  it again it is there, still moving. A RAST before host API 9 shows no
  live window; everything else works as before.

## [1.17.4] - 2026-12-02

### Security
- A group's chat keeps what runs without asking for each member, and it applies to the replies to that member's messages only (agent.db migration 0012 clears the old shared lists). Before, any member set one list for every member's replies, which run with that member's tools.
- Only an agent an administrator made in Settings takes a built-in agent's name (Explorer, Worker). Agents saved under those names before are passed over, `spawn_agent` starts enabled agents only, and an agent another account made leads a subagent or a group's chat with every tool asking first, including memory, skills and agents.

## [1.17.3] - 2026-12-02

### Changed
- **App windows name their app** (`src/host.rs` `open_window_session`,
  `src/app_window.rs`): opening File Station, Mail and RAST's other app
  windows on the server sends `{"app": "<id>"}` to RAST's host API. RAST
  with host API 8 binds the window's session to that app, for 12 hours,
  once the account allowed RAST AI to open its windows (Control Panel →
  Profile → Apps that open windows as you); RAST's answer says where to
  allow it. RAST with an older host API ignores the field.

## [1.17.2] - 2026-12-01

### Changed
- **Round robin goes by request** (`src/run.rs` `take_turn`), as 9router's
  does: each step of a reply takes the account whose turn it is (Sticky now
  counts requests), so a long agent reply's steps spread over the accounts
  instead of running one account down.

### Fixed
- **The next account takes over when one reaches its limit.** A usage
  limit now goes on the account's window for that model, used up until the
  reset the provider gave (`accounts::reached`), so the account still
  answers its other models (Antigravity's Claude pool while its Gemini pool
  is spent); other limits rest the whole account as before. Each check of
  an account's limits ends the rest a refusal gave (`accounts::checked`):
  Google's "resets in" can outlast the real reset, which left accounts with
  quota resting for days and replies ending with "All accounts reached
  their limits". Before a reply gives up, RAST AI asks the other accounts'
  providers what is left (`recheck_accounts`). Choosing an account counts
  only the windows of the reply's model, and the message counts the
  accounts that are not set aside.

## [1.17.1] - 2026-12-01

### Added
- **Top models for subagents, and Auto** (`src/recommend.rs`). Administrators
  keep top models across providers in Settings → Agents, each with what it is
  good at (`PUT /api/ai/top-recommendations`, kept in the setting
  `ai.top-recommendations`). Every chat with `spawn_agent` lists those the
  account may use and has quota for, and RAST AI gives each subagent the one
  that fits its work; `auto` (for `spawn_agent`, an agent or the spawn form)
  takes one with quota left at random, else a model of the chat's provider
  with quota left. A model name stays on the agent's or chat's provider when
  that offers it and otherwise runs where it is offered.
- **Subagents from a new chat.** The Agents menu's Run and Spawn work before
  the first message: the chat starts with the subagent, is named after its
  task, and goes on by itself with the results when the subagent ends.

### Fixed
- **Antigravity offers the models the Antigravity app does.** Its list is the
  app's own model menu (`agentModelSorts` in Google's catalog: Gemini 4 Neon,
  Carbon and Hydrogen, Claude Opus and Sonnet 5.5, each at its thinking
  levels), no longer every catalog entry (the IDE's commit-message, web
  search and tab models). Each account's list follows the menu whenever RAST
  AI reads its limits, so a model Google retires leaves it: lists kept from
  the sign-in still named `gemini-3.8-flash-*`, `gemini-4-argon-*` and
  `gpt-oss-120b-medium`, and Explorer's fast model (`gemini-3.8-flash-low`)
  answered 404 "Requested entity was not found". The quota rows name only the
  menu's models; the built-in fallback list is the 2026-12-01 menu.

## [1.17.0] - 2026-12-01

### Changed
- **AI Agent is now called RAST AI** in its window, App Center, messages and
  docs. The package id `ai-agent`, app id `agent`, `/api/ai/*`, the binary
  `rast-ai-agent`, the tags `ai-agent-v*` and `agent.db` stay, so installs,
  data and updates carry on; uploads keep going to `/AI Agent/Uploads`, where
  earlier chats find their files. Its default instructions say who it is.

### Added
- **Agents and skills, Claude Code's way** (`src/library.rs`,
  `migrations/0011_agents_skills_news.sql`). Every chat's instructions list
  the skills (name, who made it, what it is for) and the agents it can start
  (name, when to use it), with rules on when to use them unasked: long jobs
  to a background subagent, independent parts in parallel, looking around to
  Explorer, a fitting skill read before starting. The `skill` tool reads a
  skill's instructions (every agent keeps it); skills an agent carries stay
  in its instructions in full. Skills have switches: on, picked by RAST AI,
  started with /command.
- **Models by the kind of work, like Claude Code's haiku/opus/inherit**
  (`src/recommend.rs`). An agent's model, and `spawn_agent`'s `model`, may be
  `fast`, `strong` or `inherit`: RAST AI picks among the chat's provider's
  models by their names (haiku/flash/mini… for fast, opus/pro/reasoner… for
  strong, newer first; image, embedding and speech models never) and passes
  over models whose limits are used up on every account; nothing fits, the
  chat's model runs. Explorer runs on `fast` unless an administrator picks
  another (built-in agents now keep their model); Worker on the chat's.
  `options.providers[].recommended` and the admin overview give each
  provider's `{fast, strong}`; the model menu lists them first and tags
  them; Settings → Agents edits a model as Same as the chat / Fast / Strong
  / One model.
- **Built-in agents Explorer and Worker** (rows `builtin-explorer`,
  `builtin-worker`; their text comes from the code, an administrator turns
  them on or off). Explorer only reads (files, server, web, GitHub); Worker
  has every tool of the account. An agent named like one takes its place.
- **RAST AI makes agents and skills itself**: `manage_skill` (create,
  update, delete) and `manage_agent` (create, update, delete, save_subagent
  to keep a temporary subagent). Saved at once for every account (who made
  each is kept: `made_by` `ai`, `created_by`); the maker or an administrator
  changes or deletes it. The chat's card opens it in Settings or deletes it.
  `spawn_agent` takes `agent` (a name) beside the older `mode`/`agent_id`.
- **Background news that survives a restart, and chats that go on by
  themselves** (`src/notices.rs`, table `ai_notices`). A subagent or
  background process that ends leaves news for its chat; the reply writing
  reads it at its next step, and an idle chat whose last reply was done goes
  on with it (a `<background-update>` message, one quiet line in the
  window), as the account whose work it was, at most 20 times an hour per
  chat. A subagent waiting for the person's answer says so the same way.
  Chats with news waiting go on after a start.
- `GET /api/ai/library`: every account's agents and skills with who made
  each and which the account may change; Settings → Agents and Skills for
  everyone.
- **Quota from the provider, as 9router shows it.** Antigravity asks
  `retrieveUserQuotaSummary` (its 5-hour and weekly pools: Claude & GPT,
  Gemini, Gemini Argon) and adds the image models' own limits from
  `fetchAvailableModels`; a pool whose models are all spent shows as used up.
  Claude plans ask `GET /api/oauth/usage` (5 hours, week, each model's week,
  scoped weeks) when Quota opens or refreshes, every 5 minutes at most. A
  reply's headers update the windows they name and keep the others until
  they reset (`accounts::merge_quota`). Each row shows a dot by what is left
  (green above 70 %, yellow from 30 %, red below), the bar of what is left,
  used of total or the share used, and the reset as a countdown and a time;
  rows hide per provider kind (kept in the browser). Windows the provider
  reported in the last 15 minutes say "Live"; what RAST counts is under
  "Counted by RAST".
- **Chat defaults per account**: the effort and the tools that run without
  asking, picked in any chat, start every new chat (`PUT
  /api/ai/chat-defaults`, `chatDefaults` in `GET /api/ai/options`).

### Changed (UI)
- Settings has its menu in the sidebar (Models, Assistant, People, Account)
  and one centred column; the overview's tiles follow the same groups.
- Providers lists every provider RAST knows by how it is reached
  (subscription plans, model makers, gateways, fast open models, your
  network, custom compatible) as small cards with how many accounts are
  connected and an on/off switch, with search and Connected/Not connected
  filters; a connected card opens the provider's page (connections with
  each one's tightest limit, models, details).
- Tools shows the tools as small cards (the whole story on hover) and its
  switches grouped under Access and Chats.
- The bar under the message box shows each limit as a short name, a small
  bar and the share left; its popover uses the Quota rows.
- A new chat's head names its model as soon as the list loads.

### Changed (API)
- `PUT`/`DELETE /api/ai/skills/{id}` and `/api/ai/agents/{id}` take the
  account that RAST AI made it for as well as administrators; a built-in
  agent takes only on/off and stays. Saving a temporary subagent as an agent
  works for every account. Skills take `enabled`, `modelInvocable` and
  `userInvocable`. The chat's agent list leaves the built-in agents out.

## [1.16.0] - 2026-11-29

### Added
- **GitHub for each account** (`src/github.rs`,
  `migrations/0009_github.sql`). Every RAST account connects its own GitHub
  in Settings → GitHub by typing a short code on github.com (GitHub's
  device flow; one GitHub OAuth App per server, its Client ID entered by an
  administrator on the same page). The token is sealed with the app's key.
  Connected accounts' chats get four tools, each asking first: `github`
  (read the REST API or GraphQL), `github_change` (change things there),
  `github_clone` (copy a repository into a folder of their files) and
  `github_commit` (commit files of that folder to a branch through the Git
  Data API), and the prompt says who they are on GitHub. Administrators'
  root commands also carry `GH_TOKEN` and a git credential helper, so `git`
  and `gh` work as them (RAST host API 6; an older terminal helper runs
  them without it and the agent is told). GitHub Enterprise Server works
  with the settings `github.webUrl` and `github.apiUrl`.
- **Group spaces** (`src/spaces.rs`, `migrations/0010_group_spaces.sql`).
  A RAST group whose shared workspace is on (RAST host API 7) has a space
  in AI Agent: pick it under Groups in the sidebar's menu. Its chats are
  every member's, live for all of them, and work in the group's folder
  (`/shared/<group>`); each message shows who sent it. A reply runs as the
  member who asked (their access, limits and GitHub) and only they answer
  its requests, while the others see whom it waits for. The group keeps
  its own memory (Settings → Memory → the group's tab), and the agent's
  chat search looks in the group's chats. `GET /api/ai/spaces`;
  `groupId` on the chat list, new chats and memory calls.

## [1.15.0] - 2026-11-29

### Added
- **Memory between chats** (`src/memory.rs`, `migrations/0008_memory.sql`).
  The agent keeps short notes about each account, of two kinds: "about"
  (who they are, how they like to work) and "note" (projects, setup,
  decisions, corrections). Every chat's system prompt lists them with
  their `#id`, and the `memory` tool adds, replaces and removes them
  without asking first (6000 characters in all, 600 each; when memory is
  full the agent replaces or removes one first). `search_chats` and
  `read_chat` look things up in the account's earlier chats. `/remember`
  saves what matters from a chat. **Settings → Memory** (for
  administrators a tile; for everyone else the Memory button in the
  sidebar) lists the memories by kind with the chat each was saved in,
  adds, changes and forgets them, and has two switches per account:
  Remember between chats, and Look up earlier chats (both on). Subagents
  read the memory and leave saving to their chat. A removed account's
  memory goes with it.

### Changed
- **Tool calls take one line each.** A finished call is a single line:
  icon, what it did, its argument, a check, and any action (View, Open,
  Processes). A click opens what ran and what came back; a command opens
  as a terminal shows it (`$ command`, then its output), with the command
  written out once. A failed call opens at once with why. Three or more
  calls in a row with nothing said between them fold into one line
  ("Ran 3 commands, read a file and opened a page"; "1 failed" in red; while
  it works, the step it is on), which opens to the calls. Calls that wait
  for an answer keep their card with Allow / Deny.

### Fixed
- **Allow everything covers background processes and subagents.** With
  commands allowed in a chat, `start_background` and `job_kill` run
  without asking too (they are commands), also in chats set that way
  before. A subagent runs as freely as the chats above it do now, not as
  they did when it was spawned.

## [1.14.0] - 2026-11-29

### Added
- **Main vs. Temporary Subagents & Promotion (`migrations/0007_subagent_profiles.sql`):** Track subagents as either `temporary` (ad-hoc specialist with optional custom `system_prompt`) or `main` (backed by a configured `ai_agents` profile). Enabled Main Agents are automatically listed in the system prompt when `spawn_agent` is available, and administrators can save any temporary subagent as a permanent Main Agent via `POST /api/ai/conversations/{id}/subagents/{sub_id}/promote` (audited as `ai.agent.promote`).
- **Manual Subagent Spawning from UI:** Added `POST /api/ai/conversations/{id}/subagents` and a **Spawn Subagent** modal to launch a Main or Temporary subagent directly from any chat.
- **Live Harness Views (`Chat | Trajectory | Statistics`):** Added a real-time header switcher with Trajectory and Statistics views (`ui/harness-views.ts`), live Team/Subagents/Jobs header pills and dropdown popovers, and a dedicated Subagent side-panel inspector (`SubagentPanelView`).

### Changed
- **A tidier chat header:** one **Agents** button (the chat's subagent count, its background-job count, and a dot while one works) opens one list with the chat's subagents, its background jobs and the Main Agents, in place of the three Team / Subagents / Jobs pills. The activity strip above the message box is removed (the Agents list and the side panel show the same). Subagent cards use icon buttons with tooltips, and the chat list marks subagents and running jobs with an icon and a number.
- **Terminal Background Job Output:** `ai.job` events now include full output automatically when a background job reaches a terminal state (`done`, `error`, or `stopped`).

## [1.13.0] — 2026-11-29

### Added
- **Parallel Multi-Agent (Subagents):** New `spawn_agent`, `list_agents`, `wait_agents`, `message_agent`, and `stop_agent` tools backed by persisted child conversations (`migrations/0006_multi_agent.sql`) with full chat history, live streaming, and artifacts. Subagents inherit the parent chat workspace and auto-approved tools plus safe read-only/coordination tools so multiple workers run simultaneously without stalling.
- **Background Processes:** New `start_background`, `job_list`, `job_output`, and `job_kill` tools (plus `background: true` on `run_command`) backed by a bounded process-local job registry (`src/jobs.rs`) with live `ai.job` events, completion notices, and UI output/kill controls.
- **Parallel Tool Execution:** Independent allowed tool calls in a single model step now execute concurrently via `join_all` instead of strictly 1-by-1.
- **Live Activity Strip & Side Panel (`Agents & Processes`):** Real-time bar above the composer and full-height side-panel monitor showing running/finished subagents and background processes with elapsed timers, log viewers, quick follow-up messaging, and stop/kill controls.
- **Enhanced Chat History & Global Artifacts Hub:** Sidebar `Chats | Artifacts` switcher, full-text search across chat titles and message history, `All | Active | Pinned` filter pills, expandable nested subagent threads under parent chats, parent-chat breadcrumb navigation, and `GET /api/ai/artifacts` to browse and reopen any artifact from any chat or subagent.

## [1.12.1] - 2026-11-29

### Changed

- **Cleaner written-file cards.** File cards now appear only once a reply
  finishes (not while streaming or waiting for tool approval), highlighting
  a single main/recommended file with any additional written files behind
  a collapsed `+N more files` toggle.

## [1.12.0] - 2026-11-29

### Added

- **Files of any kind and size in a message.** Images, PDFs and text up
  to 10 MiB still go to the model as they are; every other file (a zip, a
  video, a build) and larger ones go to the person's RAST files, in
  `/AI Agent/Uploads`, through File Station's chunked uploads (so they
  pass Cloudflare's 100 MB a request), and the message names each path
  (`paths` on `POST …/messages`): the model works with them through its
  file tools and commands. Administrators set the largest file in
  Settings → Tools (`PUT /api/ai/file-limit`, default 500 MiB, 1 MiB to
  100 GiB; RAST's own upload limit applies too).
- **Commands in the chat box.** Typing `/` lists AI Agent's commands
  (`/new`, `/goal`, `/plan`, `/interview`, `/browser`, `/search`) and the
  skills administrators wrote, narrowed as the name is typed (arrow keys,
  Enter or Tab, Escape). A message that starts with one carries it as a
  `command` block with its instructions, which the model follows for that
  message; the sent message shows the command as a chip.
- **Questions before the work.** A new tool, `ask`, every agent has: when a
  request leaves a choice open ("Build a profile site and deploy it":
  which domain?), the model asks up to 4 questions, answered in words, by
  one choice or by several (choice questions also take an answer of the
  person's own). The chat shows them as a form; the answers (or skipping
  them) are the call's result and the reply goes on.
- **Two more tiles in a new chat, for administrators:** "Build an app with
  Studio" and "Build and deploy a site". They fill the message box with a
  prompt that has the agent write the files in a folder under `/projects`,
  make a Sandbox Studio project of it (preview, or deploy to
  `/app/<name>`), and ask first what it needs; the person finishes the
  sentence with what they want.
- **What to ask next.** After each finished reply the same model is asked,
  in a short request of its own, for three follow-up prompts; they show as
  buttons under the latest reply, and a click sends one. Counted in usage
  like a chat's title; administrators turn it off in Settings → Tools
  (`PUT /api/ai/suggest-next`).

## [1.11.0] - 2026-11-29

### Added

- **Replies go on by themselves after RAST restarts.** RAST runs AI
  Agent, so a restart (a deploy, an update, the server starting again)
  stopped every reply being written, which then ended as "Interrupted".
  Now AI Agent takes each one up again when it starts (`run::recover`),
  from where it was stored: the model takes the next step, calls that
  were cut short say so, and calls waiting for an answer keep waiting.
  A reply goes on at most 5 times, within a day of its start, and only
  while its owner may sign in (agent.db migration 0005: `resumed`).
- **A command keeps running through the restart.** With RAST's host API
  4, `run_command` sends a run id (`m<message>-b<call>`, stored on the
  call); the terminal helper runs the command to its end and keeps its
  answer, which the reply takes up after the restart. So a reply that
  deploys RAST gets the deploy's output and goes on. With an older RAST
  the command's answer is gone and the reply says so.

## [1.10.0] - 2026-11-28

### Added

- **The agent's work in apps goes on when the person closes RAST.**
  `use_app` (and `open_app` of an app that takes commands) works in a
  window of the app that AI Agent keeps on the server, one per chat and app
  (`src/app_window.rs`), instead of in the browser tab that started the
  reply: a job of hours in WordCraft keeps going with the tab closed. The
  window is a headless Chrome boxed in as the browser tool's (a software
  GPU for the app's canvas, a CPU share instead of a cap so the app's
  WebAssembly compiles without stalling its drawing) whose page plays the
  RAST window's part: it frames the app's page as RAST does, opens the
  person's file, keeps the app's settings and fonts in the account's
  storage, and stores what the app saves in the person's files with their
  rights (Save writes the open file; Save As and exports go into its
  folder, beside files already there under a name of their own). Its only
  network is a proxy to the public web and RAST's web page apps' files.
  Saves and the app's messages show in the next call's result; the chat's
  cards open the file as last saved. A window rests (its page frozen) after
  a minute without work, closes 30 minutes after its chat's reply ends,
  starts again with the file as last saved when it stopped, and at most 3
  run on the server. Needs RAST with host API 2 (`localUrl` in
  `/v1/info`), Chrome and the Terminal helper, as the browser tool does;
  otherwise the person's page does the work as before.
- **Every app works on the server, also one without commands.** The
  window answers its own control methods for every app, through Chrome's
  input: `ui.screenshot`, `ui.click {x, y, button?, count?}`, `ui.text`
  (key by key, for canvas apps), `ui.key`, `ui.scroll`, `ui.drag`,
  `ui.move` and `ui.inspect`; an app with a command API of its own answers
  the rest. The window is exactly 1440×900, so points and pictures agree.
- **Apps that open files from the device work with RAST files.** In an
  app that takes no documents from RAST (PhotoCraft, MaterialCraft and
  the other Craft apps without RAST files), `open_app` with a path has the
  file ready for the app's own Open: its file picker gets it. What the app
  saves as a download is stored in the person's files, beside the open
  file (`app_frame.js` in the app's frame, before its scripts). The app's
  frame stays on the app: a link it follows is noted for the model, not
  opened.
- **RAST's own apps work on the server too (RAST host API 3).** Code
  Editor, File Station and every other app but AI Agent and Terminal run
  in a window of RAST's page on the server, signed in with a session RAST
  opens for the window (listed in the person's Sessions, ended with the
  window): `app.open {path, line?}` opens a file, `ui.inspect` reads the
  window's text, and the app saves with its own Save. Its proxy reaches
  all of RAST and the public web, nothing else of the server.

## [1.9.0] - 2026-11-28

### Changed

- **A reply runs until the model is done.** The limits of 25 model steps
  per run and 200 tool calls per reply are gone: a job in an app may take
  hours. The person's Stop and the accounts' spending and weekly limits
  still end a reply.
- **Long chats fit the model's window.** Before each step the chat is
  fitted into about 60% of the model's context window (900,000 characters
  at most): the oldest tool results, and the long strings of their calls,
  are shortened 25 at a time, the newest 12 always kept whole. Cutting in
  fixed chunks keeps the start of the request the same for many steps, so
  the provider's cache of it stays good.
- **Live updates of a long reply carry what changed.** A message past
  256 KB goes to pages as its blocks from the first that changed
  (`contentFrom`, `contentLength` in the event's message), within RAST's
  2 MB event limit; very long outputs in an event are cut (`outputCut`).
  Before, a reply past about 2 MB stopped updating pages, and the work in
  apps that the page runs stopped with it.

### Added

- **A series of methods in one `use_app` call** (`calls`, up to 50): run in
  order by the person's page, stopping at the first that fails, with one
  question to the person; the model reads each method's answer.
- **The model sees app windows.** A window picture (`ui.screenshot`) goes
  to the model as an image after the call's result, for models that read
  pictures (by family: Gemini, Claude, GPT-4o/4.1/5, o3/o4, Codex, Grok 4,
  Llama 4, Pixtral, vision models); the newest 3 of a reply. A model that
  refuses them gets the rest of the reply without them.

## [1.8.0] - 2026-11-28

### Added

- **The agent works in apps.** A new `use_app` tool works inside an app
  whose window takes commands (the Craft apps that carry ArtCraft's page
  command API: WordCraft, PdfCraft, CADCraft, GridCraft, FigCraft,
  DeckCraft, FilmCraft, VectorCraft): it lists and runs the app's commands,
  reads the open document and the window's state, types, presses keys,
  clicks and takes a picture of the window (shown in the chat). The call
  runs in the person's page: the page that started the reply hands it to
  the app's window (RAST 0.9.20's `ctx.desktop.request`, which opens the
  app when needed) and posts the answer
  (`POST /api/ai/conversations/{id}/tools/{callId}/answer`); the reply
  waits up to 150 seconds. Reading asks nothing; typing, commands and
  clicks ask first, like other tools that act ("Allow files, the web and
  apps" and "Allow everything" include it). The model is offered it when
  RAST's host API marks an app's window as taking commands.
- Which chats a page started is kept for the browser tab, so after a
  reload the page still opens the apps and runs the app work of its
  replies.

### Changed

- `open_app` takes a path only for File Station and apps that open files
  (`opens`); for another app it says the app opens no file from a path
  instead of reporting the file open. The app list tells which apps
  `use_app` works in.

## [1.7.0] - 2026-11-28

### Added

- **Workspaces.** A workspace is a folder of the person's RAST files, or for
  administrators a folder on the server. The chat list shows one
  workspace's chats or all of them, a new chat starts in the one shown,
  and the chip under the message box moves a chat to another. In a
  workspace the file tools reach only inside its folder (a relative path
  is inside it), commands start in it, and the model is told about it: its
  top-level entries and its notes (AGENTS.md, CLAUDE.md or README.md).
  Removing a workspace keeps its chats and the folder. agent.db migration
  0004.
- **The agent opens RAST apps.** A new `open_app` tool opens an app the
  person may open: Code Editor at a file and line, File Station at a
  folder, or any other app. It changes nothing, so it runs without asking;
  the page that sent the message opens the app, and the step's card has
  Open to open it again. The model is told which apps the account may open
  (RAST's host API `GET /v1/users/{id}/apps` from RAST 0.9.19, else the
  built-in apps).
- **Ask AI from other apps.** The window parameter `{ ask }` starts a new
  chat with that text in the message box, for the person to finish and
  send (RAST's apps and Code Editor use it). File cards offer "Open in
  <app>" for the apps that open that kind of file.

### Changed

- **The usage bar shows every provider's limits.** Antigravity and Gemini
  CLI accounts say what each pool of models has left (the catalog's
  `quotaInfo`), OpenRouter keys their limit and credits, and the bar asks
  again for accounts last told over two minutes ago. A provider that
  reports no limits shows what RAST counted for it (last 5 hours, 24
  hours, 7 days). The chat model's pool comes first.

### Fixed

- The window keeps what the events said when a reply (or a refusal) ends
  before the request that started it answers: it stayed on "Thinking"
  before.

## [1.6.0] - 2026-11-28

### Added

- **A bar under the message box.** What the chat used (messages, tool
  steps, the last reply's tokens per second; tokens and the share of input
  read back from the provider's cache), the limits of the provider that
  answers (each window's time left and share used: "Codex 4h 59m 0% · 29m
  79%"; a click lists every provider's with bars), and a ring of how full
  the model's context is (by the model's family, so "about"). Replies keep
  `cacheReadTokens`, `contextTokens` (the last step's input and output) and
  `writingMs` (agent.db migration 0003); `GET /api/ai/quota` gives the
  limits to everyone who chats, account names to administrators and plan
  owners only.
- **Chats named by their first answer.** Once the model's first step is
  written, the same model names the chat in a few words, in a short request
  of its own (counted as the owner's usage, its estimate added to the
  reply's), so the list says what each chat is doing. A name the owner gave
  stays; when naming fails, the first line of the message stays the title.

### Changed

- **One chip for the model and the effort** ("GPT-5 Low"), with a menu:
  Model › opens a list to search, grouped by provider with its logo (the
  provider's name stays on top while its models scroll under it; arrow keys
  and Enter pick); Effort › the levels with what each does. Popovers open
  inside AI Agent's window.

## [1.5.0] - 2026-11-28

### Added

- **The panel beside the chat has tabs.** Artifacts, files and web pages a
  chat names each open in a tab (as in a browser): a type badge (PDF, W,
  XLS, PPT, MD, CSV, …) or the site's icon, × to close, **+** to open a path
  or address, **Fill** and **Hide**. A path bar shows where it is, its kind,
  Preview/Source and Reload, Copy, Download, Open in a new tab and Show in
  File Station. Tabs keep their view while open, and each chat keeps its
  tabs (with the window, and while another chat is in front).
- **Documents as pages.** Word, Excel, PowerPoint, OpenDocument and RTF files
  show as pages: LibreOffice on the server turns them into PDFs, in a locked
  systemd unit (no network, no files of the server), kept a week per account.
  `POST /api/ai/view/convert`, `GET /api/ai/view/converted/{id}`. When
  LibreOffice or a part of it is missing, the tab says which and offers
  administrators **Open App Center** (Server components → LibreOffice).
- **Every other file.** Markdown rendered, CSV/TSV as a table, JSON
  formatted, HTML as a walled-off page (`GET /api/ai/view/html`), text and
  code with line numbers; other files offer Download and File Station.
  Text and documents on the web come through `GET /api/ai/view?as=text|document`.
- **Web pages.** A link opens in a tab: in a sandboxed frame where the site
  allows one (with RAST 0.9.19), else as a card with its picture, title,
  description and Open in a new tab (`GET /api/ai/view/page`).
- **File cards.** Each file a reply wrote gets a card under it: its type,
  name and folder, Open, and Download / Show in File Station.

## [1.4.0] - 2026-11-28

### Added

- **Replies try again after a passing failure.** When the provider times
  out, cannot be reached, breaks off, or answers that it is busy or failing
  (HTTP 408/500/502/503/504/52x/529, `overloaded_error`, `server_error`,
  `UNAVAILABLE`), the reply waits 30 seconds and tries again, up to 10 times
  in a row (5 minutes). The chat shows "Retrying 1/10 in 30s" counting down,
  with what failed and **Retry now**; Stop ends the wait. What a failed try
  had written is taken back before the next one. `POST
  /api/ai/conversations/{id}/retry`; the waiting reply's message carries
  `retry`.
- **A viewer beside the chat.** Pictures, videos and PDFs named in a chat
  open in a panel on the right, in the artifact panel's place, with
  Download, Open in a new tab, Show in File Station and Close: links in an
  answer, paths in the person's files (`/shared/team/q3.pdf`), a finished
  `read_file`/`write_file` call (**View**), and pictures and PDFs sent in
  the chat. Files open with the person's own access; web addresses go
  through `GET /api/ai/view` (public addresses, media types, ranges,
  512 MB). The agent is told to write paths so they open there. PDFs sent in
  the chat open inline (sandboxed).

### Fixed

- Requests to providers and sign-in pages say RAST's version again
  (`RAST/0.9.17`), not AI Agent's, as before the move.

### Changed

- The source moved from RAST's repository to this one (`apps/ai-agent`):
  a crate built against a pinned RAST commit (`rast` in `Cargo.toml`), the
  window in `ui/`, its tests in `tests/` and `ui-tests/`, and its release
  workflow (`.github/workflows/ai-agent.yml`).

## [1.3.0] - 2026-11-27

### Added

- **AI Agent updates from its own window.** When App Center has a newer AI
  Agent, administrators get "AI Agent x is ready · Update" under the chat
  list; Update installs it with its progress as a bar, and the desktop opens
  the window again on the new version, where it was and without a page
  reload. Any Package Center app's open windows now follow an update this
  way, from App Center too.
- **AI Agent: What's new, once per version.** After an update each account
  sees what changed, in a dialog over the window (`POST /api/ai/whats-new`;
  `/api/ai/options` says the version).
- **AI Agent settings → Quota: bars on every card, and limits per account.**
  Accounts whose provider reports nothing show what RAST counted in the last
  5 hours and 7 days as bars against limits set in RAST (Limits on the card
  or in the account dialog, `PUT
  /api/ai/providers/{id}/accounts/{account_id}/limits`, kept in settings);
  at a limit the account rests and the next account answers. Without a limit
  set, the bar measures against about what RAST had counted when the
  provider last said the account was out, else beside the provider's busiest
  account. Per-model use shows as bars too, and ChatGPT Codex plans are asked
  for their limits as Quota opens. Ships as AI Agent 1.3.0.

## [1.2.0] - 2026-11-27

### Added

- **AI Agent: Round robin as a switch, for one provider or all.** A
  provider's dialog has 9router's Round robin switch with Sticky (replies in
  a row per account), applied at once; **Round robin for all** (Providers
  and Quota) turns it on or off for every provider and for the ones added
  later. Ships as AI Agent 1.2.0 with the quota tracker below.
- **AI Agent settings → Quota, a quota tracker like 9router's**: filters by
  provider, each provider's accounts under it with its Round robin switch,
  and a card per account with Refresh (ChatGPT Codex plans are asked for
  their 5-hour and weekly use, as `codex /status` shows it), Edit, Remove
  and an on/off switch. Cards show the limits the provider reports as bars
  coloured by what is left, with the counts and "Resets in …", the
  account's rest with Use now, and for providers that report nothing, the
  tokens RAST counted per model in the last 5 hours and 7 days. Refresh all
  and Auto-refresh (every minute) ask the providers again.

## [1.1.0] - 2026-11-27

### Added

- **AI Agent: one provider, several accounts.** A provider's dialog lists
  its accounts with Add account (sign in with another plan account, or
  paste another API key). Replies take the accounts by the provider's turn
  order: **Fill first** uses the first account and moves to the next when
  it reaches a limit; **Round robin** takes them in turn (a set number of
  replies each), so they reach their limits together. An account whose
  provider answers that it reached a limit rests until the reset time the
  provider gives (one minute when it gives none) and the reply goes on with
  the next account. Each account can be set aside, moved up or down, signed
  in again, woken with Use now, or removed. Sign-ins of one person to the
  same plan become accounts of one provider on upgrade (the two Google
  Antigravity sign-ins become one provider with two accounts); chats,
  agents, limits and usage follow. Database schema v21; ships to App Center
  as AI Agent 1.1.0 (package `ai-agent`, its own database v2).

### Fixed

- AI Agent settings → Providers: a long account email stays inside its card
  (shortened with "…") instead of running into the next card, and the
  models count stays on one line. A provider with several accounts says how
  many.

## [1.0.0] - 2026-11-26

### Added

- AI Agent as an App Center app package: its own server program
  (`rast-ai-agent`) and database (`agent.db`), run by RAST's app host, and
  its window built with RAST's window SDK. On its first start it takes the
  AI Agent data RAST kept. Earlier changes shipped inside RAST (see RAST's
  changelog up to 0.9.17).
