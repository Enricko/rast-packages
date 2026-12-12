// An Android phone as an App Center app: the window module the package ships
// (ui/app.js + ui/app.css, built by scripts/build-ui.sh) next to the program
// that runs the phone (bin/rast-android, run by RAST).
import type { AppContext } from "../../core/app";
import "./phone.css";
import { mountPhone } from "./index";

export default {
  mount: (ctx: AppContext) => mountPhone(ctx),
};
