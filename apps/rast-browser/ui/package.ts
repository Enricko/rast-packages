// RAST Browser as a Package Center app: the window module the package ships
// (ui/app.js + ui/app.css, built by scripts/build.sh).
import type { AppContext } from "../../core/app";
import "./browser.css";
import { mountBrowser } from "./index";

export default {
  mount: (ctx: AppContext) => mountBrowser(ctx),
};
