// RAST Web as a Package Center app: the window module the package ships
// (ui/app.js + ui/app.css, built by scripts/build.sh), next to the window's
// worker (ui/worker.js), a page's worker (ui/page.js, the engine's glue and
// the page runtime), the engine (ui/engine/) and its fonts (ui/fonts/).
import type { AppContext } from "../../core/app";
import "./web.css";
import { mountWeb } from "./index";

export default {
  mount: (ctx: AppContext) => mountWeb(ctx),
};
