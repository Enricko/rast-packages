// What the window asks the server: the account's settings, the programs on
// localhost, and the browser's two addresses (kept by RAST).

import type { ApiClient } from "../../core/api";
import type { Search } from "./address";
import type { Place } from "./messages";

export interface Favorite {
  title: string;
  url: string;
}

export interface Settings {
  search: Search;
  favorites: Favorite[];
}

/** A program that answers on a port of this server. */
export interface LocalPage {
  port: number;
  title: string | null;
}

export interface Address {
  name: Place;
  title: string;
  host: string | null;
  url: string | null;
}

export interface Addresses {
  addresses: Address[];
  /** RAST's own address: only a page there may show the browser's. */
  rast: string | null;
  /** For administrators: what names there are to choose from. */
  setup?: { base: string | null; listening: boolean };
}

export interface Checked {
  name: Place;
  host: string;
  state: string;
  detail: string;
}

const APP = "web-browser";

export const settings = (api: ApiClient): Promise<Settings> => api.get("/api/webbrowser/settings");
export const keepSettings = (api: ApiClient, all: Settings): Promise<Settings> => api.put("/api/webbrowser/settings", all);
export const ports = async (api: ApiClient): Promise<LocalPage[]> =>
  (await api.get<{ ports: LocalPage[] }>("/api/webbrowser/ports")).ports;
export const addresses = (api: ApiClient): Promise<Addresses> => api.get(`/api/appsites/${APP}`);
export const keepAddresses = (api: ApiClient, names: Record<Place, string>): Promise<Addresses> =>
  api.put(`/api/appsites/${APP}`, { addresses: names });
export const checkAddresses = async (api: ApiClient): Promise<Checked[]> =>
  (await api.post<{ addresses: Checked[] }>(`/api/appsites/${APP}/check`)).addresses;

/** RAST tells every window of an address that changed (`{app}`). */
export const SITE_EVENT = "app.site";
export const SETTINGS_EVENT = "webbrowser.settings";
export const isOurs = (data: unknown): boolean => (data as { app?: unknown } | null)?.app === APP;
