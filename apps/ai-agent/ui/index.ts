// RAST AI: chat with the agents and models an administrator sets up
// (src/ai). Each account has its own conversations; replies are written on
// the server and stream to every open page (`ai.delta`), so a reload or
// another device picks a reply up where it is. Administrators also get the
// settings (providers, agents, skills, limits) and can read everyone's
// conversations (settings.ts). Agents may ask to use tools (files, commands,
// the web); each call shows as a card the chat's owner allows or denies.

import "./agent.css";
import type { AppContext, AppDefinition, AppInstance } from "../../core/app";
import { ApiError } from "../../core/api";
import { h } from "../../core/dom";
import { appIconSvg, iconSvg } from "../../core/icons";
import { debounceTask, getRealtime } from "../../core/realtime";
import { confirmDialog, contextMenu, copyText, dialogOpen, errorMessage, promptDialog } from "../../core/ui";
import { agentAvatar, providerMark } from "./marks";
import {
  createActivityPanelView,
  createArtifactsHub,
  createHarnessHeader,
  createSubagentPanelView,
  openPromoteSubagentModal,
  openSpawnSubagentModal,
  type ActivityCallbacks,
  type ActivityPanelView,
  type HarnessTab,
  type SubagentPanelView,
} from "./activity";
import { createStatisticsView, createTrajectoryView } from "./harness-views";
import { artifactCard, artifactKey, createArtifactView, type ArtifactView } from "./artifact";
import { createAttachments, picture, sentFiles } from "./attachments";
import { askCard } from "./ask";
import { createSlashMenu } from "./slash";
import { createSidePanel, type TabSpec } from "./panel";
import { badgeOf, folderOf, isWebUrl, kindLabel, looksLikePath, viewOfChatFile, viewOfLink, viewOfPath, viewOfUrl, type ViewTarget } from "./view";
import { createFileView } from "./viewer";
import { createModelMenu } from "./modelmenu";
import { createUsageBar } from "./usagebar";
import { createWorkspaces, placeText } from "./workspaces";
import { formatEstimate } from "./usage";
import { renderMarkdown } from "./markdown";
import { showWhatsNew, updateBanner } from "./update";
import {
  allowanceText,
  allowanceUsed,
  applyDelta,
  EFFORTS,
  formatTokens,
  formatElapsed,
  chatTotals,
  replyActivity,
  retryLabel,
  groupByDay,
  maySkipAsking,
  messageText,
  messageFiles,
  PERMISSION_MODES,
  permissionMode,
  pickWrittenFiles,
  TOOL_INFO,
  chatArtifacts,
  fileUrl,
  openAppTarget,
  toolArgument,
  useAppCall,
  wholeMessage,
  toolBlocks,
  upsertMessage,
  type ContentBlock,
  type Conversation,
  type ConversationDetail,
  type ArtifactHistoryItem,
  type ConversationEvent,
  type DeltaEvent,
  type JobEvent,
  type SubagentEvent,
  type SubagentSummary,
  type Effort,
  type ChatDefaults,
  type Message,
  type MessageEvent,
  type Options,
  type Retry,
  type ToolBlock,
  DEFAULT_FILE_LIMIT,
  nextPrompts,
  noticeLines,
  savedItem,
  type CommandBlock,
  type Space,
} from "./model";
import { mountSettings, type SettingsView } from "./settings";

export const agentApp: AppDefinition = {
  id: "agent",
  name: "RAST AI",
  icon: "activity",
  description: "Chat with AI agents on the models your administrator sets up",
  singleton: true,
  defaultSize: { w: 1000, h: 680 },
  minSize: { w: 420, h: 360 },
  mount(ctx) {
    return mountAgentApp(ctx);
  },
};

interface Params {
  conversationId?: string;
  settings?: boolean;
  /** The artifact version open beside the chat (before tabs). */
  artifact?: string;
  /** The panel's tabs, the one in front and whether it is hidden. */
  tabs?: SavedTab[];
  active?: number;
  hidden?: boolean;
  /**
   * Another app's "Ask AI": a new chat starts with this text in the message
   * box, for the person to finish and send.
   */
  ask?: string;
}

/** The longest text another app may put in the message box. */
const MAX_ASK = 20_000;
/** The sidebar holds the chats of this many days (and the pinned ones); a search finds every chat. */
const RECENT_DAYS = 7;
/** Older chats come this many at a time. */
const OLDER_PAGE = 50;

/** A tab of the panel, as the window keeps it: an artifact (`a`), a path
 * in the person's files (`p`), a web address (`u`) or a file sent in the
 * chat (`f`, with its name and kind). */
type SavedTab = { a: string } | { p: string } | { u: string } | { f: string; n: string; k: string };

const MAX_SAVED_TABS = 12;

function savedTab(value: unknown): SavedTab | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const text = (v: unknown, max = 4096) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
  if (text(raw.a, 200)) return { a: raw.a as string };
  if (text(raw.p)) return { p: raw.p as string };
  if (text(raw.u)) return { u: raw.u as string };
  if (text(raw.f, 200) && text(raw.n, 500) && text(raw.k, 20)) return { f: raw.f as string, n: raw.n as string, k: raw.k as string };
  return null;
}

const CHOICE_KEY = "rast.agent.choice";
/** The workspace the chat list shows (none: all chats). */
const WORKSPACE_KEY = "rast.agent.workspace";
/** The group space the chat list shows (none: the account's own chats). */
const SPACE_KEY = "rast.agent.space";

/** Per-browser conveniences (last choice, effort, hidden chat list). */
function readLocal(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* per-browser convenience only */
  }
}

function readChoice(): string {
  return readLocal(CHOICE_KEY) ?? "";
}

function writeChoice(value: string): void {
  writeLocal(CHOICE_KEY, value);
}

/** Picker values: `agent:<id>` or `model:<providerId>|<model>`. */
function choiceOf(conversation: Pick<Conversation, "agentId" | "providerId" | "model">): string {
  if (conversation.agentId) return `agent:${conversation.agentId}`;
  if (conversation.providerId) return `model:${conversation.providerId}|${conversation.model}`;
  return "";
}

function choiceBody(choice: string): { agentId?: string; providerId?: string; model?: string } {
  if (choice.startsWith("agent:")) return { agentId: choice.slice(6) };
  if (choice.startsWith("model:")) {
    const rest = choice.slice(6);
    const bar = rest.indexOf("|");
    return { providerId: rest.slice(0, bar), model: rest.slice(bar + 1) };
  }
  return {};
}

function asParams(value: unknown): Params {
  if (!value || typeof value !== "object") return {};
  const raw = value as Record<string, unknown>;
  return {
    ...(typeof raw.conversationId === "string" ? { conversationId: raw.conversationId } : {}),
    ...(raw.settings === true ? { settings: true } : {}),
    ...(typeof raw.artifact === "string" ? { artifact: raw.artifact } : {}),
    ...(Array.isArray(raw.tabs)
      ? {
          tabs: raw.tabs
            .slice(0, MAX_SAVED_TABS)
            .map(savedTab)
            .filter((t): t is SavedTab => t !== null),
        }
      : {}),
    ...(typeof raw.active === "number" && Number.isInteger(raw.active) ? { active: raw.active } : {}),
    ...(raw.hidden === true ? { hidden: true } : {}),
    ...(typeof raw.ask === "string" && raw.ask.trim() ? { ask: raw.ask.slice(0, MAX_ASK) } : {}),
  };
}

