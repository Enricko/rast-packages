// VS Code (code-server) as an App Center app: the window module the package
// ships (ui/app.js + ui/app.css, built by scripts/build-ui.sh) next to
// code-server itself (code-server/, run by RAST).
import type { AppContext } from "../../core/app";
import "./vscode.css";
import { mountVsCode } from "./index";

export default {
  mount: (ctx: AppContext) => mountVsCode(ctx),
};
