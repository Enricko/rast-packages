// How large the phone is drawn in the window: in its frame, fitted to the
// window (as Android Studio's emulator window does when it is resized), or at
// a zoom the person chose, when the window scrolls.

export type Zoom = "fit" | number;

export interface Layout {
  /** Window pixels per pixel of the phone. */
  scale: number;
  screen: { width: number; height: number };
  /** The frame around the screen, in window pixels. */
  bezel: number;
  frame: { width: number; height: number };
}

/** The frame's width, as a part of the screen's shorter side. */
export const BEZEL = 0.045;
/** Room between the frame and the edge of its part of the window. */
export const MARGIN = 14;
/** The zooms the toolbar steps through (1: one window pixel per phone pixel). */
export const ZOOMS = [0.2, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2];

export function deviceLayout(view: { width: number; height: number }, phone: { width: number; height: number }, zoom: Zoom): Layout {
  const short = Math.min(phone.width, phone.height);
  const around = 2 * BEZEL * short;
  const fit = Math.min((view.width - 2 * MARGIN) / (phone.width + around), (view.height - 2 * MARGIN) / (phone.height + around));
  const scale = zoom === "fit" ? Math.max(fit, 0.05) : zoom;
  const bezel = Math.max(Math.round(BEZEL * short * scale), 4);
  const screen = { width: Math.round(phone.width * scale), height: Math.round(phone.height * scale) };
  return { scale, screen, bezel, frame: { width: screen.width + 2 * bezel, height: screen.height + 2 * bezel } };
}

/** The next zoom in (`1`) or out (`-1`) from what the window shows now. */
export function zoomStep(now: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOMS.find((zoom) => zoom > now * 1.01) ?? (ZOOMS[ZOOMS.length - 1] as number);
  return [...ZOOMS].reverse().find((zoom) => zoom < now * 0.99) ?? (ZOOMS[0] as number);
}

/** The zoom as the toolbar tells it. */
export function zoomLabel(zoom: Zoom, scale: number): string {
  return zoom === "fit" ? `Fit (${Math.round(scale * 100)}%)` : `${Math.round(zoom * 100)}%`;
}
