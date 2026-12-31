// RAST AI 2 as an App Center app: its window module (ui/app.js + ui/app.css,
// built by scripts/build-ui.sh). The chats run in the person's VS Code.
import type { AppContext } from "../../core/app";
import "./assistant.css";
import { mountAssistant } from "./index";

export default {
  mount: (ctx: AppContext) => mountAssistant(ctx),
};
