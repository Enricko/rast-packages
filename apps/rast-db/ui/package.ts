// RAST DB Studio as an App Center app: the window module the package ships
// (ui/app.js + ui/app.css, built by scripts/build-ui.sh) next to its server
// (bin/rast-db, run by RAST with the app's own user and data folder).
import type { AppContext } from "../../core/app";
import "./db.css";
import { mountDb } from "./index";
import { mountWebAppDbTab, type WebAppTabCtx } from "./web-app-tab";

export default {
  mount: (ctx: AppContext) => mountDb(ctx),
  webAppTabs: {
    database: {
      mount: (ctx: WebAppTabCtx) => mountWebAppDbTab(ctx),
    },
  },
};
