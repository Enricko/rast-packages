// What is new in each RAST AI version, newest first. The window shows the
// versions an account has not seen yet, once (POST /api/ai/whats-new). A
// release adds its entry here with the version in src/app.rs (a Rust test
// checks the newest entry matches it).

export interface Release {
  version: string;
  date: string;
  items: string[];
}

export const WHATS_NEW: Release[] = [
  {
    version: "1.26.0",
    date: "2027-01-01",
    items: [
      "A picture or file in the message box is there on all your devices: paste a screenshot on your phone and send it from your computer (with RAST 0.16.0).",
      "On a phone or tablet, Paste beside the message box brings pictures as well as text.",
    ],
  },
  {
    version: "1.25.0",
    date: "2026-12-31",
    items: [
      "A reply that failed or was stopped goes on where it was, with Continue, or with another model you choose beside it. What it read, ran and wrote stays.",
      "A failed reply says what happened in plain words. When a plan reached its limit, the next account takes over at once, or the reply says until when the limit lasts.",
      "Long replies stay smooth while they are written, and text you selected stays selected.",
      "The window is the same on all your screens: the chat, filters and panels follow (with RAST 0.16.0).",
      "RAST AI keeps running whatever a web page holds: some pages ended it, and every running reply with it.",
    ],
  },
  {
    version: "1.24.0",
    date: "2026-12-25",
    items: [
      "Chats in a workspace answer from its documents: PDF, Word, Excel, PowerPoint, OpenDocument, web pages and text files in the folder. Each source is a link that opens the file, a PDF at its page.",
      "A new chat window: one header with Chat, Trajectory and Statistics, and the model, thinking effort and permissions beside the message box.",
      "Plan mode reads and plans, and changes nothing. Shift+Tab goes through Ask, Plan mode, Edits freely and Acts freely.",
      "Questions open above the message box, one step each: press 1 to 9, or write your own answer.",
      "@ names a file, a folder or an agent, /compact sums up a long chat, and a message you send while RAST AI works waits its turn.",
      "A new Agents page: start from a template, choose what the agent may use, edit it as a form or as a Claude Code-style Markdown file, and try it in a chat. Skills have search, filters and an On/Off switch on every row.",
      "Lists, tables and tool output stay where you scrolled them while RAST AI works.",
    ],
  },
  {
    version: "1.22.1",
    date: "2026-12-15",
    items: [
      "RAST AI opens text files in RAST's new Notepad, at the file and line it means; Code Editor has left App Center.",
    ],
  },
  {
    version: "1.22.0",
    date: "2026-12-12",
    items: [
      "Add files opens File Station: choose from your RAST files, or press From this computer for files of the computer you are using.",
      "A workspace's folder is chosen in File Station too (Browse…), also on the server for administrators.",
    ],
  },
  {
    version: "1.21.0",
    date: "2026-12-06",
    items: [
      "RAST AI runs under its own user on servers that support it, so it keeps to its own folder and RAST's data stays out of its reach.",
    ],
  },
  {
    version: "1.20.0",
    date: "2026-12-03",
    items: [
      "RAST AI works in your own WordCraft window: you watch it write in the window on your desktop and edit in the same document. Each step waits until you pause.",
      "Your document goes on exactly as it was when the page reloads or the browser closes: RAST AI keeps a copy after each step, carries on in WordCraft on the server, and brings the document back into your window when you open RAST again.",
      "Several chats share one WordCraft: they take turns, each in its own document.",
      "The chat list holds the last 7 days and your pinned chats; Show older chats brings the rest, and search finds every chat.",
    ],
  },
  {
    version: "1.19.0",
    date: "2026-12-03",
    items: [
      "Edit alongside RAST AI: its live window is WordCraft on the server itself. Click into it to type, scroll, paste and save (Command+S on a Mac) while RAST AI works or waits for your answer. RAST AI waits until you pause and looks again before it changes your work.",
      "A new document shows in the live window as RAST AI writes it, and the line above it says what happens in words: writing, formatting, saving.",
    ],
  },
  {
    version: "1.18.0",
    date: "2026-12-03",
    items: [
      "Watch RAST AI work in WordCraft and PdfCraft, live: when it starts working in an app for your chat, a window of it opens on your desktop and shows the app as it changes, with RAST AI's pointer, clicks and typing, and a line saying what it does.",
      "The live window stays on your desktop: close the browser while RAST AI works, open it again later, and the window is there, still moving. Stop ends the work, and once RAST AI saves, one click opens the file in your own app. The live window comes with the newest RAST.",
    ],
  },
  {
    version: "1.17.4",
    date: "2026-12-02",
    items: [
      "In a group's chat, each member picks for themselves what runs without asking, and it covers the replies to their own messages. Group chats ask first again until each member picks.",
      "Explorer and Worker are always RAST AI's own agents, or an agent an administrator gives that name in Settings. An agent another account made works in your subagents and group chats with every tool asking first.",
    ],
  },
  {
    version: "1.17.3",
    date: "2026-12-02",
    items: [
      "App windows open with your permission: on the new RAST, allow RAST AI once for each of File Station, Mail, Resource Monitor and Activity Logs in Control Panel → Profile → Apps that open windows as you. Each window then reaches its own app only, for 12 hours.",
    ],
  },
  {
    version: "1.17.2",
    date: "2026-12-01",
    items: [
      "When one account reaches its limit, the next account carries on with the reply. A limit holds back only the models it covers: an Antigravity account whose Gemini pool is spent still answers with Claude.",
      "Round robin shares the use: each step of a reply goes to the next account, so a long agent reply spreads over all your accounts. Sticky now counts requests.",
      "Accounts come back as soon as their quota does: every quota check updates which accounts can answer, and before a reply stops RAST AI checks what the other accounts have left.",
    ],
  },
  {
    version: "1.17.1",
    date: "2026-12-01",
    items: [
      "Top models for subagents: in Settings → Agents, under the agents, add the models you trust from any provider and what each is good at. RAST AI gives every subagent the one that fits its work, and an agent set to Auto takes one with quota left.",
      "Start subagents from a new chat: Agents → Spawn works before the first message. The chat is named after the task and RAST AI comes back with the results when the subagent ends.",
      "Antigravity offers the same models as the Antigravity app, and each account's list follows its plan at every quota check, so Explorer and the Fast pick always use a model Google still serves.",
    ],
  },
  {
    version: "1.17.0",
    date: "2026-12-01",
    items: [
      "AI Agent is now RAST AI: the same app, your chats, memory and settings, under its new name.",
      "Long jobs run in the background: RAST AI hands builds, installs, downloads and research in several steps to a subagent and keeps the chat free. When the work ends it comes back by itself with the results, even after a restart.",
      "Two agents come built in: Explorer looks things up and changes nothing, Worker carries out a whole job with your tools. Settings → Agents lists them beside the ones made in Settings or in chats.",
      "Skills in every chat: RAST AI knows which skills there are and reads one when it fits your request, or when you start it with its /command.",
      "RAST AI makes agents and skills itself: ask it to remember a way of working or to make a specialist, and it saves one for every account. The card in the chat opens or deletes it, and Settings shows who made each.",
      "Quota shows each account's limits as the provider reports them: Antigravity's 5-hour and weekly pools per model group and its image model, Claude plans' 5-hour, weekly and per-model weeks, each row with what is left, used of total and when it resets. Hide a row with its eye button.",
      "The limits under the message box read at a glance: a small bar and the share left for the windows of the model you chat with.",
      "Providers lists every provider by how you reach it, with how many accounts each has connected; a provider's page holds its connections, models and details. Settings has its menu in the sidebar.",
      "New chats start with the effort and the permissions you picked last, on every device.",
      "Models picked for the work, as in Claude Code: Explorer runs on a fast model, and an agent can use Same as the chat, Fast, Strong or one model. RAST AI chooses among your provider's models and passes over ones whose limits are used up.",
      "The model menu starts with its picks for your provider: the best model for hard work and the fastest for quick answers, also tagged in the list.",
    ],
  },
  {
    version: "1.16.0",
    date: "2026-11-29",
    items: [
      "Group spaces: when an administrator turns on a group's shared workspace (Control Panel → Groups), its members find the group under Groups in the menu at the top of the chat list. Its chats belong to every member: everyone reads and writes in them live, each message shows who sent it, and new chats work in the group's folder.",
      "In a group's chat the agent works as whoever asked, with their access and sign-ins, and only they answer its requests; the others see whom it waits for. The group keeps its own memory, on its own tab in Settings → Memory.",
      "GitHub for each account: connect your GitHub in Settings → GitHub with a short code. The agent can then read and change things there, clone a repository into your files and commit to a branch, asking you first each time.",
    ],
  },
  {
    version: "1.15.0",
    date: "2026-11-29",
    items: [
      "RAST AI remembers you between chats: who you are, how you like to work, your projects and setup. It saves short notes as you chat and reads them at the start of every chat; type /remember to save what matters from a chat.",
      "Settings → Memory lists what it remembers, with the chat each note came from: add, change or forget a note, or everything. Two switches turn remembering and looking up your earlier chats on or off for your account.",
      "When you refer to an earlier chat (\"like last time\"), the agent finds and reads it.",
      "Tool steps take one line each: a click shows what ran and what came back, and three or more steps in a row fold into one line. Steps that need your OK keep their Allow / Deny card.",
      "Allow everything also covers background processes and the steps of the chat's subagents.",
    ],
  },
  {
    version: "1.14.0",
    date: "2026-11-29",
    items: [
      "Main vs. Temporary Subagents & Promotion: spawn either a configured Main Agent or a Temporary ad-hoc specialist with custom instructions, and promote any temporary subagent into a permanent Main Agent.",
      "Spawn Subagents from the UI: launch Main or Temporary subagents directly from any chat and inspect live messages, artifacts, and controls in the dedicated Subagent side panel.",
      "Live Trajectory & Statistics views: switch between Chat, Trajectory, and Statistics under the chat's title. The Agents button beside it lists the chat's subagents, background jobs and Main Agents.",
    ],
  },
  {
    version: "1.13.0",
    date: "2026-11-29",
    items: [
      "Parallel Multi-Agent (Subagents): RAST AI can spawn multiple subagents simultaneously (spawn_agent, wait_agents, list_agents, message_agent, stop_agent) — each subagent has its own persisted chat history, live stream, and artifacts.",
      "Background Processes: run long commands in the background (start_background or run_command with background: true) and continue working without waiting 1-by-1; monitor output, elapsed time, and stop jobs live from the chat bar or side panel.",
      "Parallel tool execution: independent allowed tool calls in a step now run concurrently instead of sequentially.",
      "Enhanced Chat History & Global Artifacts Hub: search across chat titles and message history, filter Active/Pinned chats, expand nested subagent threads under parent chats, and browse/reopen every artifact across all chats and subagents from the sidebar Artifacts tab.",
    ],
  },
  {
    version: "1.12.1",
    date: "2026-11-29",
    items: [
      "Written files no longer stack up while a reply is still being written: once finished, RAST AI highlights the single main file and tucks any additional changed files behind a collapsed +N more files toggle.",
    ],
  },
  {
    version: "1.12.0",
    date: "2026-11-29",
    items: [
      "Add any file to a message: a zip, a video, a build. Pictures, PDFs and text go to the model as before; other and larger files (up to 500 MB, set in Settings → Tools) go to your files in /AI Agent/Uploads and the agent works with them there.",
      "Type / in the message box for commands: /plan, /goal, /interview, /browser, /search, /new and your skills, with what each does.",
      "The agent asks before it guesses: when a request leaves a choice open (which domain, which style), it asks in a short form you answer in words, by one choice or by several.",
      "Each finished reply suggests what to ask next; a click sends it. Administrators also get tiles to build an app with Studio or build and deploy a site.",
    ],
  },
  {
    version: "1.11.0",
    date: "2026-11-29",
    items: [
      "Replies keep going when RAST restarts: after a deploy or an update, a reply that was being written goes on by itself from where it was, with no need to say \"go on\". A reply that asked you something still waits for your answer.",
      "A command that was running while RAST restarted finishes, and the reply gets its output: the agent can deploy RAST itself and carry on with what the deploy said.",
    ],
  },
  {
    version: "1.10.0",
    date: "2026-11-28",
    items: [
      "Work in apps keeps going after you close RAST: RAST AI runs the app in a hidden window on the server, opens your file, keeps your settings and fonts, and saves back to your files. Open on a card opens the file as last saved.",
      "Every app works on the server, with or without commands: WordCraft and the other Craft apps, Code Editor, File Station and apps installed later (Terminal stays on the command tool). Apps without RAST files still get your file in their Open picker and save downloads into your files.",
    ],
  },
  {
    version: "1.9.0",
    date: "2026-11-28",
    items: [
      "Long jobs run to the end: a reply keeps working until the agent is done (an hour or more), without a limit on its steps. Stop ends it any time; spending limits still apply.",
      "The agent does a series of edits in an app in one step (up to 50 commands), with one question to you: much faster and cheaper in WordCraft and the other Craft apps.",
      "Models that read pictures see the app's window when the agent takes its picture, so they can check a layout.",
    ],
  },
  {
    version: "1.8.0",
    date: "2026-11-28",
    items: [
      "The agent works in the Craft apps: it opens your file in WordCraft, PdfCraft, GridCraft and others, reads it, types, runs the app's commands and saves it back to your files. Typing and commands ask first; a picture of the window shows in the chat.",
      "Show on a card brings the app's window forward.",
    ],
  },
  {
    version: "1.7.0",
    date: "2026-11-28",
    items: [
      "Workspaces: pick a folder and the chat works there. Its file tools stay inside it, commands start in it, and the list shows that workspace's chats.",
      "The bar under the message box shows every provider's limits, and what RAST counted for providers that report none.",
      "The agent can open your apps: Code Editor at a file and line, File Station at a folder, and more. Ask AI in other apps starts a chat here with their text.",
    ],
  },
  {
    version: "1.6.0",
    date: "2026-11-28",
    items: [
      "A bar under the message box: messages, steps and writing speed, tokens and the cache's share, the provider's limits (time left and share used; click for every provider's) and how full the model's context is.",
      "The model and the effort are one chip: Model opens a list to search, grouped by provider; Effort the levels.",
      "Chats name themselves from the first answer, so the list says what each one is doing. A name you give stays.",
    ],
  },
  {
    version: "1.5.0",
    date: "2026-11-28",
    items: [
      "The panel beside the chat has tabs, like a browser: artifacts, files and web pages each open in their own tab, with + to open a path or address, Fill to use the whole window and Hide. Each chat keeps its tabs.",
      "Word, Excel and PowerPoint files show as pages. Markdown is rendered, CSV shows as a table, code with line numbers, and any other file offers Download and File Station.",
      "Links open beside the chat: a site that allows it shows inside the tab, others as a card with Open in a new tab.",
      "Each file a reply writes gets a card under it, to open it beside the chat.",
    ],
  },
  {
    version: "1.4.0",
    date: "2026-11-28",
    items: [
      "A viewer beside the chat: pictures, videos and PDFs in a chat open on the right, with Download, Open in a new tab and Show in File Station. Click a link or a file path in an answer, View on a file step, or a picture or PDF you sent.",
      "When a provider times out or is busy, the reply tries again every 30 seconds, up to 10 times, with a countdown and Retry now.",
      "RAST AI now lives in its own package repository, so its updates come from App Center on their own.",
    ],
  },
  {
    version: "1.3.0",
    date: "2026-11-27",
    items: [
      "Update from here: when a newer RAST AI is ready, administrators get an Update button under the chat list, and the window opens the new version by itself.",
      "This note, shown once per version, says what changed.",
      "Quota has bars for every account. Accounts whose provider reports nothing are measured against the limits you set in RAST, or against about where the provider last said stop.",
      "Limits per account (Quota → Limits): at its 5-hour or weekly limit an account rests and the next account answers.",
      "ChatGPT Codex plans are asked for their limits as Quota opens.",
    ],
  },
  {
    version: "1.2.0",
    date: "2026-11-27",
    items: [
      "Round robin is a switch per provider, with Sticky, and Round robin for all turns it on for every provider.",
      "Quota is a tracker like 9router's: filters, accounts by provider, bars coloured by what is left, Refresh, Edit and Remove.",
    ],
  },
  {
    version: "1.1.0",
    date: "2026-11-27",
    items: ["Several accounts per provider: when one reaches its limit, the next account answers.", "Settings → Quota shows each account's limits and rest."],
  },
  {
    version: "1.0.0",
    date: "2026-11-26",
    items: ["RAST AI installs and updates from App Center, without a RAST update."],
  },
];

/** Compare "1.10.0" and "1.9.2" by their numbers. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.-]/).map((p) => Number.parseInt(p, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * The releases to show an account at `current`: those newer than the one it
 * last saw (at most three), or `current`'s alone when it saw none; empty
 * once it saw `current`.
 */
export function whatsNewSince(seen: string | null | undefined, current: string, releases: Release[] = WHATS_NEW): Release[] {
  if (!current || (seen && compareVersions(seen, current) >= 0)) return [];
  const upTo = releases.filter((r) => compareVersions(r.version, current) <= 0);
  const shown = seen ? upTo.filter((r) => compareVersions(r.version, seen) > 0) : upTo.filter((r) => r.version === current);
  return shown.slice(0, 3);
}
