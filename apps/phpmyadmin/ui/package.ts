// phpMyAdmin as an App Center app: the window module the package ships
// (ui/app.js + ui/app.css, built by scripts/build-ui.sh) next to phpMyAdmin
// itself (www/phpmyadmin/, run by RAST through bin/rast-phpmyadmin).
import type { AppContext } from "../../core/app";
import "./phpmyadmin.css";
import { mountPhpMyAdmin } from "./index";

export default {
  mount: (ctx: AppContext) => mountPhpMyAdmin(ctx),
};