function mountAgentApp(ctx: AppContext): AppInstance {
  ctx.root.classList.add("app-agent");
  const realtime = getRealtime(ctx.events);
  const me = ctx.store.get().user?.id ?? -1;
  const isAdmin = ctx.store.isAdmin();
  let disposed = false;
  let options: Options | null = null;
  let conversations: Conversation[] = [];
  /** Older chats the person asked to see (Show older chats), oldest last. */
  let olderChats: Conversation[] = [];
  /** How many older chats the list keeps out of view, from when it holds every chat, and whether more wait. */
  let olderCount = 0;
  let olderSince = 0;
  let olderMore = false;
  let loadingOlder = false;
  let current: ConversationDetail | null = null;
  let loadToken = 0;
  let settings: SettingsView | null = null;
  const unsubscribers: Array<() => void> = [];

  // ------------------------------------------------------------- layout
  const newButton = h(
    "button",
    { class: "ai-new", type: "button", onClick: () => openNew() },
    iconSvg("compose", 16),
    h("span", {}, "New chat"),
  );
  const search = h("input", {
    class: "ai-search",
    type: "search",
    placeholder: "Search chats",
    ariaLabel: "Search chats",
    autocomplete: "off",
  });
  const list = h("nav", { class: "ai-list", ariaLabel: "Chats" });
  type SideMode = "chats" | "artifacts";
  type ChatFilter = "all" | "running" | "pinned";
  let sideMode: SideMode = "chats";
  let chatFilter: ChatFilter = "all";
  const expandedParents = new Set<string>();

  const artifactsHub = createArtifactsHub(ctx, (item: ArtifactHistoryItem) => {
    ctx.root.classList.remove("ai-side-open");
    if (current?.conversation.id === item.conversationId) {
      openArtifact(item.callId);
    } else {
      void openConversation(item.conversationId, { place: { artifact: item.callId } });
    }
  });

  const sideTabChats = h(
    "button",
    { class: "ai-side-tab is-active", type: "button", onClick: () => setSideMode("chats") },
    iconSvg("compose", 13),
    h("span", {}, "Chats"),
  );
  const sideTabArtifacts = h(
    "button",
    { class: "ai-side-tab", type: "button", onClick: () => setSideMode("artifacts") },
    iconSvg("layers", 13),
    h("span", {}, "Artifacts"),
  );
  const sideTabs = h("div", { class: "ai-side-tabs", role: "tablist" }, sideTabChats, sideTabArtifacts);

  const filterRow = h("div", { class: "ai-filter-row" });
  function renderChatFilters(): void {
    const specs: Array<{ id: ChatFilter; label: string }> = [
      { id: "all", label: "All" },
      { id: "running", label: "Active" },
      { id: "pinned", label: "Pinned" },
    ];
    filterRow.replaceChildren(
      ...specs.map((f) =>
        h(
          "button",
          {
            class: `ai-filter-pill${chatFilter === f.id ? " is-active" : ""}`,
            type: "button",
            onClick: () => {
              chatFilter = f.id;
              renderChatFilters();
              renderList();
            },
          },
          f.label,
        ),
      ),
    );
  }
  renderChatFilters();

  function setSideMode(mode: SideMode): void {
    sideMode = mode;
    sideTabChats.classList.toggle("is-active", mode === "chats");
    sideTabArtifacts.classList.toggle("is-active", mode === "artifacts");
    search.placeholder = mode === "chats" ? "Search chats & history" : "Search artifacts";
    filterRow.classList.toggle("hidden", mode !== "chats");
    list.classList.toggle("hidden", mode !== "chats");
    artifactsHub.el.classList.toggle("hidden", mode !== "artifacts");
    if (mode === "artifacts") void artifactsHub.load(search.value);
  }
  // The workspace whose chats the list shows (and new chats start in).
  let shownWorkspace: string | null = readLocal(WORKSPACE_KEY) || null;
  // The spaces of the account's groups, and the one the list shows (and
  // new chats start in; null: the account's own chats).
  let spaces: Space[] = [];
  let shownSpace: number | null = Number(readLocal(SPACE_KEY)) || null;
  let draftSpace: number | null = shownSpace;
  let draftWorkspace: string | null = shownSpace ? null : shownWorkspace;
  const workspaces = createWorkspaces(ctx, {
    root: ctx.root,
    isAdmin,
    onChange: () => {
      if (shownWorkspace && !workspaces.byId(shownWorkspace)) showWorkspace(null);
      if (draftWorkspace && !workspaces.byId(draftWorkspace)) draftWorkspace = null;
      drawWorkspace();
      renderList();
    },
  });
  const wsSwitchLabel = h("span", { class: "ai-ws-switch-name" });
  const wsSwitchIcon = h("span", { class: "ai-ws-switch-icon" });
  const wsSwitch = h(
    "button",
    { class: "ai-ws-switch", type: "button", title: "Workspace", ariaLabel: "Workspace" },
    wsSwitchIcon,
    wsSwitchLabel,
    iconSvg("chevronDown", 12),
  );
  wsSwitch.setAttribute("aria-haspopup", "dialog");
  wsSwitch.addEventListener("click", () => {
    void loadSpaces();
    workspaces.menu(wsSwitch, {
      current: shownSpace ? null : shownWorkspace,
      none: "All chats",
      noneHint: "Every chat of yours, in any workspace",
      onPick: (id) => {
        const leaving = shownSpace !== null;
        showWorkspace(id);
        if (leaving) {
          enterSpace(null);
          return;
        }
        if (!current) draftWorkspace = id;
        drawWorkspace();
        renderList();
      },
      spaces,
      currentSpace: shownSpace,
      onPickSpace: (groupId) => {
        showWorkspace(null);
        enterSpace(groupId);
      },
    });
  });
  const allowanceEl = h("div", { class: "ai-allowance hidden" });
  const updater = updateBanner(ctx, realtime, isAdmin);
  // Administrators open Settings; everyone else their memory (Settings
  // shows them only that page).
  const settingsButton = h(
    "button",
    { class: "btn btn-ghost ai-settings-btn", type: "button", onClick: () => openSettings() },
    iconSvg("settings", 15),
    h("span", {}, "Settings"),
  );
  const sideClose = h(
    "button",
    { class: "btn btn-ghost btn-icon btn-sm ai-side-close", type: "button", title: "Hide chats", ariaLabel: "Hide chats" },
    iconSvg("menu", 16),
  );
  // While Settings is open the sidebar holds its menu instead of the chats.
  const settingsNav = h("nav", { class: "ai-set-nav", ariaLabel: "Settings" });
  const side = h(
    "aside",
    { class: "ai-side" },
    h(
      "div",
      { class: "ai-brand" },
      h("span", { class: "ai-brand-icon" }, appIconSvg("agent", "activity", 22)),
      h("span", { class: "ai-brand-name" }, "RAST AI"),
      sideClose,
    ),
    wsSwitch,
    newButton,
    sideTabs,
    h("label", { class: "ai-search-wrap" }, iconSvg("search", 14), search),
    filterRow,
    list,
    artifactsHub.el,
    settingsNav,
    h("div", { class: "ai-side-foot" }, updater.el, allowanceEl, settingsButton),
  );

  const titleEl = h("h2", { class: "ai-title" }, "New chat");
  const subEl = h("span", { class: "ai-sub" });
  const ownerEl = h("span", { class: "ai-owner hidden" });
  const headAvatar = h("span", { class: "ai-head-avatar" });
  // The choices (agents, then each provider's models) and the one picked;
  // the model menu under the message box shows and changes them.
  const picker = h("select", { class: "ai-picker", ariaLabel: "Agent or model" });
  const menuButton = h(
    "button",
    { class: "btn btn-ghost btn-icon btn-sm", type: "button", title: "More", ariaLabel: "More" },
    iconSvg("more", 16),
  );
  const sideToggle = h(
    "button",
    { class: "btn btn-ghost btn-icon btn-sm ai-side-toggle", type: "button", title: "Chats", ariaLabel: "Show chats" },
    iconSvg("menu", 16),
  );
  // Toggles the live side panel (Agent Team, Subagent Inspectors, Artifacts, Files).
  const panelButton = h(
    "button",
    { class: "btn btn-ghost btn-sm ai-panel-show", type: "button", title: "Toggle live side panel", ariaLabel: "Toggle side panel" },
    iconSvg("layers", 15),
    h("span", { class: "ai-panel-count hidden" }),
  );
  const headPillsSlot = h("div", { class: "ai-head-pills-slot" });
  const head = h(
    "header",
    { class: "ai-head" },
    sideToggle,
    headAvatar,
    h("div", { class: "ai-head-text" }, titleEl, h("span", { class: "ai-head-sub" }, subEl, ownerEl)),
    headPillsSlot,
    panelButton,
    menuButton,
  );
  const thread = h("div", { class: "ai-thread" });
  // The chat keeps to its own scrolling (it opens at the latest message and
  // follows a reply), not to the window's saved position.
  const scroller = h("div", { class: "ai-scroll", dataset: { sync: "off" } }, thread);
  const jumpButton = h(
    "button",
    { class: "ai-jump", type: "button", title: "Go to the latest", ariaLabel: "Go to the latest" },
    iconSvg("arrowDown", 16),
  );
  const scrollArea = h("div", { class: "ai-scroll-area" }, scroller, jumpButton);
  const input = h("textarea", {
    class: "ai-input",
    rows: 1,
    placeholder: "Message, or / for commands",
    ariaLabel: "Message",
    spellcheck: true,
  }) as HTMLTextAreaElement;
  // `/` at the start: RAST AI's commands and the skills.
  const slash = createSlashMenu({
    input,
    commands: () => options?.commands ?? [],
    onAction: (name) => {
      if (name === "new") openNew();
    },
  });
  const sendButton = h(
    "button",
    { class: "btn btn-primary btn-icon ai-send", type: "button", title: "Send (Enter)", ariaLabel: "Send" },
    iconSvg("arrowUp", 17),
  );
  // What may run without asking, and how hard the model thinks.
  const guardLabel = h("span", { class: "ai-chip-label" });
  const guard = h(
    "button",
    { class: "ai-chip ai-guard", type: "button", title: "What the agent may do without asking", ariaLabel: "Permissions" },
    iconSvg("shield", 13),
    guardLabel,
    iconSvg("chevronDown", 12),
  );
  guard.setAttribute("aria-haspopup", "menu");
  const composerNote = h("div", { class: "ai-composer-note small muted" });
  // The chat's workspace: its folder, and a menu to move the chat.
  const wsChipLabel = h("span", { class: "ai-chip-label" });
  const wsChip = h(
    "button",
    { class: "ai-chip ai-ws-chip", type: "button", title: "Workspace", ariaLabel: "Workspace" },
    iconSvg("folder", 13),
    wsChipLabel,
  );
  wsChip.setAttribute("aria-haspopup", "dialog");
  wsChip.addEventListener("click", () => {
    // A group's chat stays in the group's folder.
    if (groupChat()) return;
    workspaces.menu(wsChip, {
      current: chatWorkspace(),
      none: "No workspace",
      noneHint: "The whole of your files",
      onPick: (id) => void setChatWorkspace(id),
    });
  });
  // Files for the next message: the attach button, a drop on the chat or a
  // paste; they upload at once and wait above the text.
  const attachments = createAttachments(ctx, () => updateComposer(), () => options?.fileLimit ?? DEFAULT_FILE_LIMIT);
  // The model and how hard it thinks: one chip with a menu.
  const modelMenu = createModelMenu({
    root: ctx.root,
    picker,
    providers: () => options?.providers ?? [],
    effort: () => (current ? (current.conversation.effort ?? "") : draftEffort),
    describe: (choice) => describe(choice),
    onPick: (choice) => {
      picker.value = choice;
      picker.dispatchEvent(new Event("change"));
    },
    onEffort: (effort) => void setEffort(effort),
  });
  // What the chat used and the limits of the provider answering.
  const usage = createUsageBar(ctx, {
    root: ctx.root,
    messages: () => current?.messages ?? [],
    providerId: () => answering().providerId,
    model: () => answering().model,
  });
  const composer = h(
    "div",
    { class: "ai-composer" },
    composerNote,
    h(
      "div",
      { class: "ai-input-wrap" },
      slash.el,
      attachments.tray,
      input,
      h("div", { class: "ai-composer-bar" }, attachments.button, wsChip, modelMenu.button, guard, sendButton),
    ),
    usage.el,
  );
  const dropHint = h("div", { class: "ai-drop-hint", ariaHidden: true }, iconSvg("attach", 22), h("span", {}, "Drop files to add them"));
  const parentBanner = h("div", { class: "ai-parent-banner hidden" });
  const activityCallbacks: ActivityCallbacks = {
    onInspectSubagent: (sub: SubagentSummary) => openSubagentPanel(sub),
    onOpenSubagent: (subConvId: string) => void openConversation(subConvId),
    onStopSubagent: (subId: string) => {
      if (!current) return;
      const parentId = current.conversation.parentId || current.conversation.id;
      void ctx.api
        .post(`/api/ai/conversations/${encodeURIComponent(parentId)}/subagents/${encodeURIComponent(subId)}/stop`)
        .then(() => ctx.toast.info("Subagent stopped."))
        .catch((err) => ctx.toast.error(errorMessage(err)));
    },
    onMessageSubagent: (subId: string, msg: string) => {
      if (!current) return;
      const parentId = current.conversation.parentId || current.conversation.id;
      void ctx.api
        .post(`/api/ai/conversations/${encodeURIComponent(parentId)}/subagents/${encodeURIComponent(subId)}/message`, { message: msg })
        .then(() => ctx.toast.success("Sent to subagent."))
        .catch((err) => ctx.toast.error(errorMessage(err)));
    },
    onPromoteSubagent: (sub: SubagentSummary) => {
      if (!current || !isAdmin) return;
      const parentId = sub.parentId || current.conversation.parentId || current.conversation.id;
      openPromoteSubagentModal(ctx, sub, {
        onSubmit: async (payload) => {
          const res = await ctx.api.post<{ agent: { name: string }; subagent: SubagentSummary }>(
            `/api/ai/conversations/${encodeURIComponent(parentId)}/subagents/${encodeURIComponent(sub.id)}/promote`,
            payload,
          );
          ctx.toast.success(`Saved "${res.agent.name}" to Main Agents — now reusable in all conversations.`);
          await loadOptions();
          if (current?.conversation.id === sub.id) {
            current.conversation.subagentKind = "main";
            current.conversation.promotedAgentId = res.subagent.promotedAgentId;
          }
          syncActivity();
        },
      });
    },
    onSpawnSubagent: (preset) => {
      if (current?.readOnly) return;
      // From a new chat the subagent starts the chat (named after its task).
      if (!current && !picker.value) {
        ctx.toast.warning("Pick an agent or a model first.");
        return;
      }
      const parent = current?.conversation.id ?? null;
      openSpawnSubagentModal(ctx, {
        agents: options?.agents ?? [],
        providers: options?.providers ?? [],
        topRecommendations: options?.topRecommendations ?? [],
        preset,
        onSubmit: async (payload) => {
          const choice = picker.value;
          if (!parent && !choice) {
            ctx.toast.warning("Pick an agent or a model first.");
            return;
          }
          const createdFresh = !parent;
          const targetParent = parent ?? (await startChat(choice!));
          const res = await ctx.api.post<{ subagent: SubagentSummary }>(
            `/api/ai/conversations/${encodeURIComponent(targetParent)}/subagents`,
            payload,
          );
          ctx.toast.success(`Spawned ${res.subagent.kind === "main" ? "Main Agent" : "temporary subagent"} "${res.subagent.name}".`);
          if (current?.conversation.id === targetParent) {
            const listSubs = [...(current.subagents ?? [])];
            if (!listSubs.some((s) => s.id === res.subagent.id)) listSubs.push(res.subagent);
            current.subagents = listSubs;
            if (createdFresh) renderAll(false);
            else syncActivity();
            openSubagentPanel(res.subagent);
          }
        },
      });
    },
    onKillJob: (jobId: string) => {
      if (!current) return;
      void ctx.api
        .post(`/api/ai/conversations/${encodeURIComponent(current.conversation.id)}/jobs/${encodeURIComponent(jobId)}/stop`)
        .then(() => ctx.toast.info(`Stopped ${jobId}.`))
        .catch((err) => ctx.toast.error(errorMessage(err)));
    },
    onOpenArtifact: (convId: string, callId: string) => {
      if (current?.conversation.id === convId) openArtifact(callId);
      else void openConversation(convId, { place: { artifact: callId } });
    },
    onOpenPanel: () => openActivityPanel(),
  };

  function syncHarnessTab(tab: HarnessTab): void {
    const isChat = tab === "chat";
    scrollArea.classList.toggle("hidden", !isChat);
    composer.classList.toggle("is-tab-hidden", !isChat);
    trajectoryView.el.classList.toggle("hidden", tab !== "trajectory");
    statisticsView.el.classList.toggle("hidden", tab !== "statistics");
    if (tab === "trajectory") trajectoryView.update(current, isAdmin);
    if (tab === "statistics") statisticsView.update(current, isAdmin);
  }

  const harnessHeader = createHarnessHeader(ctx, {
    ...activityCallbacks,
    onTabChange: (tab) => syncHarnessTab(tab),
  });
  headPillsSlot.replaceWith(harnessHeader.pills);
  const trajectoryView = createTrajectoryView(activityCallbacks);
  const statisticsView = createStatisticsView();
  const main = h(
    "section",
    { class: "ai-main" },
    head,
    harnessHeader.subnav,
    parentBanner,
    scrollArea,
    trajectoryView.el,
    statisticsView.el,
    composer,
    dropHint,
  );
  const settingsHost = h("section", { class: "ai-settings hidden" });
  const scrim = h("div", { class: "ai-scrim" });
  // The panel beside the chat: tabs of artifacts, files and web pages
  // (panel.ts). Each chat keeps its own tabs (with the window, and while
  // this window is open when another chat is in front).
  let restoring = false;
  const panel = createSidePanel(ctx, {
    onAdd: (text) => {
      const target = isWebUrl(text) ? viewOfUrl(text) : looksLikePath(text) ? viewOfPath(text) : /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(text) ? viewOfUrl(`https://${text}`) : null;
      if (!target) return false;
      openView(target);
      return true;
    },
    onChange: () => {
      syncPanel();
      if (!restoring) saveWindow();
    },
  });
  ctx.root.append(side, main, panel.el, settingsHost, scrim);
  const tabMemory = new Map<string, Params>();

  panelButton.addEventListener("click", () => {
    if (panel.isOpen()) {
      panel.setHidden(true);
      syncPanel();
    } else if (panel.views().length > 0) {
      panel.setHidden(false);
      syncPanel();
    } else {
      openActivityPanel();
    }
  });

  /** The panel shows beside the chat (not over Settings). */
  function syncPanel(): void {
    const shown = panel.isOpen() && settingsHost.classList.contains("hidden");
    const was = ctx.root.classList.contains("has-artifact");
    ctx.root.classList.toggle("has-artifact", shown);
    if (shown && !was) ctx.root.classList.remove("ai-side-open");
    const tabs = panel.views().length;
    const countEl = panelButton.querySelector(".ai-panel-count") as HTMLElement;
    countEl.textContent = String(tabs);
    countEl.classList.toggle("hidden", tabs === 0);
    panelButton.classList.toggle("is-active", shown);
    panelButton.title = shown ? "Hide the side panel" : tabs ? `Show the side panel (${tabs} tabs)` : "Open live Agent Team panel";
  }

  function openActivityPanel(): void {
    const subs = current?.subagents ?? [];
    const jobs = current?.jobs ?? [];
    const mainAgents = options?.agents ?? [];
    const ro = Boolean(current?.readOnly);
    const existing = panel.get("activity") as ActivityPanelView | undefined;
    if (existing) {
      existing.update(subs, jobs, mainAgents, ro, isAdmin);
      panel.activate("activity");
      panel.setHidden(false);
      syncPanel();
      return;
    }
    const view = createActivityPanelView(activityCallbacks);
    view.update(subs, jobs, mainAgents, ro, isAdmin);
    panel.open(view);
    panel.setHidden(false);
    syncPanel();
  }

  function openSubagentPanel(sub: SubagentSummary): void {
    const key = `subagent:${sub.id}`;
    const ro = Boolean(current?.readOnly);
    const existing = panel.get(key) as SubagentPanelView | undefined;
    if (existing) {
      existing.updateSummary(sub, ro, isAdmin);
      panel.activate(key);
      panel.setHidden(false);
      syncPanel();
      return;
    }
    const view = createSubagentPanelView(ctx, sub, ro, isAdmin, activityCallbacks);
    panel.open(view);
    panel.setHidden(false);
    syncPanel();
  }

  let activityFrame = 0;
  function scheduleSyncActivity(): void {
    if (activityFrame) return;
    activityFrame = window.requestAnimationFrame(() => {
      activityFrame = 0;
      syncActivity();
    });
  }

  function syncActivity(): void {
    const subs = current?.subagents ?? [];
    const jobs = current?.jobs ?? [];
    const mainAgents = options?.agents ?? [];
    const ro = Boolean(current?.readOnly);
    harnessHeader.update({
      hasConversation: Boolean(current),
      canSpawn: !ro && (Boolean(current) || Boolean(picker.value)),
      subagents: subs,
      jobs,
      mainAgents,
      readOnly: ro,
      isAdmin,
    });
    const view = panel.get("activity") as ActivityPanelView | undefined;
    if (view) view.update(subs, jobs, mainAgents, ro, isAdmin);
    for (const sub of subs) {
      const subView = panel.get(`subagent:${sub.id}`) as SubagentPanelView | undefined;
      if (subView) subView.updateSummary(sub, ro, isAdmin);
    }
    trajectoryView.update(current, isAdmin);
    statisticsView.update(current, isAdmin);

    const parentId = current?.conversation.parentId;
    if (parentId) {
      const parentTitle = current?.parentTitle || "Parent chat";
      const roleName = current?.conversation.subagentName || current?.conversation.title || "Subagent";
      const task = current?.conversation.subagentTask || "";
      const isMain = current?.conversation.subagentKind === "main" || Boolean(current?.conversation.promotedAgentId);
      const bannerNodes: HTMLElement[] = [
        h(
          "button",
          {
            class: "btn btn-ghost btn-sm ai-parent-back",
            type: "button",
            onClick: () => void openConversation(parentId),
          },
          iconSvg("chevronLeft", 14),
          h("span", {}, `Back to ${parentTitle}`),
        ),
        h("span", { class: "ai-parent-badge" }, iconSvg("sparkle", 12), h("span", {}, `Subagent · ${roleName}`)),
        h("span", { class: `ai-kind-pill ${isMain ? "is-main" : "is-temp"}` }, isMain ? "Main Agent" : "Temporary"),
      ];
      if (task) bannerNodes.push(h("span", { class: "ai-parent-task small muted", title: task }, task));
      if (!ro && isAdmin && !isMain && current) {
        const subStub: SubagentSummary = {
          id: current.conversation.id,
          conversationId: current.conversation.id,
          parentId,
          name: roleName,
          task,
          kind: "temporary",
          systemPrompt: current.conversation.subagentPrompt || "",
          status: current.conversation.running ? "running" : "done",
          running: current.conversation.running,
          waiting: current.conversation.waiting,
          model: current.conversation.model,
          depth: current.conversation.subagentDepth ?? 1,
          createdAt: current.conversation.createdAt,
          updatedAt: current.conversation.updatedAt,
          messageCount: current.messages.length,
          artifactCount: 0,
          preview: "",
          error: "",
          artifacts: [],
        };
        bannerNodes.push(
          h(
            "button",
            {
              class: "btn btn-sm ai-promote-btn",
              type: "button",
              onClick: () => activityCallbacks.onPromoteSubagent(subStub),
            },
            iconSvg("plus", 12),
            h("span", {}, "Save to Main Agents"),
          ),
        );
      }
      parentBanner.replaceChildren(...bannerNodes);
      parentBanner.classList.remove("hidden");
    } else {
      parentBanner.classList.add("hidden");
      parentBanner.replaceChildren();
    }
  }

  function tabsState(): Pick<Params, "tabs" | "active" | "hidden"> {
    const views = panel.views();
    const tabs: SavedTab[] = [];
    let active = 0;
    for (const view of views) {
      const saved = toSaved(view.spec());
      if (!saved) continue;
      if (view === panel.active()) active = tabs.length;
      tabs.push(saved);
    }
    if (!tabs.length) return {};
    return { tabs: tabs.slice(-MAX_SAVED_TABS), active: Math.min(active, MAX_SAVED_TABS - 1), ...(panel.hidden() ? { hidden: true } : {}) };
  }

  function toSaved(spec: TabSpec): SavedTab | null {
    if (spec.t === "activity" || spec.t === "subagent") return null;
    if (spec.t === "artifact") return { a: spec.callId };
    const target = spec.target;
    if (target.path) return { p: target.path };
    if (target.file) return { f: target.file, n: target.title, k: target.kind === "image" || target.kind === "pdf" ? target.kind : "text" };
    if (target.external) return { u: target.external };
    return null;
  }

  /** Remembers the chat and its tabs with the window. */
  function saveWindow(): void {
    if (!current || current.readOnly) return;
    ctx.saveState({ conversationId: current.conversation.id, ...tabsState() });
  }

  /** Put the panel away (its tabs are kept for the chat). */
  function stowPanel(): void {
    if (current && panel.views().length) tabMemory.set(current.conversation.id, tabsState());
    panel.closeAll();
    syncPanel();
  }

  /** Open a chat's tabs (what the window kept, or an artifact's). */
  function restoreTabs(state: Params): void {
    const wanted = state.tabs ?? (state.artifact ? [{ a: state.artifact }] : []);
    // The same tabs (another device saying what this one did): as they are.
    if (!state.artifact) {
      const asked = wanted.length ? { tabs: wanted, active: state.active ?? 0, ...(state.hidden ? { hidden: true } : {}) } : {};
      if (JSON.stringify(asked) === JSON.stringify(tabsState())) return;
    }
    restoring = true;
    try {
      panel.closeAll();
      for (const saved of wanted) {
        if ("a" in saved) openArtifact(saved.a, { background: true });
        else {
          const target =
            "p" in saved
              ? viewOfPath(saved.p)
              : "u" in saved
                ? viewOfUrl(saved.u)
                : viewOfChatFile({ id: saved.f, name: saved.n, kind: (saved.k === "image" || saved.k === "pdf" ? saved.k : "text") as "image" | "pdf" | "text" });
          if (target) panel.open(createFileView(ctx, target), { background: true });
        }
      }
      const views = panel.views();
      const front = views[Math.min(Math.max(state.active ?? 0, 0), views.length - 1)];
      if (state.artifact) {
        const artifact = current ? chatArtifacts(current.messages).find((a) => a.callId === state.artifact) : undefined;
        if (artifact) panel.activate(artifactKey(artifact));
      } else if (front) panel.activate(front.key);
      panel.setHidden(Boolean(state.hidden));
    } finally {
      restoring = false;
    }
    syncPanel();
  }

  /** A file, picture, document or web page in a tab of the panel. */
  function openView(target: ViewTarget): void {
    panel.open(createFileView(ctx, target));
  }

  // Artifacts: a tab of the panel (its versions share it). A new one opens
  // by itself while the chat is in view; those already there when a chat
  // opens wait for a click.
  let seenArtifacts = new Set<string>();
  /** Chats whose replies this page started (sent, answered, retried): the
   * apps their agent opens open here, not on the account's other pages, and
   * its work in apps runs here. Kept for the tab, so a reload goes on. */
  const STARTED_KEY = "rast.agent.startedHere";
  const startedHere = new Set<string>(readStarted());
  function readStarted(): string[] {
    try {
      const list: unknown = JSON.parse(sessionStorage.getItem(STARTED_KEY) ?? "[]");
      return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string").slice(-50) : [];
    } catch {
      return [];
    }
  }
  function markStarted(id: string): void {
    startedHere.delete(id);
    startedHere.add(id);
    try {
      sessionStorage.setItem(STARTED_KEY, JSON.stringify([...startedHere].slice(-50)));
    } catch {
      // Storage full or off: this page still knows.
    }
  }

  /** `use_app` calls this page ran or runs (`conversation:call`). */
  const ranCalls = new Set<string>();

  /** Run the agent's work in apps for a reply this page started: the app's
   * window does it, and the reply waits for the answer. */
  function runAppCalls(conversationId: string, message: Message): void {
    if (message.role !== "assistant" || !startedHere.has(conversationId)) return;
    for (const block of message.content) {
      if (block.type !== "tool" || block.name !== "use_app" || block.status !== "running") continue;
      // The app's window on the server does it.
      if (block.server) continue;
      const key = `${conversationId}:${block.id}`;
      if (ranCalls.has(key)) continue;
      ranCalls.add(key);
      void runAppCall(conversationId, block);
    }
  }

  async function runAppCall(conversationId: string, block: ToolBlock): Promise<void> {
    const call = useAppCall(block);
    // RAST 0.9.20 and later hand requests to an app's window.
    const request = (ctx.desktop as { request?: (appId: string, method: string, params?: unknown) => Promise<unknown> }).request;
    const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));
    let body: { ok: boolean; result?: unknown; error?: string };
    if (!call) {
      body = { ok: false, error: "the call names no app and method" };
    } else if (typeof request !== "function") {
      body = { ok: false, error: "this RAST hands no requests to apps yet: an administrator updates RAST to 0.9.20 or later" };
    } else if (call.batch) {
      // A series: in order, up to the first that fails.
      const batch: { ok: boolean; result?: unknown; error?: string }[] = [];
      for (const step of call.steps) {
        try {
          batch.push({ ok: true, result: (await request(call.app, step.method, step.params)) ?? null });
        } catch (error) {
          batch.push({ ok: false, error: failure(error) });
          break;
        }
      }
      body = { ok: true, result: { batch } };
    } else {
      const [step] = call.steps;
      try {
        body = step ? { ok: true, result: (await request(call.app, step.method, step.params)) ?? null } : { ok: false, error: "the call names no method" };
      } catch (error) {
        body = { ok: false, error: failure(error) };
      }
    }
    try {
      await ctx.api.post(`/api/ai/conversations/${encodeURIComponent(conversationId)}/tools/${encodeURIComponent(block.id)}/answer`, body);
    } catch {
      // The reply no longer waits (stopped, or it gave up).
    }
  }
  /** `open_app` calls already acted on, or done before the chat was shown. */
  let seenOpens = new Set<string>();

  /** An app's name, for the apps this account may open. */
  function appName(id: string): string {
    return ctx.desktop.apps().find((app) => app.id === id)?.name ?? id;
  }

  function openAppFrom(block: ToolBlock): void {
    const target = openAppTarget(block);
    if (!target) return;
    if (!ctx.desktop.apps().some((app) => app.id === target.app)) {
      ctx.toast.warning(`${appName(target.app)} is not available to this account.`);
      return;
    }
    ctx.openApp(target.app, target.params);
  }

  /** Bring forward the app the agent works in (on the server: the file its
   * window there has open, as last saved). */
  function showApp(block: ToolBlock): void {
    const call = useAppCall(block);
    if (!call) return;
    if (!ctx.desktop.apps().some((app) => app.id === call.app)) {
      ctx.toast.warning(`${appName(call.app)} is not available to this account.`);
      return;
    }
    // The work is in the person's own window: bring it forward as it is.
    if (block.place === "desk") ctx.openApp(call.app);
    else if (block.server && block.document) ctx.openApp(call.app, { path: block.document });
    else ctx.openApp(call.app);
  }

  /** Open the apps the agent asked for in a reply this page started. */
  function noticeOpens(): void {
    if (!current) return;
    const here = startedHere.has(current.conversation.id);
    for (const message of current.messages) {
      for (const block of message.content) {
        if (block.type !== "tool" || block.name !== "open_app" || seenOpens.has(block.id)) continue;
        if (block.status !== "done" && block.status !== "error" && block.status !== "denied" && block.status !== "skipped") continue;
        seenOpens.add(block.id);
        // A file opened in an app's window on the server stays there: the
        // person opens it from the card.
        if (block.status === "done" && here && !block.server) openAppFrom(block);
      }
    }
  }

  /** The open_app calls a chat already holds (shown, not opened again). */
  function doneOpens(messages: Message[]): Set<string> {
    const ids = new Set<string>();
    for (const message of messages) {
      for (const block of message.content) if (block.type === "tool" && block.name === "open_app") ids.add(block.id);
    }
    return ids;
  }
  function openArtifact(callId: string, options: { background?: boolean } = {}): void {
    if (!current) return;
    const list = chatArtifacts(current.messages);
    const artifact = list.find((a) => a.callId === callId);
    if (!artifact) return;
    const existing = panel.get(artifactKey(artifact)) as ArtifactView | undefined;
    if (existing) {
      existing.update(list, callId);
      if (!options.background) panel.activate(existing.key);
      return;
    }
    const view = createArtifactView(ctx, list, callId, current.conversation.id);
    if (view) panel.open(view, options);
  }
  function noticeArtifacts(): void {
    if (!current) return;
    const list = chatArtifacts(current.messages);
    let fresh: string | null = null;
    for (const artifact of list) {
      if (seenArtifacts.has(artifact.callId)) continue;
      seenArtifacts.add(artifact.callId);
      fresh = artifact.callId;
    }
    for (const view of panel.views()) if (view.key.startsWith("a:")) (view as ArtifactView).update(list);
    if (fresh) openArtifact(fresh);
  }

  // The chat list: a column that hides in a wide window, a drawer in a
  // narrow one (where it is positioned over the chat).
  const SIDE_KEY = "rast.agent.sideHidden";
  if (readLocal(SIDE_KEY) === "1") ctx.root.classList.add("ai-side-hidden");
  const isDrawer = () => getComputedStyle(side).position === "absolute";
  function setDrawer(open: boolean): void {
    ctx.root.classList.toggle("ai-side-open", open);
    if (open) window.setTimeout(() => newButton.focus({ preventScroll: true }), 30);
  }
  function toggleSide(): void {
    if (isDrawer()) {
      setDrawer(!ctx.root.classList.contains("ai-side-open"));
      return;
    }
    const hidden = ctx.root.classList.toggle("ai-side-hidden");
    writeLocal(SIDE_KEY, hidden ? "1" : "0");
  }
  sideToggle.addEventListener("click", toggleSide);
  sideClose.addEventListener("click", () => {
    toggleSide();
    sideToggle.focus({ preventScroll: true });
  });
  scrim.addEventListener("click", () => setDrawer(false));
  ctx.root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && ctx.root.classList.contains("ai-side-open") && isDrawer()) {
      event.preventDefault();
      event.stopPropagation();
      setDrawer(false);
      sideToggle.focus({ preventScroll: true });
    }
  });

  // New chats start with these (the effort last chosen; asking first).
  const EFFORT_KEY = "rast.agent.effort";
  const storedEffort = (): Effort => {
    const value = readLocal(EFFORT_KEY) ?? "";
    return EFFORTS.some((e) => e.id === value) ? (value as Effort) : "";
  };
  let draftEffort: Effort = storedEffort();
  let draftAllowed: string[] = [];
  guard.addEventListener("click", () => {
    const allowed = current ? allowedIn(current.conversation) : draftAllowed;
    const mode = permissionMode(allowed);
    const icons: Record<string, string> = { ask: "shield", read: "eye", edit: "edit", act: "network", all: "terminal" };
    contextMenu(
      0,
      0,
      [
        ...PERMISSION_MODES.map((m) => ({
          label: m.label,
          hint: m.id === "all" ? (isAdmin ? "Also runs commands without asking, as root on this server" : "Also runs commands without asking (they cannot change the server)") : m.hint,
          icon: icons[m.id],
          checked: mode?.id === m.id,
          onClick: () => void setPermissions([...m.tools]),
        })),
        ...(mode
          ? []
          : [
              {
                label: "Allowed one by one",
                hint: allowed.map((name) => TOOL_INFO[name]?.label ?? name).join(", "),
                icon: "check",
                checked: true,
                onClick: () => undefined,
              },
            ]),
      ],
      { anchor: guard, ariaLabel: "Permissions" },
    );
  });
  search.addEventListener("input", () => {
    if (sideMode === "chats") renderList();
    searchRefresh.run();
  });
  input.addEventListener("input", () => {
    autoGrow();
    updateComposer();
    slash.update();
  });
  // A pasted picture or file joins the message (text pastes as text).
  input.addEventListener("paste", (event) => {
    const data = event.clipboardData;
    const files = Array.from(data?.files ?? []);
    if (!files.length || data?.types.includes("text/plain")) return;
    event.preventDefault();
    attachments.add(files);
  });
  // Files dropped anywhere on the chat.
  let dragDepth = 0;
  const carriesFiles = (event: DragEvent) =>
    Boolean(event.dataTransfer?.types.includes("Files")) && !composer.classList.contains("hidden") && settingsHost.classList.contains("hidden");
  main.addEventListener("dragenter", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    main.classList.add("is-dropping");
  });
  main.addEventListener("dragover", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  });
  main.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) main.classList.remove("is-dropping");
  });
  main.addEventListener("drop", (event) => {
    dragDepth = 0;
    main.classList.remove("is-dropping");
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    attachments.add(Array.from(event.dataTransfer?.files ?? []));
    input.focus();
  });
  input.addEventListener("keydown", (event) => {
    if (slash.keydown(event)) return;
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void send();
    }
  });
  sendButton.addEventListener("click", () => {
    if (current?.conversation.running) void stop();
    else void send();
  });
  picker.addEventListener("change", () => {
    drawPickFace();
    updateTitle();
    if (!current) renderThread();
    void choose(picker.value);
  });
  menuButton.addEventListener("click", (event) => {
    if (!current || current.readOnly) return;
    const conversation = current.conversation;
    contextMenu(event.clientX, event.clientY, [
      conversation.pinnedAt
        ? { label: "Unpin", icon: "unpin", onClick: () => void pin(conversation, false) }
        : { label: "Pin to top", icon: "pin", onClick: () => void pin(conversation, true) },
      { label: "Rename", icon: "rename", onClick: () => void rename(conversation) },
      { label: "Copy chat", icon: "copy", onClick: () => void copyChat() },
      "separator",
      { label: "Delete", icon: "trash", danger: true, onClick: () => void remove(conversation) },
    ]);
  });

  function autoGrow(): void {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  }

  // -------------------------------------------------------------- data
  async function loadOptions(): Promise<void> {
    try {
      options = await ctx.api.get<Options>("/api/ai/options");
      if (!current) applyDefaults();
    } catch (error) {
      options = null;
      ctx.toast.error(errorMessage(error));
    }
    renderPicker();
    renderAllowance();
    updateComposer();
    // The head names the model once the list says which it is.
    updateTitle();
    syncActivity();
    if (!current) renderThread();
    void usage.refresh();
  }

  async function loadList(q?: string): Promise<void> {
    const query = (q ?? search.value).trim();
    const params = new URLSearchParams();
    // A search finds every chat; the list holds the last days' and the pinned ones.
    if (query) params.set("q", query);
    else params.set("recentDays", String(RECENT_DAYS));
    if (shownSpace) params.set("groupId", String(shownSpace));
    const space = shownSpace;
    try {
      const body = await ctx.api.get<{ items: Conversation[]; older?: number; since?: number }>(`/api/ai/conversations?${params}`);
      if (space !== shownSpace) return;
      conversations = body.items;
      if (!query) {
        olderCount = body.older ?? 0;
        olderSince = body.since ?? 0;
        if (!olderChats.length) olderMore = olderCount > 0;
      }
    } catch (error) {
      // The group's space is gone (its shared workspace was turned off, or
      // the account left the group): back to the account's own chats.
      if (space && error instanceof ApiError && error.status === 404) {
        showSpace(null);
        drawWorkspace();
        return loadList(q);
      }
      ctx.toast.error(errorMessage(error));
    }
    renderList();
  }

  /** The spaces of the account's groups. */
  async function loadSpaces(): Promise<void> {
    try {
      spaces = (await ctx.api.get<{ spaces: Space[] }>("/api/ai/spaces")).spaces;
    } catch {
      return;
    }
    if (shownSpace && !spaceById(shownSpace)) enterSpace(null);
    else drawWorkspace();
  }

  function spaceById(id: number | null | undefined): Space | null {
    return id ? (spaces.find((space) => space.groupId === id) ?? null) : null;
  }

  function showSpace(id: number | null): void {
    shownSpace = id;
    writeLocal(SPACE_KEY, id ? String(id) : "");
  }

  /** Show a group's space (or the account's own chats) and start there. */
  function enterSpace(id: number | null): void {
    const moved = id !== shownSpace;
    showSpace(id);
    if (moved) {
      conversations = [];
      olderChats = [];
      olderCount = 0;
      olderMore = false;
    }
    if (!current || (current.conversation.groupId ?? null) !== id) openNew();
    drawWorkspace();
    void loadList();
  }
  /** The next page of older chats, below the last days'. */
  async function loadOlder(): Promise<void> {
    if (loadingOlder) return;
    loadingOlder = true;
    const space = shownSpace;
    const before = olderChats.length ? Math.min(...olderChats.map((chat) => chat.updatedAt)) : olderSince || Date.now();
    const params = new URLSearchParams({ before: String(before), limit: String(OLDER_PAGE) });
    if (shownSpace) params.set("groupId", String(shownSpace));
    try {
      const body = await ctx.api.get<{ items: Conversation[]; more?: boolean }>(`/api/ai/conversations?${params}`);
      if (space !== shownSpace) return;
      const known = new Set(olderChats.map((chat) => chat.id));
      olderChats = [...olderChats, ...body.items.filter((chat) => !known.has(chat.id))];
      olderMore = body.more === true;
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    } finally {
      loadingOlder = false;
    }
    renderList();
  }

  /** The chats the list shows: the last days' and pinned ones, then the older ones asked for. */
  function shownChats(): Conversation[] {
    if (search.value.trim()) return conversations;
    const recent = new Set(conversations.map((chat) => chat.id));
    return [...conversations, ...olderChats.filter((chat) => !recent.has(chat.id))];
  }

  /** At the list's end: the older chats, a page at a time (a search finds them too). */
  function olderButton(): HTMLElement | null {
    if (search.value.trim() || chatFilter !== "all" || !olderMore) return null;
    const left = Math.max(0, olderCount - olderChats.length);
    return h(
      "button",
      {
        class: "ai-list-more",
        type: "button",
        disabled: loadingOlder,
        title: `Chats older than ${RECENT_DAYS} days: search finds them too`,
        onClick: () => void loadOlder(),
      },
      iconSvg("chevronDown", 12),
      h("span", {}, olderChats.length ? "Show more" : "Show older chats"),
      left ? h("span", { class: "ai-list-more-count" }, String(left)) : null,
    );
  }

  const searchRefresh = debounceTask(() => {
    if (sideMode === "artifacts") void artifactsHub.load(search.value);
    else void loadList(search.value);
  }, 220);

  async function openConversation(id: string, options_: { quiet?: boolean; place?: Params } = {}): Promise<void> {
    closeSettings();
    const token = ++loadToken;
    try {
      const detail = await ctx.api.get<ConversationDetail>(`/api/ai/conversations/${encodeURIComponent(id)}`);
      if (token !== loadToken || disposed) return;
      const switching = current?.conversation.id !== id;
      if (switching) stowPanel();
      current = detail;
      if (switching) seenArtifacts = new Set(chatArtifacts(detail.messages).map((a) => a.callId));
      if (switching) seenOpens = doneOpens(detail.messages);
      for (const message of detail.messages) runAppCalls(id, message);
      renderAll(switching);
      const place = options_.place;
      if (place && (place.tabs || place.artifact)) restoreTabs(place);
      else if (switching) restoreTabs(tabMemory.get(id) ?? {});
      else noticeArtifacts();
      saveWindow();
      if (switching && !detail.readOnly) input.focus();
    } catch (error) {
      if (token !== loadToken) return;
      if (error instanceof ApiError && error.isNotFound) {
        if (!options_.quiet) ctx.toast.warning("That chat no longer exists.");
        openNew();
        return;
      }
      ctx.toast.error(errorMessage(error));
    }
  }

  function openNew(): void {
    closeSettings();
    stowPanel();
    seenArtifacts = new Set();
    seenOpens = new Set();
    loadToken += 1;
    current = null;
    draftAllowed = [];
    draftEffort = storedEffort();
    applyDefaults();
    draftSpace = shownSpace;
    draftWorkspace = shownSpace ? null : shownWorkspace;
    ctx.saveState({});
    renderAll(true);
    input.focus();
  }

  /** A new chat with `text` in the message box (another app's "Ask AI"). */
  function askWith(text: string): void {
    openNew();
    input.value = text;
    autoGrow();
    updateComposer();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.scrollTop = input.scrollHeight;
  }

  function openSettings(page?: "agents" | "skills"): void {
    ctx.saveState({ settings: true });
    main.classList.add("hidden");
    settingsHost.classList.remove("hidden");
    side.classList.add("is-settings");
    syncPanel();
    ctx.root.classList.remove("ai-side-open");
    if (!settings) {
      settings = mountSettings({
        ctx,
        host: settingsHost,
        nav: settingsNav,
        isAdmin,
        onClose: () => {
          closeSettings();
          if (current) saveWindow();
          else ctx.saveState({});
        },
        openConversation: (id) => void openConversation(id),
      });
    } else {
      settings.refresh();
    }
    if (page) settings.open(page);
    ctx.setTitle("RAST AI — Settings");
  }

  function closeSettings(): void {
    if (settingsHost.classList.contains("hidden")) return;
    settingsHost.classList.add("hidden");
    side.classList.remove("is-settings");
    main.classList.remove("hidden");
    syncPanel();
    updateTitle();
  }

  // ----------------------------------------------------------- actions
  /** Events heard per message: an answer to a request is older than an event that came while it ran. */
  const heard = new Map<number, number>();
  function hear(id: number): void {
    heard.set(id, (heard.get(id) ?? 0) + 1);
    if (heard.size > 2000) heard.delete(heard.keys().next().value as number);
  }
  function heardCount(id: number): number {
    return heard.get(id) ?? 0;
  }

  /** A new chat with the picker's agent or model and the draft's effort,
   * tools and space, opened here: its first message or subagent follows. */
  async function startChat(choice: NonNullable<typeof picker.value>): Promise<string> {
    const created = await ctx.api.post<{ conversation: Conversation }>("/api/ai/conversations", {
      ...choiceBody(choice),
      effort: draftEffort,
      allowedTools: draftAllowed,
      ...(draftSpace ? { groupId: draftSpace } : draftWorkspace ? { workspaceId: draftWorkspace } : {}),
    });
    const id = created.conversation.id;
    conversations = [created.conversation, ...conversations.filter((c) => c.id !== id)];
    current = { conversation: created.conversation, messages: [], seq: 0, readOnly: false, space: spaceById(created.conversation.groupId) };
    saveWindow();
    return id;
  }

  async function send(): Promise<void> {
    const text = input.value.trim();
    if (text === "/new") {
      input.value = "";
      autoGrow();
      openNew();
      return;
    }
    const files = attachments.ready();
    if ((!text && !files.length) || current?.readOnly || current?.conversation.running) return;
    if (attachments.busy()) {
      ctx.toast.warning("Files are still uploading; they send once they are ready.");
      return;
    }
    const choice = picker.value;
    if (!current && !choice) {
      ctx.toast.warning("Pick an agent or a model first.");
      return;
    }
    sendButton.disabled = true;
    try {
      const id = current?.conversation.id ?? (await startChat(choice!));
      markStarted(id);
      const sent = await ctx.api.post<{ conversation: Conversation; message: Message; reply: Message }>(
        `/api/ai/conversations/${encodeURIComponent(id)}/messages`,
        { text, files: files.filter((file) => file.source !== "rast").map((file) => file.id), paths: files.flatMap((file) => (file.source === "rast" && file.path ? [file.path] : [])) },
      );
      input.value = "";
      attachments.sent();
      autoGrow();
      // A quick reply (or a quick refusal) may have ended before this
      // answer came: what the events said is newer than its copy.
      const heardReply = heardCount(sent.reply.id) > 0;
      if (current?.conversation.id === id) {
        if (!heardCount(sent.message.id)) upsertMessage(current.messages, sent.message);
        if (!heardReply) {
          current.conversation = sent.conversation;
          upsertMessage(current.messages, sent.reply);
        }
      }
      if (!heardReply) upsertConversation(sent.conversation);
      renderAll(false);
      followLatest();
    } catch (error) {
      ctx.toast.error(errorMessage(error));
      if (error instanceof ApiError && (error.isRateLimited || error.isForbidden)) void loadOptions();
    } finally {
      sendButton.disabled = false;
      updateComposer();
    }
  }

  async function stop(): Promise<void> {
    if (!current) return;
    try {
      await ctx.api.post(`/api/ai/conversations/${encodeURIComponent(current.conversation.id)}/stop`);
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
  }

  /** A reply waiting to try again tries now. */
  async function retryNow(): Promise<void> {
    if (!current) return;
    markStarted(current.conversation.id);
    try {
      await ctx.api.post(`/api/ai/conversations/${encodeURIComponent(current.conversation.id)}/retry`);
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
  }

  /** The owner's answer to a tool request. */
  async function decide(call: ToolBlock, decision: "allow" | "deny" | "answer", always = false, answers?: Array<string | string[]>): Promise<void> {
    if (!current || current.readOnly) return;
    const id = current.conversation.id;
    const owner = current.messages.find((m) => m.content.some((b) => b.type === "tool" && b.id === call.id));
    const before = owner ? heardCount(owner.id) : 0;
    markStarted(id);
    try {
      const body = await ctx.api.post<{ message: Message; conversation: Conversation }>(
        `/api/ai/conversations/${encodeURIComponent(id)}/tools/${encodeURIComponent(call.id)}`,
        answers ? { decision, answers } : { decision, always },
      );
      if (current?.conversation.id !== id) return;
      // The tool and the next step may have run (and said so) before this answer came.
      if (heardCount(body.message.id) !== before) {
        updateComposer();
        return;
      }
      upsertMessage(current.messages, body.message);
      current.conversation = { ...current.conversation, ...body.conversation };
      if (body.conversation.running) current.seq = 0;
      upsertConversation(body.conversation);
      refreshMessage(body.message);
      updateComposer();
    } catch (error) {
      ctx.toast.error(errorMessage(error));
      if (error instanceof ApiError && error.isConflict) void openConversation(id, { quiet: true });
      else refreshCurrent();
    }
  }

  /** What runs without asking: this chat's, or the next new chat's. */
  async function setPermissions(tools: string[]): Promise<void> {
    // Commands as root without asking: say so once more.
    const allowed = current ? allowedIn(current.conversation) : draftAllowed;
    if (isAdmin && tools.includes("run_command") && !allowed.includes("run_command")) {
      const ok = await confirmDialog({
        title: "Allow everything",
        message: "The agent will run commands as root on this server without asking, in this chat and in your new chats until you pick another mode. You can still stop a reply, and every command shows in the chat.",
        confirmLabel: "Allow everything",
        danger: true,
        within: ctx.root,
      });
      if (!ok) return;
    }
    void saveDefaults({ allowedTools: tools });
    if (!current) {
      draftAllowed = tools;
      updateComposer();
      return;
    }
    await patchConversation({ allowedTools: tools });
  }

  /** New chats start with what the account picked last (kept on the
   * server, so every device does). */
  function applyDefaults(): void {
    const kept = options?.chatDefaults;
    if (!kept) return;
    draftEffort = EFFORTS.some((e) => e.id === kept.effort) ? (kept.effort as Effort) : "";
    draftAllowed = [...kept.allowedTools];
  }

  async function saveDefaults(change: Partial<ChatDefaults>): Promise<void> {
    try {
      const saved = await ctx.api.put<{ chatDefaults: ChatDefaults }>("/api/ai/chat-defaults", change);
      if (options) options.chatDefaults = saved.chatDefaults;
    } catch {
      // An older server keeps no defaults: this browser still keeps the effort.
    }
  }

  /** How hard the model thinks: this chat's, and new chats' from now on. */
  async function setEffort(effort: Effort): Promise<void> {
    writeLocal(EFFORT_KEY, effort);
    draftEffort = effort;
    void saveDefaults({ effort });
    if (!current) {
      updateComposer();
      return;
    }
    await patchConversation({ effort });
  }

  async function patchConversation(change: { allowedTools?: string[]; effort?: Effort }): Promise<void> {
    if (!current || current.readOnly) return;
    const id = current.conversation.id;
    try {
      const updated = await ctx.api.patch<{ conversation: Conversation }>(`/api/ai/conversations/${encodeURIComponent(id)}`, change);
      upsertConversation(updated.conversation);
      if (current?.conversation.id === id) current.conversation = { ...current.conversation, ...updated.conversation };
      updateComposer();
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
  }

  function refreshCurrent(): void {
    const reply = current?.messages[current.messages.length - 1];
    if (reply) refreshMessage(reply);
  }

  async function choose(choice: string): Promise<void> {
    writeChoice(choice);
    if (!current || current.readOnly) return;
    try {
      const body = choiceBody(choice);
      const patch = body.agentId ? { agentId: body.agentId } : { agentId: "", providerId: body.providerId, model: body.model };
      const updated = await ctx.api.patch<{ conversation: Conversation }>(
        `/api/ai/conversations/${encodeURIComponent(current.conversation.id)}`,
        patch,
      );
      current.conversation = updated.conversation;
      upsertConversation(updated.conversation);
    } catch (error) {
      ctx.toast.error(errorMessage(error));
      renderPicker();
    }
  }

  /** Keep a chat at the top of the list (or let it go back to its day). */
  async function pin(conversation: Conversation, pinned: boolean): Promise<void> {
    try {
      const updated = await ctx.api.patch<{ conversation: Conversation }>(
        `/api/ai/conversations/${encodeURIComponent(conversation.id)}`,
        { pinned },
      );
      upsertConversation(updated.conversation);
      if (current?.conversation.id === conversation.id) current.conversation = updated.conversation;
      renderList();
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
  }

  async function rename(conversation: Conversation): Promise<void> {
    const title = await promptDialog({
      title: "Rename chat",
      label: "Name",
      value: conversation.title,
      confirmLabel: "Rename",
      session: ctx.dialog("rename", { id: conversation.id }),
    });
    if (title === null) return;
    try {
      const updated = await ctx.api.patch<{ conversation: Conversation }>(
        `/api/ai/conversations/${encodeURIComponent(conversation.id)}`,
        { title: title.trim() },
      );
      upsertConversation(updated.conversation);
      if (current?.conversation.id === conversation.id) current.conversation = updated.conversation;
      renderList();
      updateTitle();
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
  }

  async function remove(conversation: Conversation): Promise<void> {
    const ok = await confirmDialog({
      title: "Delete chat",
      message: `Delete "${conversation.title || "New chat"}"? Its messages cannot be brought back.`,
      confirmLabel: "Delete",
      danger: true,
      session: ctx.dialog("delete", { id: conversation.id }),
    });
    if (!ok) return;
    try {
      await ctx.api.del(`/api/ai/conversations/${encodeURIComponent(conversation.id)}`);
      conversations = conversations.filter((c) => c.id !== conversation.id);
      olderChats = olderChats.filter((c) => c.id !== conversation.id);
      if (current?.conversation.id === conversation.id) openNew();
      else renderList();
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
  }

  async function copyChat(): Promise<void> {
    if (!current) return;
    const lines = current.messages.map((m) => {
      const calls = toolBlocks(m).map((call) => `[${TOOL_INFO[call.name]?.label ?? call.name}: ${toolArgument(call)} (${call.status})]`);
      const files = messageFiles(m).map((file) => `[${file.name}]`);
      return `${m.role === "user" ? (senderOf(m) ?? "You") : "Assistant"}:\n${[...files, messageText(m), ...calls].filter(Boolean).join("\n")}`;
    });
    if (await copyText(lines.join("\n\n"))) ctx.toast.success("Chat copied.");
  }

  ctx.onDialog("rename", (params) => {
    const id = (params as { id?: string } | null)?.id;
    const conversation = conversations.find((c) => c.id === id);
    if (conversation) void rename(conversation);
  });
  ctx.onDialog("delete", (params) => {
    const id = (params as { id?: string } | null)?.id;
    const conversation = conversations.find((c) => c.id === id);
    if (conversation) void remove(conversation);
  });

  function upsertConversation(conversation: Conversation): void {
    const index = conversations.findIndex((c) => c.id === conversation.id);
    // A new chat joins the list it belongs to: the account's own, or the
    // shown group's space.
    if (index < 0) {
      const group = conversation.groupId ?? null;
      if (group !== shownSpace) return;
      if (group === null && conversation.userId !== me) return;
    }
    if (index >= 0) conversations[index] = { ...conversations[index], ...conversation };
    else conversations.unshift(conversation);
    conversations.sort((a, b) => b.updatedAt - a.updatedAt);
    renderList();
  }

  // --------------------------------------------------------- rendering
  function renderAll(resetScroll: boolean): void {
    renderList();
    syncActivity();
    renderPicker();
    renderThread();
    updateTitle();
    updateComposer();
    if (resetScroll) followLatest();
  }

  /** Who answers for a picker value: name, the model behind it, picture. */
  function describe(choice: string): { name: string; detail: string; picture: (size: number) => HTMLElement } | null {
    const body = choiceBody(choice);
    if (body.agentId) {
      const agent = options?.agents.find((a) => a.id === body.agentId);
      const name = agent?.name ?? "Agent";
      return { name, detail: agent?.model ?? "", picture: (size) => agentAvatar(name, size) };
    }
    if (body.providerId) {
      const provider = options?.providers.find((p) => p.id === body.providerId);
      const kind = provider?.kind ?? "custom";
      return { name: body.model ?? "", detail: provider?.name ?? "", picture: (size) => providerMark(kind, size) };
    }
    return null;
  }

  function updateTitle(): void {
    const conversation = current?.conversation;
    titleEl.textContent = conversation ? conversation.title || "New chat" : "New chat";
    const who = describe(conversation ? choiceOf(conversation) : picker.value);
    headAvatar.replaceChildren(who ? who.picture(26) : agentAvatar("AI", 26));
    // The chat's tokens and what they are worth at API prices.
    const totals = current ? chatTotals(current.messages) : { tokens: 0, estimate: 0 };
    const spent = totals.tokens ? `${formatTokens(totals.tokens)} tokens${totals.estimate ? ` · ${formatEstimate(totals.estimate)}` : ""}` : "";
    subEl.textContent = who ? [who.name, who.detail, spent].filter(Boolean).join(" · ") : spent;
    subEl.title = spent ? `This chat so far: ${spent} (estimated at API prices)` : "";
    const space = current?.conversation.groupId ? (current.space ?? spaceById(current.conversation.groupId)) : null;
    ownerEl.classList.toggle("hidden", !current?.readOnly && !space);
    ownerEl.classList.toggle("is-group", !current?.readOnly && Boolean(space));
    ownerEl.textContent = current?.readOnly ? `${conversation?.owner ?? "?"}'s chat · read only` : space ? `${space.name} group` : "";
    menuButton.classList.toggle("hidden", !current || current.readOnly);
    if (settingsHost.classList.contains("hidden")) ctx.setTitle(conversation?.title ? `RAST AI — ${conversation.title}` : "RAST AI");
  }

  function renderList(): void {
    const query = search.value.trim().toLowerCase();
    const items = shownChats().filter((c) => {
      if (c.parentId) return false;
      if ((c.groupId ?? null) !== shownSpace) return false;
      if (!shownSpace && shownWorkspace && c.workspaceId !== shownWorkspace) return false;
      if (chatFilter === "pinned" && !c.pinnedAt) return false;
      if (
        chatFilter === "running" &&
        !c.running &&
        !c.waiting &&
        !(c.activeSubagents && c.activeSubagents > 0) &&
        !(c.activeJobs && c.activeJobs > 0)
      ) {
        return false;
      }
      return true;
    });
    list.replaceChildren();
    if (!items.length) {
      list.appendChild(
        h(
          "p",
          { class: "ai-list-empty small muted" },
          query
            ? "No chats match."
            : chatFilter === "all" && olderMore
              ? `Your chats of the last ${RECENT_DAYS} days show here. Search finds every chat.`
            : chatFilter === "running"
              ? "No active chats or background agents."
              : chatFilter === "pinned"
                ? "No pinned chats yet."
                : shownSpace
                  ? "No chats in this group yet. A chat started here is shared with every member."
                  : shownWorkspace
                    ? "No chats in this workspace yet."
                    : "No chats yet.",
        ),
      );
      const more = olderButton();
      if (more) list.appendChild(more);
      return;
    }
    for (const group of groupByDay(items)) {
      list.appendChild(h("div", { class: "ai-list-group" }, group.label));
      for (const item of group.items) {
        const active = current?.conversation.id === item.id;
        const subs = item.subagents ?? [];
        const hasSubs = subs.length > 0;
        const activeSubs = item.activeSubagents ?? subs.filter((s) => s.running).length;
        const activeJobs = item.activeJobs ?? 0;
        const anyBgRunning = activeSubs > 0 || activeJobs > 0;
        const isSubOpen = Boolean(current?.conversation.parentId === item.id);
        const expanded = expandedParents.has(item.id) || isSubOpen || activeSubs > 0;

        const badges: Array<HTMLElement | null> = [];
        if (hasSubs) {
          badges.push(
            h(
              "span",
              {
                class: activeSubs > 0 ? "ai-list-pill is-running" : "ai-list-pill",
                title: activeSubs > 0 ? `${activeSubs} of ${subs.length} subagents working` : `${subs.length} subagent${subs.length === 1 ? "" : "s"}`,
              },
              iconSvg("users", 11),
              String(subs.length),
            ),
          );
        }
        if (activeJobs > 0) {
          badges.push(
            h(
              "span",
              { class: "ai-list-pill is-running", title: `${activeJobs} background job${activeJobs === 1 ? "" : "s"} running` },
              iconSvg("terminal", 11),
              String(activeJobs),
            ),
          );
        }

        const expandBtn = hasSubs
          ? h(
              "button",
              {
                class: "ai-list-expand",
                type: "button",
                title: expanded ? "Hide subagents" : "Show subagents",
                ariaLabel: expanded ? "Hide subagents" : "Show subagents",
                onClick: (event) => {
                  event.stopPropagation();
                  if (expandedParents.has(item.id)) expandedParents.delete(item.id);
                  else expandedParents.add(item.id);
                  renderList();
                },
              },
              iconSvg(expanded ? "chevronDown" : "chevronRight", 11),
            )
          : null;

        const row = h(
          "div",
          {
            class: `ai-list-item${active ? " is-active" : ""}`,
            role: "button",
            tabIndex: 0,
            title: item.title || "New chat",
            onClick: () => {
              ctx.root.classList.remove("ai-side-open");
              void openConversation(item.id);
            },
            onKeyDown: (event: KeyboardEvent) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                ctx.root.classList.remove("ai-side-open");
                void openConversation(item.id);
              }
            },
            onContextMenu: (event) => {
              event.preventDefault();
              contextMenu(event.clientX, event.clientY, [
                item.pinnedAt
                  ? { label: "Unpin", icon: "unpin", onClick: () => void pin(item, false) }
                  : { label: "Pin to top", icon: "pin", onClick: () => void pin(item, true) },
                { label: "Rename", icon: "rename", onClick: () => void rename(item) },
                { label: "Delete", icon: "trash", danger: true, onClick: () => void remove(item) },
              ]);
            },
          },
          expandBtn,
          h("span", { class: "ai-list-title" }, item.title || "New chat"),
          ...badges,
          item.pinnedAt && !item.running && !item.waiting && !anyBgRunning
            ? h("span", { class: "ai-list-pin", title: "Pinned", ariaHidden: true }, iconSvg("pin", 12))
            : null,
          item.running || anyBgRunning
            ? h("span", { class: "ai-dot", title: item.running ? "Writing a reply" : "Subagents or background jobs running" })
            : item.waiting
              ? h("span", { class: "ai-dot is-waiting", title: "Waiting for your answer" })
              : null,
        );
        list.appendChild(row);

        if (hasSubs && expanded) {
          const subWrap = h("div", { class: "ai-list-subs" });
          for (const sub of subs) {
            const subActive = current?.conversation.id === sub.id;
            subWrap.appendChild(
              h(
                "button",
                {
                  class: `ai-list-sub${subActive ? " is-active" : ""}`,
                  type: "button",
                  title: sub.task ? `${sub.name}: ${sub.task}` : sub.name,
                  onClick: () => {
                    ctx.root.classList.remove("ai-side-open");
                    void openConversation(sub.id);
                  },
                },
                iconSvg("sparkle", 11),
                h("span", { class: "ai-list-title" }, sub.name || "Subagent"),
                sub.running
                  ? h("span", { class: "ai-dot", title: "Subagent running" })
                  : sub.waiting
                    ? h("span", { class: "ai-dot is-waiting", title: "Waiting for approval" })
                    : null,
              ),
            );
          }
          list.appendChild(subWrap);
        }
      }
    }
    const more = olderButton();
    if (more) list.appendChild(more);
  }

  function showWorkspace(id: string | null): void {
    shownWorkspace = id;
    writeLocal(WORKSPACE_KEY, id ?? "");
  }

  /** The workspace of the open chat, or of the new one. */
  function chatWorkspace(): string | null {
    return current ? (current.conversation.workspaceId ?? null) : draftWorkspace;
  }

  function drawWorkspace(): void {
    const space = spaceById(shownSpace);
    const shown = space ? null : workspaces.byId(shownWorkspace);
    wsSwitchIcon.replaceChildren(iconSvg(space ? "users" : shown ? (shown.place === "server" ? "terminal" : "folder") : "layers", 15));
    wsSwitchLabel.textContent = space?.name ?? shown?.name ?? "All chats";
    wsSwitch.title = space
      ? `${space.name} group: chats, memory and ${space.folder} shared by its members`
      : shown
        ? `Workspace: ${shown.name} (${placeText(shown)})`
        : "All chats";
    wsSwitch.classList.toggle("is-on", Boolean(space || shown));
    // A group's chat works in the group's folder.
    const chatSpace = current ? (current.conversation.groupId ? (current.space ?? spaceById(current.conversation.groupId)) : null) : spaceById(draftSpace);
    if (chatSpace) {
      wsChipLabel.textContent = chatSpace.name;
      wsChip.classList.add("is-on");
      wsChip.classList.remove("is-empty");
      wsChip.title = `Works in the ${chatSpace.name} group's folder: ${chatSpace.folder}`;
      wsChip.classList.toggle("hidden", Boolean(current?.readOnly));
      return;
    }
    const chat = workspaces.byId(chatWorkspace());
    wsChipLabel.textContent = chat?.name ?? "";
    wsChip.classList.toggle("is-on", Boolean(chat));
    wsChip.classList.toggle("is-empty", !chat);
    wsChip.title = chat ? `Works in ${chat.name}: ${placeText(chat)}` : "Choose a folder for this chat to focus on";
    wsChip.classList.toggle("hidden", Boolean(current?.readOnly));
  }

  async function setChatWorkspace(id: string | null): Promise<void> {
    if (!current) {
      draftWorkspace = id;
      drawWorkspace();
      return;
    }
    const chat = current.conversation;
    if ((chat.workspaceId ?? null) === id) return;
    try {
      const res = await ctx.api.patch<{ conversation: Conversation }>(`/api/ai/conversations/${encodeURIComponent(chat.id)}`, { workspaceId: id ?? "" });
      if (current?.conversation.id === chat.id) current.conversation = { ...current.conversation, ...res.conversation };
      upsertConversation(res.conversation);
      drawWorkspace();
      renderList();
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
  }

  function renderPicker(): void {
    picker.replaceChildren();
    const agents = options?.agents ?? [];
    const providers = (options?.providers ?? []).filter((p) => p.models.length);
    const wanted = current ? choiceOf(current.conversation) : readChoice();
    const values: string[] = [];
    if (agents.length) {
      const group = h("optgroup", {});
      group.label = "Agents";
      for (const agent of agents) {
        const value = `agent:${agent.id}`;
        values.push(value);
        group.appendChild(h("option", { value }, agent.name));
      }
      picker.appendChild(group);
    }
    for (const provider of providers) {
      const group = h("optgroup", {});
      group.label = provider.name;
      for (const model of provider.models) {
        const value = `model:${provider.id}|${model}`;
        values.push(value);
        group.appendChild(h("option", { value }, model));
      }
      picker.appendChild(group);
    }
    // A conversation's own choice that is no longer offered stays visible.
    if (wanted && !values.includes(wanted) && current) {
      const label = current.conversation.agentId ? "Agent no longer available" : current.conversation.model || "Unknown model";
      picker.prepend(h("option", { value: wanted }, label));
      values.unshift(wanted);
    }
    picker.value = values.includes(wanted) ? wanted : (values[0] ?? "");
    picker.disabled = !values.length || Boolean(current?.readOnly);
    drawPickFace();
  }

  function drawPickFace(): void {
    modelMenu.update();
    usage.update();
    if (!current) syncActivity();
  }

  /** The provider and model that answer in this chat (or would, in a new one). */
  function answering(): { providerId: string | null; model: string } {
    const body = choiceBody(current ? choiceOf(current.conversation) : picker.value);
    if (body.agentId) {
      const agent = options?.agents.find((a) => a.id === body.agentId);
      return { providerId: agent?.providerId ?? null, model: agent?.model ?? "" };
    }
    return { providerId: body.providerId ?? null, model: body.model ?? "" };
  }

  function renderAllowance(): void {
    const allowance = options?.allowance;
    const textValue = allowance ? allowanceText(allowance) : null;
    allowanceEl.classList.toggle("hidden", !textValue);
    if (!allowance || !textValue) return;
    const used = allowanceUsed(allowance) ?? 0;
    allowanceEl.replaceChildren(
      h("div", { class: "ai-allowance-bar" }, h("span", { style: `width:${Math.round(used * 100)}%` })),
      h("span", { class: "small muted" }, textValue),
    );
    allowanceEl.classList.toggle("is-full", used >= 1);
  }

  function updateComposer(): void {
    const running = Boolean(current?.conversation.running);
    const readOnly = Boolean(current?.readOnly);
    composer.classList.toggle("hidden", readOnly || !options?.configured);
    sendButton.replaceChildren(iconSvg(running ? "stop" : "arrowUp", 17));
    sendButton.title = running ? "Stop" : "Send (Enter)";
    sendButton.setAttribute("aria-label", running ? "Stop" : "Send");
    sendButton.classList.toggle("is-stop", running);
    sendButton.disabled = !running && ((!input.value.trim() && !attachments.ready().length) || !picker.value);
    const allowed = current ? allowedIn(current.conversation) : draftAllowed;
    const mode = permissionMode(allowed);
    guardLabel.textContent = mode?.short ?? "Some allowed";
    guard.classList.toggle("is-on", mode?.id !== "ask");
    modelMenu.update();
    usage.update();
    drawWorkspace();
    const allowance = options?.allowance;
    const waiting = !running && current?.messages[current.messages.length - 1]?.status === "waiting";
    input.placeholder = waiting ? "Or write something else" : "Message, or / for commands";
    composerNote.textContent =
      allowance && allowanceUsed(allowance) === 1
        ? "You have used your AI allowance for now."
        : waiting
          ? current && askerOf(current) !== me
            ? `The agent is waiting for ${waitingFor()} to answer above. Writing a message instead skips that request.`
            : "The agent is waiting for your answer above. Writing a message instead skips its request."
          : "";
  }

  const bodies = new Map<number, { el: HTMLElement; frame: number }>();
  const allowanceRefresh = debounceTask(() => void loadOptions(), 400);
  const quotaRefresh = debounceTask(() => void usage.refresh(), 1500);

  function renderThread(): void {
    thread.replaceChildren();
    bodies.clear();
    if (!options) return;
    if (!current) {
      thread.appendChild(welcome());
      return;
    }
    if (!current.messages.length) {
      thread.appendChild(welcome());
    }
    for (const message of current.messages) thread.appendChild(messageEl(message));
  }

  function welcome(): HTMLElement {
    if (!options?.configured) {
      return h(
        "div",
        { class: "ai-welcome" },
        h("div", { class: "ai-welcome-icon" }, iconSvg("activity", 28)),
        h("p", { class: "ai-welcome-title" }, "No AI models yet"),
        h(
          "p",
          { class: "small muted" },
          isAdmin ? "Add a model provider to start chatting." : "An administrator has not set up AI models yet.",
        ),
        isAdmin
          ? h("button", { class: "btn btn-primary btn-sm", type: "button", onClick: () => openSettings() }, "Add a provider")
          : null,
      );
    }
    if (!picker.value) {
      return h(
        "div",
        { class: "ai-welcome" },
        h("p", { class: "ai-welcome-title" }, "No models for this account"),
        h("p", { class: "small muted" }, "Ask an administrator to let your account use an AI model."),
      );
    }
    const agents = options.agents;
    const who = describe(picker.value);
    const user = ctx.store.get().user;
    const first = (user?.displayName || user?.username || "").trim().split(/\s+/)[0] ?? "";
    const hour = new Date().getHours();
    const greeting = hour < 5 ? "Working late" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
    const agent = agents.find((a) => `agent:${a.id}` === picker.value);
    const suggestions: Array<[string, string, string]> = [
      ["folder", "What's in my home folder?", "List what is in my home folder and tell me what takes the most space."],
      ["edit", "Write a note", "Write a short note to notes.md with a checklist for today."],
      isAdmin
        ? ["terminal", "Check the server", "How is the server doing? Check disk space, memory and uptime."]
        : ["search", "Find a file", "Find the files in my folders whose name mentions \"invoice\"."],
      ["external", "Read a web page", "Summarize this page for me: https://"],
    ];
    // Sandbox Studio, for accounts that may open it: an app, or a site
    // deployed at /app/<name> (the agent asks what it needs first).
    if (ctx.desktop.apps().some((app) => app.id === "studio")) {
      suggestions.push(
        [
          "studio",
          "Build an app with Studio",
          "Build me an app in Sandbox Studio: write its files in a new folder under /projects, create a Studio project for that folder and start its preview. The app: ",
        ],
        [
          "upload",
          "Build and deploy a site",
          "Build a website and deploy it: ask me first what you need (its name and address, style, sections), write its files in a new folder under /projects, create a Sandbox Studio project for it, deploy it to /app/<name> and give me its address. The site: ",
        ],
      );
    }
    const orb = h("div", { class: "ai-orb" }, who ? who.picture(60) : agentAvatar("AI", 60));
    return h(
      "div",
      { class: "ai-welcome" },
      orb,
      h("p", { class: "ai-welcome-title" }, first ? `${greeting}, ${first}` : greeting),
      h(
        "p",
        { class: "ai-welcome-sub muted" },
        agent?.description || (who ? `${who.name} is ready. It asks you before it touches your files, runs a command or opens the web.` : ""),
      ),
      agents.length > 1
        ? h(
            "div",
            { class: "ai-agent-chips" },
            ...agents.map((a) =>
              h(
                "button",
                {
                  class: `ai-chip${picker.value === `agent:${a.id}` ? " is-active" : ""}`,
                  type: "button",
                  title: a.description || a.name,
                  onClick: () => {
                    picker.value = `agent:${a.id}`;
                    writeChoice(picker.value);
                    drawPickFace();
                    updateTitle();
                    renderThread();
                    input.focus();
                  },
                },
                agentAvatar(a.name, 18),
                h("span", {}, a.name),
              ),
            ),
          )
        : null,
      h(
        "div",
        { class: "ai-ideas" },
        ...suggestions.map(([icon, label, prompt]) =>
          h(
            "button",
            {
              class: "ai-idea",
              type: "button",
              onClick: () => {
                input.value = prompt;
                autoGrow();
                updateComposer();
                input.focus();
                input.setSelectionRange(prompt.length, prompt.length);
              },
            },
            h("span", { class: "ai-idea-icon" }, iconSvg(icon, 15)),
            h("span", { class: "ai-idea-label" }, label),
          ),
        ),
      ),
    );
  }

  /** A sent message's words; the command it started with as a chip. */
  function userBubble(message: Message, text: string): HTMLElement {
    const command = message.content.find((b): b is CommandBlock => b.type === "command");
    const lead = command ? `/${command.name}` : "";
    if (!lead || !text.toLowerCase().startsWith(lead)) return h("div", { class: "ai-bubble" }, text);
    return h("div", { class: "ai-bubble" }, h("span", { class: "ai-cmd" }, lead), text.slice(lead.length));
  }

  /** What runs without asking for you in a chat: in a group's chat, your
   * own choice (each member keeps theirs, for the replies to them). */
  function allowedIn(chat: Conversation): string[] {
    if (chat.groupId) return chat.memberTools?.[String(me)] ?? [];
    return chat.allowedTools ?? [];
  }

  /** Whether the open (or new) chat is a group's: it keeps the group's folder. */
  function groupChat(): boolean {
    return Boolean(current ? current.conversation.groupId : draftSpace);
  }

  /** Who sent a person's message (in a group's chat; null: you). */
  function senderOf(message: Message): string | null {
    if (!current?.conversation.groupId) return null;
    const id = message.userId ?? current.conversation.userId;
    return id === me ? null : memberName(id);
  }

  /** Who the open chat's last reply runs as (its last sender). */
  function askerOf(detail: ConversationDetail): number {
    const asked = [...detail.messages].reverse().find((m) => m.role === "user");
    return asked?.userId ?? detail.conversation.userId;
  }

  let membersFor = "";
  function memberName(id: number): string {
    const member = current?.members?.find((m) => m.id === id);
    if (member) return member.displayName || member.username;
    // Someone the page has yet to hear of: read the chat's members again.
    const chat = current?.conversation.id ?? "";
    if (chat && membersFor !== chat) {
      membersFor = chat;
      void ctx.api
        .get<ConversationDetail>(`/api/ai/conversations/${encodeURIComponent(chat)}`)
        .then((detail) => {
          if (current?.conversation.id !== chat) return;
          current.members = detail.members;
          current.space = detail.space;
          renderThread();
          updateComposer();
        })
        .catch(() => undefined);
    }
    return "A member";
  }

  /** Background news RAST AI went on with by itself: one line that opens
   * to the details. */
  function noticeEl(message: Message, lines: string[]): HTMLElement {
    const head = lines.length === 1 ? lines[0]! : `${lines.length} background jobs ended`;
    return h(
      "div",
      { class: "ai-msg ai-msg-notice", dataset: { id: String(message.id) } },
      h(
        "details",
        { class: "ai-notice" },
        h("summary", { class: "small muted" }, iconSvg("activity", 13), h("span", {}, head.length > 140 ? `${head.slice(0, 139)}…` : head)),
        h("ul", { class: "small muted" }, ...lines.map((line) => h("li", {}, line))),
      ),
    );
  }

  function messageEl(message: Message): HTMLElement {
    const notice = noticeLines(message);
    if (notice) return noticeEl(message, notice);
    if (message.role === "user") {
      const text = messageText(message);
      const sender = senderOf(message);
      return h(
        "div",
        { class: `ai-msg ai-msg-user${sender ? " is-other" : ""}`, dataset: { id: String(message.id) } },
        h(
          "div",
          { class: "ai-user-stack" },
          sender ? h("span", { class: "ai-msg-sender small muted" }, sender) : null,
          sentFiles(messageFiles(message)),
          text ? userBubble(message, text) : null,
        ),
        h(
          "div",
          { class: text ? "ai-msg-tools" : "ai-msg-tools hidden" },
          h(
            "button",
            {
              class: "btn btn-ghost btn-icon btn-sm",
              type: "button",
              title: "Copy",
              ariaLabel: "Copy",
              onClick: () => void copyText(text).then((ok) => ok && ctx.toast.success("Copied.")),
            },
            iconSvg("copy", 13),
          ),
        ),
      );
    }
    const body = h("div", { class: "ai-reply" });
    const who = current ? describe(choiceOf(current.conversation)) : null;
    const name = who?.name || message.model || "Assistant";
    const wrap = h(
      "div",
      { class: "ai-msg ai-msg-assistant", dataset: { id: String(message.id) } },
      h("div", { class: "ai-who" }, who ? who.picture(22) : agentAvatar(name, 22), h("span", { class: "ai-who-name" }, name)),
      body,
    );
    bodies.set(message.id, { el: body, frame: 0 });
    fillReply(body, message);
    return wrap;
  }

  /** Parts of a reply already shown, by block: kept while unchanged, so a
   * streaming reply redraws only what grew (and a selection in an earlier
   * part survives). */
  const shownParts = new WeakMap<HTMLElement, Map<number, { sig: string; el: HTMLElement }>>();
  /** A reply's folded runs of calls, by their first call. */
  const shownGroups = new WeakMap<HTMLElement, Map<string, StepGroup>>();
  interface StepGroup {
    el: HTMLDetailsElement;
    head: HTMLElement;
    list: HTMLElement;
    sig: string;
  }
  /** Calls in a row, nothing said between them, from this many on, fold
   * into one line that opens to them. */
  const FOLD_STEPS = 3;
  const STEP_WORDS: Record<string, [string, string, string]> = {
    run_command: ["Ran", "a command", "commands"],
    start_background: ["Started", "a background process", "background processes"],
    read_file: ["Read", "a file", "files"],
    read_server_file: ["Read", "a server file", "server files"],
    write_file: ["Wrote", "a file", "files"],
    create_folder: ["Made", "a folder", "folders"],
    list_files: ["Listed", "a folder", "folders"],
    list_server_files: ["Listed", "a server folder", "server folders"],
    search_files: ["Searched", "files", "files"],
    web_search: ["Searched", "the web", "the web"],
    fetch_url: ["Opened", "a page", "pages"],
    browser: ["Took", "a browser step", "browser steps"],
    use_app: ["Worked", "in an app", "in apps"],
    search_chats: ["Searched", "earlier chats", "earlier chats"],
    read_chat: ["Read", "an earlier chat", "earlier chats"],
    memory: ["Updated", "memory", "memory"],
    github: ["Read", "GitHub", "GitHub"],
    github_change: ["Made", "a change on GitHub", "changes on GitHub"],
    github_clone: ["Copied", "a repository", "repositories"],
    github_commit: ["Made", "a commit", "commits"],
    skill: ["Used", "a skill", "skills"],
    manage_skill: ["Saved", "a skill", "skills"],
    manage_agent: ["Saved", "an agent", "agents"],
  };

  /** "Ran 3 commands, read a file and 2 more steps". */
  function stepsSummary(names: string[]): string {
    const counts = new Map<string, number>();
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
    const phrases: string[] = [];
    let rest = 0;
    for (const [name, n] of counts) {
      const words = STEP_WORDS[name];
      if (!words || phrases.length === 3) {
        rest += n;
        continue;
      }
      const [verb, one, many] = words;
      const what = n === 1 ? one : many === one ? many : `${n} ${many}`;
      phrases.push(`${phrases.length ? verb.toLowerCase() : verb} ${what}`);
    }
    if (rest) phrases.push(phrases.length ? `${rest} more step${rest === 1 ? "" : "s"}` : `${rest} step${rest === 1 ? "" : "s"}`);
    return phrases.length > 1 ? `${phrases.slice(0, -1).join(", ")} and ${phrases[phrases.length - 1]}` : (phrases[0] ?? "");
  }

  /** Fold each run of FOLD_STEPS or more one-line calls into a group. */
  function foldSteps(body: HTMLElement, parts: HTMLElement[], opened: Map<string, boolean>): HTMLElement[] {
    const before = shownGroups.get(body) ?? new Map<string, StepGroup>();
    const now = new Map<string, StepGroup>();
    const out: HTMLElement[] = [];
    for (let i = 0; i < parts.length; ) {
      if (!parts[i]!.classList.contains("ai-step")) {
        out.push(parts[i]!);
        i += 1;
        continue;
      }
      let j = i;
      while (j < parts.length && parts[j]!.classList.contains("ai-step")) j += 1;
      const run = parts.slice(i, j);
      i = j;
      if (run.length < FOLD_STEPS) {
        out.push(...run);
        continue;
      }
      const first = run[0]!.dataset.call ?? String(i);
      const key = `steps:${first}`;
      const group =
        before.get(first) ??
        (() => {
          const el = h("details", { class: "ai-steps", dataset: { key } }) as HTMLDetailsElement;
          const head = h("summary", { class: "ai-step-head ai-steps-head" });
          const list = h("div", { class: "ai-steps-list" });
          el.append(head, list);
          return { el, head, list, sig: "" };
        })();
      group.el.open = opened.get(key) ?? group.el.open;
      const names = run.map((step) => step.dataset.name ?? "");
      const failed = run.filter((step) => step.classList.contains("is-error")).length;
      const working = run.some((step) => step.classList.contains("is-running") || step.classList.contains("is-allowed"));
      const sig = `${run.map((step) => step.className).join("|")}`;
      if (group.sig !== sig) {
        group.sig = sig;
        const [icon, tone] = working ? ["refresh", "is-running"] : failed ? ["warning", "is-error"] : ["check", "is-done"];
        group.el.className = `ai-steps ${tone}`;
        // While it works: the step it is on.
        const on = working ? [...run].reverse().find((step) => step.classList.contains("is-running") || step.classList.contains("is-allowed")) : undefined;
        const onNow = on ? `${on.querySelector(".ai-step-label")?.textContent ?? ""} · ${on.querySelector(".ai-step-arg")?.textContent ?? ""}` : "";
        group.head.replaceChildren(
          h("span", { class: "ai-step-icon" }, iconSvg("list", 13)),
          h("span", { class: "ai-step-label" }, stepsSummary(names)),
          h("span", { class: "ai-step-arg", title: onNow }, onNow),
          h("span", { class: "ai-step-state", title: failed ? `${failed} failed` : working ? "Working" : "Done" }, iconSvg(icon, 12), failed ? h("span", {}, `${failed} failed`) : null),
          h("span", { class: "ai-step-chev", ariaHidden: true }, iconSvg("chevronRight", 12)),
        );
      }
      const same = group.list.children.length === run.length && run.every((step, n) => group.list.children[n] === step);
      if (!same) group.list.replaceChildren(...run);
      now.set(first, group);
      out.push(group.el);
    }
    shownGroups.set(body, now);
    return out;
  }

  function fillReply(body: HTMLElement, message: Message): void {
    const text = messageText(message);
    const streaming = message.status === "streaming";
    const before = shownParts.get(body) ?? new Map<number, { sig: string; el: HTMLElement }>();
    const now = new Map<number, { sig: string; el: HTMLElement }>();
    const reuse = (index: number, sig: string, make: () => HTMLElement): HTMLElement => {
      const old = before.get(index);
      const el = old && old.sig === sig ? old.el : make();
      now.set(index, { sig, el });
      return el;
    };
    // Opened sections stay open while the reply changes.
    const opened = new Map<string, boolean>();
    for (const details of body.querySelectorAll<HTMLDetailsElement>("details[data-key]")) {
      opened.set(details.dataset.key ?? "", details.open);
    }
    const parts: HTMLElement[] = [];
    const blocks: ContentBlock[] = message.content;
    const last = blocks.length - 1;
    blocks.forEach((block, index) => {
      const live = streaming && index === last;
      const sig = `${live}|${message.status}|${current?.readOnly ?? false}|${JSON.stringify(block)}`;
      if (block.type === "reasoning") {
        if (!block.text) return;
        const key = `reasoning:${index}`;
        parts.push(
          reuse(index, sig, () => {
            const details = h("details", { class: "ai-thinking", dataset: { key } });
            details.open = opened.get(key) ?? live;
            details.classList.toggle("is-live", live);
            details.append(
              h(
                "summary",
                {},
                iconSvg("sparkle", 13),
                h("span", { class: "ai-thinking-label" }, live ? "Thinking…" : "Thought it through"),
                live ? elapsedSince(message.createdAt) : null,
              ),
              h("div", { class: "ai-thinking-text" }, block.text),
            );
            return details;
          }),
        );
      } else if (block.type === "text") {
        if (!block.text) return;
        parts.push(
          reuse(index, sig, () => {
            const md = h("div", { class: "ai-md" });
            renderMarkdown(md, block.text, {
              onCopy: (code) => void copyText(code).then((ok) => ok && ctx.toast.success("Code copied.")),
            });
            if (live) caretInto(md);
            return md;
          }),
        );
      } else if (block.type === "tool" && block.name === "artifact") {
        parts.push(
          reuse(index, sig, () =>
            artifactCard(block, current ? (chatArtifacts(current.messages).find((a) => a.callId === block.id) ?? null) : null, (callId) => openArtifact(callId)),
          ),
        );
      } else if (block.type === "tool" && block.name === "ask") {
        parts.push(
          reuse(index, sig, () => {
            const waiting = message.status === "waiting" && block.status === "pending";
            const mine = current !== null && !current.readOnly && askerOf(current) === me;
            return askCard(block, {
              canAnswer: waiting && mine,
              waitingFor: waiting && !mine ? waitingFor() : null,
              onAnswer: (answers) => void decide(block, "answer", false, answers),
              onSkip: () => void decide(block, "deny"),
            });
          }),
        );
      } else if (block.type === "tool") {
        parts.push(reuse(index, sig, () => toolCard(message, block, opened)));
      }
    });
    // The files it wrote: once the reply ends, highlight the main file
    // and tuck any others behind a collapsed toggle.
    const picked = pickWrittenFiles(message, writtenFiles(message));
    if (picked) {
      parts.push(
        reuse(-4, `files|${picked.main}\n${picked.rest.join("\n")}`, () => fileCards(picked.main, picked.rest, opened)),
      );
    }
    // Waiting to try again: the try, a countdown and what failed.
    const retry = streaming ? message.retry : null;
    if (retry) {
      parts.push(reuse(-1, `retry|${retry.attempt}|${retry.inMs}|${retry.error}`, () => retryBanner(retry)));
    }
    // While it is written: what it is doing, and for how long.
    const activity = retry ? null : replyActivity(message);
    if (activity) {
      parts.push(
        reuse(-1, `working|${activity}|${message.createdAt}`, () =>
          h(
            "div",
            { class: "ai-working", role: "status" },
            h("span", { class: "ai-working-dots", ariaHidden: true }, h("span", {}), h("span", {}), h("span", {})),
            h("span", { class: "ai-working-label" }, activity),
            elapsedSince(message.createdAt),
          ),
        ),
      );
    }
    if (message.status === "error") {
      const error = message.error || "The reply failed.";
      parts.push(reuse(-2, error, () => h("div", { class: "ai-error", role: "alert" }, iconSvg("warning", 14), h("span", {}, error))));
    }
    if (!streaming && message.status !== "waiting") {
      const meta: string[] = [];
      if (message.model) meta.push(message.model);
      if (message.status === "stopped") meta.push("stopped");
      if (message.inputTokens || message.outputTokens) meta.push(`${formatTokens(message.inputTokens + message.outputTokens)} tokens`);
      if (message.estimatedCost) meta.push(formatEstimate(message.estimatedCost));
      if (message.finishedAt && message.createdAt && message.finishedAt >= message.createdAt) meta.push(formatElapsed(message.finishedAt - message.createdAt));
      parts.push(
        reuse(-3, `${meta.join("|")}|${text}`, () =>
          h(
            "div",
            { class: "ai-msg-tools" },
            text
              ? h(
                  "button",
                  {
                    class: "btn btn-ghost btn-icon btn-sm",
                    type: "button",
                    title: "Copy",
                    ariaLabel: "Copy",
                    onClick: () => void copyText(text).then((ok) => ok && ctx.toast.success("Copied.")),
                  },
                  iconSvg("copy", 13),
                )
              : null,
            h("span", { class: "ai-meta small faint" }, meta.join(" · ")),
          ),
        ),
      );
    }
    // What to send next: under the latest finished reply (CSS hides it
    // once another message follows).
    const next = message.status === "done" && !current?.readOnly ? nextPrompts(message) : [];
    if (next.length) parts.push(reuse(-5, `next|${next.join("\n")}`, () => nextEl(next)));
    shownParts.set(body, now);
    const shown = foldSteps(body, parts, opened);
    // Only what changed is put in again.
    const same = shown.length === body.children.length && shown.every((part, i) => body.children[i] === part);
    if (!same) body.replaceChildren(...shown);
  }

  /** Suggested prompts: a click sends one (or, with a draft in the box,
   * adds it there). */
  function nextEl(items: string[]): HTMLElement {
    return h(
      "div",
      { class: "ai-next", role: "group", ariaLabel: "Ask next" },
      ...items.map((item) =>
        h(
          "button",
          {
            class: "ai-next-item",
            type: "button",
            title: item,
            onClick: () => {
              if (current?.conversation.running) return;
              const draft = input.value.trim();
              input.value = draft ? `${draft}\n${item}` : item;
              autoGrow();
              updateComposer();
              if (draft) input.focus();
              else void send();
            },
          },
          iconSvg("arrowRight", 13),
          h("span", {}, item),
        ),
      ),
    );
  }

  /** Delete a skill or agent RAST AI saved in the chat (asked first). */
  async function deleteSaved(saved: { kind: "skill" | "agent"; id: string; name: string }): Promise<void> {
    const ok = await confirmDialog({
      within: ctx.root,
      title: `Delete ${saved.kind}`,
      message: `Delete "${saved.name}" for every account?`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    try {
      await ctx.api.del(`/api/ai/${saved.kind === "skill" ? "skills" : "agents"}/${saved.id}`);
      ctx.toast.success(`Deleted "${saved.name}".`);
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
  }

  /** What a call offers next to its name: open the app, the subagent's
   * chat, the processes, the file. */
  function toolActions(block: ToolBlock): Array<HTMLElement | null> {
    const saved = savedItem(block);
    return [
        saved
          ? h(
              "button",
              {
                class: "btn btn-ghost btn-sm ai-tool-view",
                type: "button",
                title: `Open in Settings → ${saved.kind === "skill" ? "Skills" : "Agents"}`,
                onClick: () => openSettings(saved.kind === "skill" ? "skills" : "agents"),
              },
              iconSvg("external", 13),
              h("span", {}, "Open"),
            )
          : null,
        saved
          ? h(
              "button",
              {
                class: "btn btn-ghost btn-sm ai-tool-view",
                type: "button",
                title: `Delete this ${saved.kind}`,
                onClick: () => void deleteSaved(saved),
              },
              iconSvg("trash", 13),
              h("span", {}, "Delete"),
            )
          : null,
        block.name === "open_app" && block.status === "done"
          ? h(
              "button",
              { class: "btn btn-ghost btn-sm ai-tool-view", type: "button", title: "Open the app again", onClick: () => openAppFrom(block) },
              iconSvg("external", 13),
              h("span", {}, "Open"),
            )
          : null,
        block.name === "spawn_agent" && block.status === "done" && block.output
          ? (() => {
              try {
                const parsed = JSON.parse(block.output) as { conversationId?: string; id?: string };
                const targetId = parsed.conversationId || parsed.id;
                if (!targetId) return null;
                return h(
                  "button",
                  {
                    class: "btn btn-ghost btn-sm ai-tool-view",
                    type: "button",
                    title: "Open subagent chat & artifacts",
                    onClick: () => void openConversation(targetId),
                  },
                  iconSvg("external", 13),
                  h("span", {}, "Open chat"),
                );
              } catch {
                return null;
              }
            })()
          : null,
        (block.name === "start_background" || (block.name === "run_command" && typeof block.input === "object" && block.input && (block.input as { background?: unknown }).background === true)) && block.status === "done"
          ? h(
              "button",
              {
                class: "btn btn-ghost btn-sm ai-tool-view",
                type: "button",
                title: "Inspect background processes",
                onClick: () => openActivityPanel(),
              },
              iconSvg("activity", 13),
              h("span", {}, "Processes"),
            )
          : null,
        block.name === "use_app" && (block.status === "done" || block.status === "running") && (!block.server || block.document)
          ? h(
              "button",
              {
                class: "btn btn-ghost btn-sm ai-tool-view",
                type: "button",
                title: block.server && block.place !== "desk" ? `Open ${block.document} as last saved` : "Show the app",
                onClick: () => showApp(block),
              },
              iconSvg("external", 13),
              h("span", {}, block.server && block.place !== "desk" ? "Open" : "Show"),
            )
          : null,
        viewable(block)
          ? h(
              "a",
              {
                class: "btn btn-ghost btn-sm ai-tool-view ai-view-link",
                href: "#",
                title: "Open beside the chat",
                dataset: { viewPath: String((block.input as { path?: unknown }).path) },
              },
              iconSvg("eye", 13),
              h("span", {}, "View"),
            )
          : null,
    ];
  }

  /** A call: a card while it waits for an answer (what exactly would run,
   * Allow / Deny), else one line that opens to what ran and what came back. */
  function toolCard(message: Message, block: ToolBlock, opened: Map<string, boolean>): HTMLElement {
    const waiting = message.status === "waiting" && block.status === "pending";
    return waiting || block.status === "pending" ? waitingCard(message, block, opened) : toolStep(block, opened);
  }

  function toolStep(block: ToolBlock, opened: Map<string, boolean>): HTMLElement {
    const info = TOOL_INFO[block.name];
    const arg = toolArgument(block, appName);
    const input = (typeof block.input === "object" && block.input ? block.input : {}) as Record<string, unknown>;
    const state: Record<string, [string, string]> = {
      allowed: ["refresh", "Running"],
      running: ["refresh", "Running"],
      done: ["check", ""],
      error: ["warning", "Failed"],
      denied: ["close", "Not allowed"],
      skipped: ["close", "Not run"],
    };
    const [icon, label] = state[block.status] ?? ["info", block.status];

    // What opens under the line: the command and its output as a terminal
    // shows them, a written file's content, the result, a picture.
    const inside: HTMLElement[] = [];
    const command = typeof input.command === "string" ? input.command : "";
    if ((block.name === "run_command" || block.name === "start_background") && command) {
      const out = block.status === "done" && block.output ? `\n${block.output}` : "";
      // The line shows a short command whole: only what it printed opens.
      if (out || command.length > 60 || command.includes("\n")) {
        inside.push(h("pre", { class: "ai-tool-code ai-step-term" }, h("span", { class: "ai-step-prompt" }, `$ ${command}`), out));
      }
    } else {
      if (block.name === "write_file" && typeof input.content === "string") {
        const size = new TextEncoder().encode(input.content).length;
        inside.push(h("div", { class: "ai-step-caption small faint" }, `${size.toLocaleString()} bytes written`), h("pre", { class: "ai-tool-code" }, input.content));
      } else if (block.status === "done" && block.output) {
        inside.push(h("pre", { class: "ai-tool-code" }, block.output));
      }
    }
    if (block.status === "error" && block.error) inside.push(h("p", { class: "ai-tool-error small" }, block.error));
    if (block.image) {
      inside.push(
        h(
          "a",
          { class: "ai-tool-shot", href: fileUrl(block.image.id), target: "_blank", rel: "noopener", title: "Open the screenshot" },
          picture(fileUrl(block.image.id), block.name === "use_app" ? `The window: ${arg}` : `The page after: ${arg}`),
        ),
      );
    }
    if (block.outputCut) inside.push(h("p", { class: "ai-tool-note small muted" }, "Shortened while the reply runs: open the chat again for all of it."));

    const key = `step:${block.id}`;
    const step = h("details", { class: `ai-step is-${block.status}`, dataset: { key, call: block.id, name: block.name } }) as HTMLDetailsElement;
    // A failure shows why at once; the rest open on a click.
    step.open = inside.length > 0 && (opened.get(key) ?? block.status === "error");
    const head = h(
      "summary",
      { class: inside.length ? "ai-step-head" : "ai-step-head is-plain", title: block.status === "error" && block.error ? block.error : undefined },
      h("span", { class: "ai-step-icon" }, iconSvg(info?.icon ?? "apps", 13)),
      h("span", { class: "ai-step-label" }, info?.label ?? block.name),
      h("span", { class: "ai-step-arg", title: arg }, arg),
      ...toolActions(block),
      h("span", { class: "ai-step-state", title: label || "Done" }, iconSvg(icon, 12), label ? h("span", {}, label) : null),
      inside.length ? h("span", { class: "ai-step-chev", ariaHidden: true }, iconSvg("chevronRight", 12)) : null,
    );
    // Its buttons act; they leave the line as it is.
    head.addEventListener("click", (event) => {
      if (!inside.length || (event.target as Element).closest("button, a")) event.preventDefault();
    });
    step.append(head);
    if (inside.length) step.append(h("div", { class: "ai-step-body" }, ...inside));
    return step;
  }

  /** Who answers the open chat's waiting requests: its owner, or in a group's chat the member who asked. */
  function waitingFor(): string {
    if (!current) return "the owner";
    if (current.readOnly) return current.conversation.owner ?? "the owner";
    const asker = askerOf(current);
    return asker === me ? "you" : memberName(asker);
  }

  function waitingCard(message: Message, block: ToolBlock, opened: Map<string, boolean>): HTMLElement {
    const info = TOOL_INFO[block.name];
    const arg = toolArgument(block, appName);
    const waiting = message.status === "waiting" && block.status === "pending";
    const canAnswer = waiting && !current?.readOnly && current !== null && askerOf(current) === me;
    const state: Record<ToolBlock["status"], [string, string]> = {
      pending: ["clock", "Asks first"],
      allowed: ["clock", "Allowed"],
      running: ["refresh", "Running"],
      done: ["check", "Done"],
      error: ["warning", "Failed"],
      denied: ["close", "Not allowed"],
      skipped: ["close", "Not run"],
    };
    const [icon, label] = state[block.status] ?? ["info", block.status];
    const card = h(
      "div",
      { class: `ai-tool is-${block.status}`, dataset: { call: block.id } },
      h(
        "div",
        { class: "ai-tool-head" },
        h("span", { class: "ai-tool-icon" }, iconSvg(info?.icon ?? "apps", 14)),
        h("span", { class: "ai-tool-label" }, info?.label ?? block.name),
        h("span", { class: "ai-tool-arg", title: arg }, arg),
        ...toolActions(block),
        h("span", { class: "ai-tool-state small" }, iconSvg(icon, 12), h("span", {}, label)),
      ),
    );
    const input = typeof block.input === "object" && block.input ? block.input : {};
    // What exactly would run or be written.
    if (block.name === "run_command" && (waiting || arg.length > 60 || arg.includes("\n"))) {
      card.appendChild(h("pre", { class: "ai-tool-code" }, arg));
    }
    if (block.name === "write_file" && typeof input.content === "string") {
      const key = `content:${block.id}`;
      const details = h("details", { class: "ai-tool-more", dataset: { key } });
      details.open = opened.get(key) ?? false;
      const size = new TextEncoder().encode(input.content).length;
      details.append(h("summary", {}, `Content · ${size.toLocaleString()} bytes`), h("pre", { class: "ai-tool-code" }, input.content));
      card.appendChild(details);
    }
    if (canAnswer) {
      const buttons: HTMLButtonElement[] = [];
      const act = (decision: "allow" | "deny", always: boolean) => () => {
        for (const button of buttons) button.disabled = true;
        void decide(block, decision, always);
      };
      buttons.push(h("button", { class: "btn btn-primary btn-sm", type: "button", onClick: act("allow", false) }, "Allow"));
      if (maySkipAsking(block.name)) {
        buttons.push(
          h(
            "button",
            { class: "btn btn-sm", type: "button", title: `Run "${info?.label ?? block.name}" without asking for the rest of this chat`, onClick: act("allow", true) },
            "Allow for this chat",
          ),
        );
      }
      buttons.push(h("button", { class: "btn btn-ghost btn-sm", type: "button", onClick: act("deny", false) }, "Deny"));
      card.appendChild(h("div", { class: "ai-tool-actions" }, ...buttons));
    } else if (waiting) {
      card.appendChild(h("p", { class: "ai-tool-note small muted" }, `Waiting for ${waitingFor()} to answer.`));
    }
    if (block.status === "error" && block.error) {
      card.appendChild(h("p", { class: "ai-tool-error small" }, block.error));
    }
    if (block.image) {
      // The browser's view after the step; opens full size.
      card.appendChild(
        h(
          "a",
          { class: "ai-tool-shot", href: fileUrl(block.image.id), target: "_blank", rel: "noopener", title: "Open the screenshot" },
          picture(fileUrl(block.image.id), block.name === "use_app" ? `The window: ${arg}` : `The page after: ${arg}`),
        ),
      );
    }
    if (block.status === "done" && block.output) {
      const key = `output:${block.id}`;
      const details = h("details", { class: "ai-tool-more", dataset: { key } });
      details.open = opened.get(key) ?? false;
      details.append(h("summary", {}, "Result"), h("pre", { class: "ai-tool-code" }, block.output));
      if (block.outputCut) details.append(h("p", { class: "ai-tool-note small muted" }, "Shortened while the reply runs: open the chat again for all of it."));
      card.appendChild(details);
    }
    return card;
  }

  /** The typing caret goes at the end of the last line of text. */
  /** A time that counts up from `since` (kept current by `ticker`). */
  function retryBanner(retry: Retry): HTMLElement {
    const until = Date.now() + retry.inMs;
    return h(
      "div",
      { class: "ai-retry", role: "status" },
      h("span", { class: "ai-retry-icon", ariaHidden: true }, iconSvg("refresh", 14)),
      h(
        "span",
        { class: "ai-retry-text" },
        h("span", { class: "ai-retry-label", dataset: { until: String(until), attempt: String(retry.attempt), of: String(retry.of) } }, retryLabel(retry, retry.inMs)),
        h("span", { class: "ai-retry-error", title: retry.error }, retry.error),
      ),
      current && !current.readOnly
        ? h("button", { class: "btn btn-sm ai-retry-now", type: "button", onClick: () => void retryNow() }, "Retry now")
        : null,
    );
  }

  /** The apps this account may open that open a file (their `opens`:
   * an extension, or `text` for the files a text editor opens). */
  function openersOf(path: string): Array<{ id: string; name: string }> {
    const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot) : "";
    const kind = viewOfPath(path)?.kind;
    return ctx.desktop
      .apps()
      .filter((app) => ((app as { opens?: string[] }).opens ?? []).some((rule) => (rule.startsWith(".") ? rule === ext : rule === kind)));
  }

  /** The paths a reply's write_file calls wrote, in order, once each. */
  function writtenFiles(message: Message): string[] {
    const paths = new Set<string>();
    for (const block of message.content) {
      if (block.type !== "tool" || block.name !== "write_file" || block.status !== "done") continue;
      const path = (block.input as { path?: unknown } | null)?.path;
      if (typeof path === "string" && viewOfPath(path)) paths.add(path);
    }
    return [...paths];
  }

  /** A card for a written file: its type, name and folder; Open shows it in
   * the panel, the arrow offers a download and File Station. */
  function fileCard(path: string): HTMLElement {
    const target = viewOfPath(path)!;
    const badge = badgeOf(target);
    const more = h(
      "button",
      { class: "btn btn-ghost btn-icon btn-sm ai-file-card-more", type: "button", title: "More", ariaLabel: `More for ${target.title}` },
      iconSvg("chevronDown", 14),
    );
    more.addEventListener("click", () =>
      contextMenu(
        0,
        0,
        [
          { label: "Open beside the chat", icon: "eye", onClick: () => openView(target) },
          {
            label: "Download",
            icon: "download",
            onClick: () => {
              const link = h("a", { href: target.download ?? target.src, download: target.title });
              document.body.appendChild(link);
              link.click();
              link.remove();
            },
          },
          ...openersOf(path).map((app) => ({
            label: `Open in ${app.name}`,
            icon: "external",
            onClick: () => ctx.openApp(app.id, { path }),
          })),
          { label: "Show in File Station", icon: "folder", onClick: () => ctx.openApp("files", { path: folderOf(path) }) },
        ],
        { anchor: more, ariaLabel: target.title },
      ),
    );
    return h(
      "div",
      { class: "ai-file-card" },
      h(
        "button",
        { class: "ai-file-card-main", type: "button", title: `Open ${path}`, dataset: { viewPath: path } },
        badge.icon
          ? h("span", { class: `ai-badge is-big is-${badge.tone}`, ariaHidden: true }, iconSvg(badge.icon, 15))
          : h("span", { class: `ai-badge is-big is-${badge.tone}`, ariaHidden: true }, badge.text),
        h(
          "span",
          { class: "ai-file-card-text" },
          h("span", { class: "ai-file-card-name" }, target.title),
          h("span", { class: "ai-file-card-sub small muted" }, `${kindLabel(target)} · ${folderOf(path)}`),
        ),
      ),
      h("div", { class: "ai-file-card-actions" }, h("button", { class: "btn btn-sm", type: "button", dataset: { viewPath: path } }, "Open"), more),
    );
  }

  /** The main written file card, plus a collapsed toggle for any other files. */
  function fileCards(main: string, rest: string[], opened: Map<string, boolean>): HTMLElement {
    const wrap = h("div", { class: "ai-file-cards" }, fileCard(main));
    if (rest.length) {
      const key = "written-more";
      const details = h("details", { class: "ai-file-more", dataset: { key } });
      details.open = opened.get(key) ?? false;
      const label = rest.length === 1 ? "+1 more file" : `+${rest.length} more files`;
      details.append(
        h("summary", { class: "ai-file-more-toggle" }, h("span", {}, label), iconSvg("chevronDown", 13)),
        h("div", { class: "ai-file-more-list" }, ...rest.map(fileCard)),
      );
      wrap.appendChild(details);
    }
    return wrap;
  }

  /** A file a file tool read or wrote in the person's files, once there. */
  function viewable(block: ToolBlock): boolean {
    if (block.status !== "done" || (block.name !== "read_file" && block.name !== "write_file")) return false;
    const path = (block.input as { path?: unknown } | null)?.path;
    return typeof path === "string" && viewOfPath(path) !== null;
  }

  function elapsedSince(since: number): HTMLElement {
    return h("span", { class: "ai-working-time", ariaHidden: true, dataset: { since: String(since) } }, formatElapsed(Date.now() - since));
  }

  function caretInto(md: HTMLElement): void {
    const caret = h("span", { class: "ai-caret", ariaHidden: true });
    let target: Element = md;
    for (;;) {
      const last: Element | null = target.lastElementChild;
      if (!last || !/^(P|LI|UL|OL|H[1-6]|BLOCKQUOTE)$/.test(last.tagName)) break;
      target = last;
    }
    target.appendChild(caret);
  }

  function refreshMessage(message: Message): void {
    const entry = bodies.get(message.id);
    if (!entry) {
      renderThread();
      return;
    }
    if (entry.frame) return;
    entry.frame = window.requestAnimationFrame(() => {
      entry.frame = 0;
      const latest = current?.messages.find((m) => m.id === message.id);
      if (latest) fillReply(entry.el, latest);
    });
  }

  // Following the latest: while the reader is at the end, the chat stays
  // there as replies grow (and as the window or the composer resizes). A
  // scroll the reader makes upwards stops it; the button, or scrolling back
  // down to the end, starts it again.
  let following = true;
  let readerAt = 0;
  const farFromEnd = (): number => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  function toEnd(): void {
    scroller.scrollTop = scroller.scrollHeight;
  }
  function followLatest(): void {
    following = true;
    toEnd();
    updateJump();
  }
  function updateJump(): void {
    const away = !following && farFromEnd() > 48;
    jumpButton.classList.toggle("is-shown", away);
    if (!away) jumpButton.classList.remove("has-new");
  }
  for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) {
    scroller.addEventListener(type, () => (readerAt = performance.now()), { passive: true });
  }
  scroller.addEventListener(
    "scroll",
    () => {
      // Only the reader's own scrolling decides (not the chat growing or a
      // re-render); reaching the end always follows again.
      const far = farFromEnd();
      if (far <= 4) following = true;
      else if (performance.now() - readerAt < 1000) following = far <= 48;
      updateJump();
    },
    { passive: true },
  );
  jumpButton.addEventListener("click", () => {
    following = true;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    updateJump();
  });
  let threadHeight = 0;
  const followObserver = new ResizeObserver(() => {
    const grew = thread.offsetHeight > threadHeight;
    threadHeight = thread.offsetHeight;
    if (following) toEnd();
    else if (grew && current?.conversation.running) jumpButton.classList.add("has-new");
    updateJump();
  });
  followObserver.observe(thread);
  followObserver.observe(scroller);

  // Links, paths and files in the chat open in the viewer (a click with a
  // modifier key keeps the browser's way).
  thread.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const el = (event.target as Element | null)?.closest<HTMLElement>("[data-view-url],[data-view-path],[data-view-file]");
    if (!el || !thread.contains(el)) return;
    const data = el.dataset;
    const target = data.viewUrl
      ? viewOfLink(data.viewUrl)
      : data.viewPath
        ? viewOfPath(data.viewPath)
        : viewOfChatFile({ id: data.viewFile ?? "", name: data.viewName ?? "", kind: (data.viewKind ?? "text") as "image" | "pdf" | "text" });
    if (!target) return;
    event.preventDefault();
    openView(target);
  });

  // ---------------------------------------------------------- realtime
  unsubscribers.push(
    realtime.on<DeltaEvent>("ai.delta", (delta) => {
      hear(delta.messageId);
      // 1. Live streaming in any open side-panel Subagent Inspector tab.
      const subPanel = panel.get(`subagent:${delta.conversationId}`) as SubagentPanelView | undefined;
      if (subPanel) subPanel.applyLiveDelta(delta);

      // 2. Live streaming preview in parent chat's subagent summary (header, panel, trajectory).
      if (current && (delta.parentId === current.conversation.id || current.subagents?.some((s) => s.id === delta.conversationId))) {
        const sub = current.subagents?.find((s) => s.id === delta.conversationId);
        if (sub) {
          sub.running = true;
          sub.status = "running";
          if (delta.text) {
            const combined = `${sub.preview || ""}${delta.text}`;
            sub.preview = combined.length > 360 ? `…${combined.slice(-359)}` : combined;
          }
          if (delta.reasoning) {
            const rCombined = `${sub.reasoningPreview || ""}${delta.reasoning}`;
            sub.reasoningPreview = rCombined.length > 220 ? `…${rCombined.slice(-219)}` : rCombined;
          }
          scheduleSyncActivity();
        }
      }

      // 3. Main open conversation streaming.
      if (!current || current.conversation.id !== delta.conversationId) return;
      const result = applyDelta(current, delta);
      if (result === "stale") void openConversation(current.conversation.id, { quiet: true });
      else if (result === "applied") {
        const message = current.messages.find((m) => m.id === delta.messageId);
        if (message) refreshMessage(message);
        trajectoryView.update(current, isAdmin);
        statisticsView.update(current, isAdmin);
      }
    }),
    realtime.on<MessageEvent>("ai.message", (event) => {
      hear(event.message.id);
      runAppCalls(event.conversationId, event.message);
      const subPanel = panel.get(`subagent:${event.conversationId}`) as SubagentPanelView | undefined;
      if (subPanel) subPanel.applyLiveMessage(event);
      if (sideMode === "artifacts" && event.message.role === "assistant") {
        const hasArt = event.message.content.some((b) => b.type === "tool" && b.name === "artifact" && b.status === "done");
        if (hasArt) void artifactsHub.load(search.value);
      }
      const listed = conversations.find((c) => c.id === event.conversationId);
      const waiting = event.message.role === "assistant" ? event.message.status === "waiting" : listed?.waiting;
      if (listed && (listed.running !== event.running || listed.waiting !== waiting)) {
        listed.running = event.running;
        listed.waiting = Boolean(waiting);
        renderList();
      }
      if (listed && !event.running && event.message.role === "assistant" && options?.allowance && allowanceText(options.allowance)) {
        allowanceRefresh.run();
      }
      // A reply that ended reported its provider's limits.
      if (!event.running && event.message.role === "assistant") quotaRefresh.run();
      if (!current || current.conversation.id !== event.conversationId) return;
      const before = current.messages.find((m) => m.id === event.message.id);
      const message = wholeMessage(before, event);
      if (!message) {
        // This page missed part of a long reply: read the chat again.
        void openConversation(current.conversation.id, { quiet: true });
        return;
      }
      const known = Boolean(before);
      upsertMessage(current.messages, message);
      current.conversation.running = event.running;
      if (!event.running) current.seq = 0;
      else if (typeof event.seq === "number" && event.message.status === "streaming") current.seq = event.seq;
      if (event.message.role === "assistant") current.conversation.waiting = event.message.status === "waiting";
      if (known) refreshMessage(message);
      else renderThread();
      noticeArtifacts();
      noticeOpens();
      updateComposer();
      trajectoryView.update(current, isAdmin);
      statisticsView.update(current, isAdmin);
    }),
    realtime.on<ConversationEvent>("ai.conversation", (event) => {
      if (event.deleted) {
        conversations = conversations.filter((c) => c.id !== event.conversation.id);
        olderChats = olderChats.filter((c) => c.id !== event.conversation.id);
        renderList();
        if (current?.conversation.id === event.conversation.id) openNew();
        return;
      }
      if (!event.conversation.parentId) {
        upsertConversation(event.conversation);
      }
      if (current?.conversation.id === event.conversation.id) {
        const running = current.conversation.running;
        current.conversation = { ...current.conversation, ...event.conversation, running: running || event.conversation.running };
        renderPicker();
        updateTitle();
        updateComposer();
      }
    }),
    realtime.on<SubagentEvent>("ai.subagent", (event) => {
      const parent = conversations.find((c) => c.id === event.parentId);
      if (parent) {
        const subs = [...(parent.subagents ?? [])];
        const idx = subs.findIndex((s) => s.id === event.subagent.id);
        const preview = {
          id: event.subagent.id,
          name: event.subagent.name,
          task: event.subagent.task,
          running: event.subagent.running,
          waiting: event.subagent.waiting,
          updatedAt: event.subagent.updatedAt,
        };
        if (idx >= 0) subs[idx] = preview;
        else subs.push(preview);
        parent.subagents = subs;
        parent.subagentCount = subs.length;
        parent.activeSubagents = subs.filter((s) => s.running).length;
        renderList();
      }
      if (current?.conversation.id === event.parentId) {
        const listSubs = [...(current.subagents ?? [])];
        const at = listSubs.findIndex((s) => s.id === event.subagent.id);
        if (at >= 0) listSubs[at] = event.subagent;
        else listSubs.push(event.subagent);
        current.subagents = listSubs;
        syncActivity();
      }
      if (sideMode === "artifacts" && event.subagent.artifactCount > 0) {
        void artifactsHub.load(search.value);
      }
    }),
    realtime.on<JobEvent>("ai.job", (event) => {
      const chat = conversations.find((c) => c.id === event.conversationId);
      if (current?.conversation.id === event.conversationId) {
        const listJobs = [...(current.jobs ?? [])];
        const at = listJobs.findIndex((j) => j.id === event.job.id);
        if (at >= 0) listJobs[at] = { ...listJobs[at], ...event.job };
        else listJobs.push(event.job);
        current.jobs = listJobs;
        if (chat) chat.activeJobs = listJobs.filter((j) => j.status === "running").length;
        syncActivity();
        renderList();
      } else if (chat) {
        void loadList();
      }
    }),
    realtime.on("ai.config", () => {
      void loadOptions();
      settings?.refresh();
    }),
    realtime.on("ai.workspaces", () => {
      void workspaces.load();
      void loadList();
    }),
    realtime.onResync(() => {
      void loadOptions();
      void loadList();
      if (current) void openConversation(current.conversation.id, { quiet: true });
    }),
  );

  ctx.onPlace((value) => {
    const params = asParams(value);
    if (params.settings) openSettings();
    else if (params.conversationId) void openConversation(params.conversationId, { quiet: true, place: params });
    else openNew();
  });
  ctx.onReopen((value) => {
    const params = asParams(value);
    if (params.ask) askWith(params.ask);
    else if (params.settings) openSettings();
    else if (params.conversationId) void openConversation(params.conversationId, { place: params });
  });
  // Typing while the window is in front writes in the message box, as in
  // chat apps: the first key moves the cursor there and the rest follows.
  const typeToCompose = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    // Printable keys only; a space may be pressing a focused button.
    if (event.key.length !== 1 || event.key === " ") return;
    const win = ctx.root.closest(".window");
    if (!win?.classList.contains("is-focused")) return;
    const active = document.activeElement;
    if (active && active !== document.body && !win.contains(active)) return;
    if (active instanceof HTMLElement && active.closest("input, textarea, select, [contenteditable]")) return;
    if (dialogOpen(win)) return;
    if (!settingsHost.classList.contains("hidden") || composer.classList.contains("hidden") || input.disabled) return;
    event.preventDefault();
    input.focus();
    input.setRangeText(event.key, input.selectionStart, input.selectionEnd, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  document.addEventListener("keydown", typeToCompose);

  // Counting times of replies being written, and down to tries again, once a second.
  const ticker = window.setInterval(() => {
    for (const el of ctx.root.querySelectorAll<HTMLElement>(".ai-working-time[data-since]")) {
      el.textContent = formatElapsed(Date.now() - Number(el.dataset.since));
    }
    for (const el of ctx.root.querySelectorAll<HTMLElement>(".ai-retry-label[data-until]")) {
      const retry = { attempt: Number(el.dataset.attempt), of: Number(el.dataset.of) };
      el.textContent = retryLabel(retry, Number(el.dataset.until) - Date.now());
    }
  }, 1000);
  ctx.onDispose(() => {
    disposed = true;
    window.clearInterval(ticker);
    document.removeEventListener("keydown", typeToCompose);
    attachments.clear();
    followObserver.disconnect();
    for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
    for (const entry of bodies.values()) if (entry.frame) window.cancelAnimationFrame(entry.frame);
    allowanceRefresh.cancel();
    quotaRefresh.cancel();
    searchRefresh.cancel();
    if (activityFrame) window.cancelAnimationFrame(activityFrame);
    harnessHeader.dispose();
    trajectoryView.dispose();
    statisticsView.dispose();
    usage.dispose();
    modelMenu.close();
    workspaces.close();
    updater.destroy();
    settings?.destroy();
  });

  // ------------------------------------------------------------- start
  const start = asParams(ctx.params);
  renderAll(false);
  void (async () => {
    await Promise.all([loadOptions(), loadSpaces().then(() => loadList()), workspaces.load()]);
    if (disposed) return;
    const loaded = options as Options | null;
    showWhatsNew(ctx, loaded?.version, loaded?.whatsNewSeen);
    if (start.ask) askWith(start.ask);
    else if (start.settings) openSettings();
    else if (start.conversationId) await openConversation(start.conversationId, { quiet: true, place: start });
    else renderThread();
  })();
  return {};
}
