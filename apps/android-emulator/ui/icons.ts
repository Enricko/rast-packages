// The emulator toolbar's own pictures, drawn like RAST's (24×24, strokes),
// for the buttons RAST's icon set has no picture of. Built with the DOM, never
// from markup.

type Shape = [tag: "path" | "rect" | "circle" | "polygon", attrs: Record<string, string | number>];

const STROKE = { fill: "none", stroke: "currentColor", "stroke-width": 1.7, "stroke-linecap": "round", "stroke-linejoin": "round" };
const FILL = { fill: "currentColor" };

const SHAPES: Record<string, Shape[]> = {
  power: [
    ["path", { d: "M12 3.6v8.2", ...STROKE, "stroke-width": 1.9 }],
    ["path", { d: "M6.6 6.6a7.6 7.6 0 1 0 10.8 0", ...STROKE }],
  ],
  volumeUp: [
    ["path", { d: "M4 9.4h3.4L12 5.4v13.2l-4.6-4H4z", ...STROKE }],
    ["path", { d: "M15.4 9a4 4 0 0 1 0 6M17.8 6.6a7.4 7.4 0 0 1 0 10.8", ...STROKE }],
  ],
  volumeDown: [
    ["path", { d: "M5.4 9.4h3.4l4.6-4v13.2l-4.6-4H5.4z", ...STROKE }],
    ["path", { d: "M16.6 9.4a3.8 3.8 0 0 1 0 5.2", ...STROKE }],
  ],
  rotateLeft: [
    ["rect", { x: 8.6, y: 7.8, width: 10.4, height: 13, rx: 1.8, ...STROKE }],
    ["path", { d: "M4.4 11.4a7.2 7.2 0 0 1 6.4-7.6", ...STROKE }],
    ["path", { d: "M8.4 2.2l2.6 1.6-1.6 2.6", ...STROKE }],
  ],
  rotateRight: [
    ["rect", { x: 5, y: 7.8, width: 10.4, height: 13, rx: 1.8, ...STROKE }],
    ["path", { d: "M19.6 11.4a7.2 7.2 0 0 0-6.4-7.6", ...STROKE }],
    ["path", { d: "M15.6 2.2 13 3.8l1.6 2.6", ...STROKE }],
  ],
  camera: [
    ["path", { d: "M4 8.2h3.2l1.6-2.4h6.4l1.6 2.4H20v10.4H4z", ...STROKE }],
    ["circle", { cx: 12, cy: 13, r: 3.2, ...STROKE }],
  ],
  zoomIn: [
    ["circle", { cx: 10.6, cy: 10.6, r: 6.2, ...STROKE }],
    ["path", { d: "m15.4 15.4 4.4 4.4M10.6 7.8v5.6M7.8 10.6h5.6", ...STROKE }],
  ],
  zoomOut: [
    ["circle", { cx: 10.6, cy: 10.6, r: 6.2, ...STROKE }],
    ["path", { d: "m15.4 15.4 4.4 4.4M7.8 10.6h5.6", ...STROKE }],
  ],
  fit: [["path", { d: "M4.4 9V4.4H9M15 4.4h4.6V9M19.6 15v4.6H15M9 19.6H4.4V15", ...STROKE }]],
  back: [["polygon", { points: "16.4,5.2 16.4,18.8 6.4,12", ...STROKE }]],
  home: [["circle", { cx: 12, cy: 12, r: 6.6, ...STROKE }]],
  overview: [["rect", { x: 6, y: 6, width: 12, height: 12, rx: 1.6, ...STROKE }]],
  install: [
    ["path", { d: "M12 3.8v10.4M8 10.4l4 4 4-4", ...STROKE }],
    ["path", { d: "M4.6 15.6v3a1.6 1.6 0 0 0 1.6 1.6h11.6a1.6 1.6 0 0 0 1.6-1.6v-3", ...STROKE }],
  ],
  more: [
    ["circle", { cx: 5.4, cy: 12, r: 1.6, ...FILL }],
    ["circle", { cx: 12, cy: 12, r: 1.6, ...FILL }],
    ["circle", { cx: 18.6, cy: 12, r: 1.6, ...FILL }],
  ],
  close: [["path", { d: "m6.2 6.2 11.6 11.6M17.8 6.2 6.2 17.8", ...STROKE }]],
  location: [
    ["path", { d: "M12 21s-6.4-6.2-6.4-11a6.4 6.4 0 0 1 12.8 0c0 4.8-6.4 11-6.4 11z", ...STROKE }],
    ["circle", { cx: 12, cy: 10, r: 2.2, ...STROKE }],
  ],
  cellular: [["path", { d: "M5 19v-2.6M9.6 19v-5.4M14.2 19v-8.6M18.8 19V5", ...STROKE, "stroke-width": 2.2 }]],
  battery: [
    ["rect", { x: 3.6, y: 7.4, width: 15, height: 9.2, rx: 1.8, ...STROKE }],
    ["path", { d: "M21 10.6v2.8", ...STROKE, "stroke-width": 2 }],
    ["path", { d: "M6.4 10.2v3.6M9.4 10.2v3.6", ...STROKE, "stroke-width": 2 }],
  ],
  phone: [
    [
      "path",
      {
        d: "M6.2 3.8h3l1.6 4.2-2 1.4a10.6 10.6 0 0 0 5.8 5.8l1.4-2 4.2 1.6v3a1.8 1.8 0 0 1-2 1.8A16.4 16.4 0 0 1 4.4 5.8a1.8 1.8 0 0 1 1.8-2z",
        ...STROKE,
      },
    ],
  ],
  fingerprint: [
    ["path", { d: "M6.6 17.6a9 9 0 0 1-1-4.2 6.4 6.4 0 0 1 12.8 0v1.2", ...STROKE }],
    ["path", { d: "M9.4 19.6a8 8 0 0 1-1.2-4.4v-1.8a3.8 3.8 0 0 1 7.6 0v1.6a8.6 8.6 0 0 0 1.2 4.4", ...STROKE }],
    ["path", { d: "M12 13.2v2a7.6 7.6 0 0 0 1.8 5", ...STROKE }],
    ["path", { d: "M7.2 6.4a8.4 8.4 0 0 1 9.6 0", ...STROKE }],
  ],
  device: [
    ["rect", { x: 6.4, y: 2.8, width: 11.2, height: 18.4, rx: 2.2, ...STROKE }],
    ["path", { d: "M10.5 17.6h3", ...STROKE }],
  ],
  keyboard: [
    ["rect", { x: 3, y: 6.4, width: 18, height: 11.2, rx: 1.8, ...STROKE }],
    ["path", { d: "M6.6 10h.1M9.8 10h.1M13 10h.1M16.4 10h.1M6.6 13.4h.1M16.4 13.4h.1M9.6 13.4h4.8", ...STROKE, "stroke-width": 2 }],
  ],
};

const SVG = "http://www.w3.org/2000/svg";

/** One of the toolbar's pictures. */
export function toolIcon(name: keyof typeof SHAPES | string, size = 20): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "phone-icon");
  for (const [tag, attrs] of SHAPES[name] ?? []) {
    const shape = document.createElementNS(SVG, tag);
    for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, String(value));
    svg.append(shape);
  }
  return svg;
}

export const TOOL_ICONS = Object.keys(SHAPES);
