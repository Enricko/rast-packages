// What a restore will do to the database it goes into, and how one under way
// reads: words only, so both are tested without a window.

import type { Restore } from "./api";

export type TargetState = "new" | "empty" | "full" | "unknown";

/** The database a restore goes into, from what its server has. `tables` is null while that is unknown. */
export function targetState(name: string, databases: readonly string[] | null, tables: number | null): TargetState {
  if (!name.trim() || !databases) return "unknown";
  if (!databases.includes(name.trim())) return "new";
  if (tables === null) return "unknown";
  return tables > 0 ? "full" : "empty";
}

export function targetText(name: string, state: TargetState, tables: number | null): string {
  const db = name.trim();
  switch (state) {
    case "new": return `${db} is new: it is made first.`;
    case "empty": return `${db} is there, with no tables yet.`;
    case "full": return `${db} has ${tables} ${tables === 1 ? "table" : "tables"} now.`;
    default: return db ? "Looking at what is there…" : "Type the database's name; a new name makes a new database.";
  }
}

/** What keeping the tables means, for each engine. */
export function keepText(engine: Restore["engine"]): string {
  return engine === "postgres"
    ? "Good for adding to it. A table of the same name stops the restore, and everything stays as it was."
    : "Tables of the same name are made again, the others stay. It stops where an old table depends on a new one.";
}

/** Where a restore is, in a few words. */
export function restoreState(r: Pick<Restore, "status" | "step" | "percent" | "database">): string {
  if (r.status === "done") return "Restored";
  if (r.status === "cancelled") return "Stopped";
  if (r.status === "failed") return "Failed";
  if (r.step === "saving") return `Backing up what ${r.database || "the file"} has now`;
  if (r.step === "starting") return "Starting";
  if (r.step === "finishing") return "Finishing";
  return `Restoring, ${r.percent}%`;
}

/** How long it ran: "40 s", "12 min", "2 h 5 min". */
export function tookText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  return min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min / 60} h`;
}
