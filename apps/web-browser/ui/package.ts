// RAST Browser as an App Center app: the window module the package ships
// (ui/app.js + ui/app.css, built by scripts/build-ui.sh). It runs in RAST's
// own page; websites run in the page at the browser's own addresses (site/).
import type { AppContext } from "../../core/app";
import "./browser.css";
import { mountBrowser } from "./index";

export default { mount: (ctx: AppContext) => mountBrowser(ctx) };
