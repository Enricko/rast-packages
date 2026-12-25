// One page with everything that styles, pictures and scripts do to its
// looks, for the browser itself and for RAST Browser: both have to ask for
// the same files and read the same back.
export function looks(a, b) {
  const svg = { headers: { "content-type": "image/svg+xml", "access-control-allow-origin": "*" }, body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="lime"/></svg>' };
  const inside = (value) => encodeURIComponent(JSON.stringify(value)).replace(/['()]/g, (one) => "%" + one.charCodeAt(0).toString(16));
  const say = inside(svg);
  const sprite = (name) => "/pic/" + name + "?say=" + inside({ headers: { "content-type": "image/svg+xml" }, body: '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="icon"><rect width="20" height="20"/></symbol></svg>' });
  const pic = (name) => `/pic/${name}?say=${say}`;
  const css = (name, body) => `/css/${name}?say=${inside({ headers: { "content-type": "text/css" }, body })}`;
  // The page's own folder is /deep/, so relative addresses show where they are read from.
  const head = `<link rel="stylesheet" href="${css("outer.css", `@import "${css("inner.css", `.imported{background-image:url(${pic("imported")})}`)}"; @import url(${css("screen.css", `.screen{background-image:url(${pic("screen")})}`)}) screen; .linked{background-image:url("..${pic("linked")}")}`)}">
<style>
  .plain{background-image:url(${pic("plain")})} .single{background-image:url('${pic("single")}')} .double{background-image:url("${pic("double")}")} .relative{background-image:url(..${pic("relative")})}
  .other{background-image:url(//b.localhost:${b.port}${pic("other")})}
  .set{background-image:image-set("${pic("set")}" 1x)} .setUrl{background-image:image-set(url(${pic("setUrl")}) 1x)}
  .masked{mask-image:url(${pic("masked")});background:red} .content::before{content:url(${pic("content")})} .list{list-style-image:url(${pic("list")});display:list-item} .bordered{border:4px solid;border-image:url(${pic("bordered")}) 4}
  .variable{background-image:var(--pic)} :root{--pic:url(${pic("variable")})}
  .data{background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='9' height='9'%3E%3C/svg%3E")}
  .two{background-image:url(${pic("two1")}),linear-gradient(red,blue),url(${pic("two2")})}
  @property --size{syntax:"<length>";inherits:false;initial-value:7px} .property{width:var(--size)!important}
  @layer low,high; @layer high{.layer{width:11px!important}} @layer low{.layer{width:12px!important}}
  .nest{ & .in{width:13px} &:hover{width:1px} } .has:has(i){width:14px!important} .contain{container-type:inline-size;width:100px!important} @container (min-width:50px){.contained{width:15px!important}}
  @starting-style{.start{opacity:0}} .scheme{color:light-dark(rgb(1, 2, 3),rgb(4, 5, 6))} .mix{color:color-mix(in srgb,red 50%,blue)}
  @supports (display:grid){.grid{width:16px!important}} dialog::backdrop{background:rgb(9, 9, 9)}
  div{width:20px;height:6px}
</style>`;
  const names = ["plain", "single", "double", "relative", "other", "set", "setUrl", "masked", "content", "list", "bordered", "variable", "data", "two", "imported", "screen", "linked"];
  const boxes = ["property", "layer", "contain", "grid", "scheme", "mix", "start"];
  const html = head + names.map((n) => `<div class="${n}" id="${n}"></div>`).join("") + boxes.map((n) => `<div class="${n}" id="${n}"></div>`).join("") +
   `<div class="nest"><div class="in" id="nested"></div></div><div class="has" id="has"><i></i></div><div class="contain"><div class="contained" id="contained"></div></div>
   <div id="inline" style="background-image:url(${pic("inline")})"></div><div id="inlineQuoted" style='background-image:url("${pic("inlineQuoted")}")'></div>
   <img id="img" src="${pic("img")}"><img id="srcset" srcset="${pic("srcset")} 1x, ${pic("srcset2")} 2x"><picture><source srcset="${pic("source")}"><img id="picture" src="${pic("fallback")}"></picture>
   <svg width="20" height="20"><image id="svgImage" href="${pic("svgImage")}" width="20" height="20"/></svg><svg width="20" height="20"><use id="sprite" href="${sprite("sprite")}#icon"/></svg><svg width="20" height="20" xmlns:xlink="http://www.w3.org/1999/xlink"><use id="oldSprite" xlink:href="${sprite("oldSprite")}#icon"/></svg>
   <img id="wide" srcset="${pic("w300")} 300w, ${pic("w600")} 600w, ${pic("w900")} 900w" sizes="600px"><img id="dense" srcset="${pic("x1")}, ${pic("x2")} 2x, ${pic("x3")} 3x"><img id="commas" srcset="${pic("a,b")} 1x,${pic("c,d")} 2x">
   <table background="${pic("table")}"><tr><td>x</td></tr></table><input type="image" src="${pic("input")}"><video poster="${pic("poster")}" width="20" height="20"></video>
   <a id="link" href="../next?x=1#y">l</a><dialog id="dialog">d</dialog><div id="pop" popover>p</div><template id="tpl"><img src="${pic("template")}"></template>
   <div id="shade"><template shadowrootmode="open"><style>:host{display:block} b{display:block;width:17px;height:3px;background-image:url(${pic("shadow")})}</style><b></b></template></div>`;
  const script = `
    const $ = (id) => document.getElementById(id);
    const add = (id, more = "") => { const el = document.createElement("div"); el.id = id; document.body.append(el); return el; };
    const url = (name) => "/pic/" + name + "?say=${say}";
    add("byStyle").style.backgroundImage = "url(" + url("byStyle") + ")";
    add("byRelative").style.backgroundImage = "url(.." + url("byRelative") + ")";
    add("byShort").style.background = "url(" + url("byShort") + ")";
    add("byProperty").style.setProperty("background-image", "url(" + url("byProperty") + ")");
    add("byText").style.cssText = "background-image:url(" + url("byText") + ")";
    add("byAttribute").setAttribute("style", "background-image:url(" + url("byAttribute") + ")");
    add("byVariable").style.setProperty("--one", "url(" + url("byVariable") + ")"); $("byVariable").style.backgroundImage = "var(--one)";
    const sheet = document.createElement("style"); document.head.append(sheet);
    sheet.sheet.insertRule("#byRule{background-image:url(" + url("byRule") + ")}"); add("byRule");
    const text = document.createElement("style"); text.textContent = "#byStyleText{background-image:url(" + url("byStyleText") + ")}"; document.head.append(text); add("byStyleText");
    const node = document.createElement("style"); node.append("#byNode{background-image:url(" + url("byNode") + ")}"); document.head.append(node); add("byNode");
    const made = new CSSStyleSheet(); made.replaceSync("#byAdopted{background-image:url(" + url("byAdopted") + ")}"); document.adoptedStyleSheets = [made]; add("byAdopted");
    sheet.sheet.insertRule("#byRuleStyle{}"); sheet.sheet.cssRules[0].style.backgroundImage = "url(" + url("byRuleStyle") + ")"; add("byRuleStyle");
    if (add("byMap").attributeStyleMap) $("byMap").attributeStyleMap.set("background-image", "url(" + url("byMap") + ")");
    add("byAnimation").animate([{ backgroundImage: "url(" + url("byAnimation") + ")" }, { backgroundImage: "url(" + url("byAnimation") + ")" }], { duration: 1e6 });
    const image = new Image(); image.src = url("byImage"); image.id = "byImage"; document.body.append(image);
    const second = document.createElement("img"); second.srcset = url("bySrcset") + " 1x"; second.id = "bySrcset"; document.body.append(second);
    add("byHtml").innerHTML = '<img src="' + url("byHtml") + '"><p style="background-image:url(' + url("byHtmlStyle") + ')">x</p>';
    add("byAdjacent").insertAdjacentHTML("beforeend", '<img src="' + url("byAdjacent") + '">');
    document.body.append(document.importNode($("tpl").content, true));
    document.body.append(document.adoptNode(new DOMParser().parseFromString('<img id="byParser" src="' + url("byParser") + '">', "text/html").querySelector("img")));
    const goober = document.createElement("style"); goober.innerHTML = " "; document.head.append(goober); goober.firstChild.data = "#byData{background-image:url(" + url("byData") + ")}" + goober.firstChild.data; goober.firstChild.data = "#byData2{background-image:url(" + url("byData2") + ")}" + goober.firstChild.data; add("byData"); add("byData2");
    const plus = document.createElement("style"); document.head.append(plus); plus.innerHTML = "#byPlus{background-image:url(" + url("byPlus") + ")}"; plus.innerHTML += "#byPlus2{color:rgb(1, 1, 1)}"; add("byPlus"); add("byPlus2");
    add("byComputed").style.backgroundImage = getComputedStyle($("byStyle")).backgroundImage;
    const taken = new Image(); taken.id = "byTaken"; taken.src = getComputedStyle($("plain")).backgroundImage.slice(5, -2); document.body.append(taken);
    const film = document.createElement("video"); film.poster = url("byPoster"); film.id = "byPoster"; document.body.append(film);
    const button = document.createElement("input"); button.type = "image"; button.src = url("byInput"); button.id = "byInput"; document.body.append(button);
    const range = document.createRange(); range.selectNode(document.body); document.body.append(range.createContextualFragment('<img id="byFragment" src="' + url("byFragment") + '">'));
    const face = new FontFace("Mine", "url(" + url("face") + ")"); await face.load().catch(() => {});
    $("dialog").showModal(); const modal = [$("dialog").matches(":modal"), getComputedStyle($("dialog"), "::backdrop").backgroundColor]; $("dialog").close();
    $("pop").showPopover(); const pop = $("pop").matches(":popover-open"); $("pop").hidePopover();
    await pause(900);
    const short = (value) => String(value).replace(/\\?say=[^"') ]*/g, "").replace(/%3Fsay%3D[^"') ]*/g, "");
    const read = {};
    for (const el of document.querySelectorAll("[id]")) {
      const c = getComputedStyle(el);
      read[el.id] = [short(c.backgroundImage), c.width, c.color, c.opacity].join(" | ");
      if (el.tagName === "IMG") read[el.id] += " | " + [short(el.src), short(el.currentSrc), short(el.srcset), el.naturalWidth, short(el.getAttribute("src"))].join(" ");
    }
    return { read, modal, pop, more: {
      variable: short(getComputedStyle(document.documentElement).getPropertyValue("--pic")), inlineStyle: short($("inline").getAttribute("style")), byStyle: short($("byStyle").style.backgroundImage), byText: short($("byText").style.cssText),
      rule: short(sheet.sheet.cssRules[1].cssText), adopted: short(made.cssRules[0].cssText), linked: short([...document.styleSheets].find((one) => one.href)?.href),
      html: short($("byHtml").innerHTML), outer: short($("byAdjacent").outerHTML), styleText: short(text.textContent), link: $("link").href, linkAttribute: $("link").getAttribute("href"), base: document.baseURI, url: document.URL, svgImage: short($("svgImage").href.baseVal),
      mask: short(getComputedStyle($("masked")).maskImage), before: short(getComputedStyle($("content"), "::before").content), shadow: short(getComputedStyle($("shade").shadowRoot?.querySelector("b") ?? document.body).backgroundImage), entries: performance.getEntriesByType("resource").filter((one) => /pic/.test(one.name)).length > 20,
      size: [innerWidth, innerHeight, document.documentElement.clientWidth, visualViewport.width].join(), scheme: matchMedia("(prefers-color-scheme: dark)").matches,
      bodyOverflow: getComputedStyle(document.body).overflow, htmlOverflow: getComputedStyle(document.documentElement).overflow, scrolling: document.scrollingElement?.tagName, mode: document.compatMode, poster: short($("byPoster").poster), inputSrc: short($("byInput").src), use: [$("sprite").getBoundingClientRect().width, $("oldSprite").getBoundingClientRect().width].join(), goober: short(goober.firstChild.data), plus: short(plus.innerHTML), srcset: short($("wide").srcset), top: [window === top, window === parent, frameElement, self.frames.length, window.name].join(),
    } };`;
  return { html, script };
}

/** What a page read, without what may differ: which run it was, and our addresses in place of the website's. */
export function plainly(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value !== "string") return value;
    return value
      .replace(/http:\/\/local\.localhost:\d+\/~\/sj\/\w+\/\w+\/((?:data:)?)([^"')? ]*)(\?[^"')# ]*)?/g, (_, data, inner) => data + decodeURIComponent(inner))
      .replace(/\/run\/\d+/g, "/run/N")
      .replace(/http:\/\/a\.localhost:\d+(?=\/(pic|css))/g, "")
      .replace(/%20/g, " ")
      .replace(/%3C/g, "<")
      .replace(/%3E/g, ">");
  }
  return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, plainly(one)]));
}
