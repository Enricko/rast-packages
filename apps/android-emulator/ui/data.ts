// What the extended controls offer, apart from the page (tested alone).

import type { Action } from "./keys";

export const PLACES: Array<[string, number, number]> = [
  ["Jakarta", -6.2088, 106.8456],
  ["Googleplex, Mountain View", 37.422, -122.0841],
  ["London", 51.5072, -0.1276],
  ["Tokyo", 35.6762, 139.6503],
  ["Sydney", -33.8688, 151.2093],
];

export const SHORTCUTS: Array<[Action, string]> = [
  ["power", "Power button"],
  ["volumeup", "Volume up"],
  ["volumedown", "Volume down"],
  ["rotateLeft", "Rotate left"],
  ["rotateRight", "Rotate right"],
  ["screenshot", "Take a screenshot"],
  ["back", "Back"],
  ["home", "Home"],
  ["overview", "Overview (recent apps)"],
  ["menu", "Menu"],
  ["controls", "Extended controls"],
  ["zoomIn", "Zoom in"],
  ["zoomOut", "Zoom out"],
  ["fit", "Fit to window"],
];

/** A latitude and longitude as the location panel takes them, or null. */
export function readPlace(latitude: string, longitude: string): { latitude: number; longitude: number } | null {
  const lat = Number(latitude.trim().replace(",", "."));
  const lng = Number(longitude.trim().replace(",", "."));
  if (!latitude.trim() || !longitude.trim() || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { latitude: lat, longitude: lng };
}

export interface Model {
  id: string;
  name: string;
  width: number;
  height: number;
  density: number;
}

/** What the device panel offers: memory in MB. */
export interface DeviceChoices {
  models: Model[];
  memory: number[];
  cores: number[];
}

/** "2 GB", "1.5 GB" for megabytes. */
export function memoryLabel(mb: number): string {
  const gb = mb / 1024;
  return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
}

/** A model as the device panel lists it: its name and screen. */
export function modelLabel(model: Model): string {
  return `${model.name} — ${model.width} × ${model.height}, ${model.density} dpi`;
}
