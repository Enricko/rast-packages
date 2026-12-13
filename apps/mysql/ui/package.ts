// MySQL as an App Center app: the window module the package ships
// (ui/app.js + ui/app.css, built by scripts/build-ui.sh) next to MySQL itself
// (mysql/, run by RAST through bin/rast-mysql).
import type { AppContext } from "../../core/app";
import "./mysql.css";
import { mountMysql } from "./index";

export default {
  mount: (ctx: AppContext) => mountMysql(ctx),
};
