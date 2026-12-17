// A server's users (PostgreSQL roles, MySQL accounts): add one, change its
// password and rights, give it access to a database, or remove it.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { confirmDialog, modal } from "../../core/ui";
import type { Access, Connection, DbApi, DbUser } from "./api";
import { errorText, field, input, select } from "./common";

export function usersView(ctx: AppContext, api: DbApi, conn: Connection, databases: () => Promise<string[]>): { el: HTMLElement; refresh: () => Promise<void> } {
  const pg = conn.engine === "postgres";
  const list = h("div", { class: "rdb-users" });
  const detail = h("div", { class: "rdb-user-detail" }, h("div", { class: "rdb-empty-note" }, "Choose a user to see what it may do."));
  const addButton = h("button", { class: "btn btn-sm btn-primary", type: "button", onClick: () => userDialog(null) }, pg ? "Add role" : "Add user");
  const refreshButton = h("button", { class: "btn btn-sm", type: "button", onClick: () => void refresh() }, "Refresh");
  const el = h("div", { class: "rdb-pane" }, h("div", { class: "rdb-toolbar" }, addButton, refreshButton), h("div", { class: "rdb-split" }, list, detail));
  let users: DbUser[] = [];
  let selected = "";
  const keyOf = (u: DbUser): string => `${u.name}@${u.host}`;

  const guard = async (what: string): Promise<boolean> => {
    if (conn.readOnly) {
      ctx.toast.error(`${conn.name} is read-only`);
      return false;
    }
    if (conn.kind !== "production") return true;
    return confirmDialog({ title: `${what} on production?`, message: `${conn.name} is a production database.`, confirmLabel: what, danger: true, within: ctx.root });
  };

  async function refresh(): Promise<void> {
    try {
      users = await api.users(conn.id);
      list.replaceChildren(
        ...users.map((u) =>
          h("button", { class: `rdb-user-row${keyOf(u) === selected ? " active" : ""}`, type: "button", onClick: () => void show(u) },
            h("span", { class: "rdb-user-name" }, pg ? u.name : `${u.name}@${u.host}`),
            h("span", { class: "rdb-muted" }, [u.superuser ? "admin" : "", u.current ? "you" : "", pg && !u.canLogin ? "group" : ""].filter(Boolean).join(" · ")),
          ),
        ),
      );
      const still = users.find((u) => keyOf(u) === selected);
      if (still) void show(still);
      else if (selected) {
        selected = "";
        detail.replaceChildren(h("div", { class: "rdb-empty-note" }, "Choose a user to see what it may do."));
      }
    } catch (error) {
      list.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    }
  }

  async function show(u: DbUser): Promise<void> {
    selected = keyOf(u);
    list.querySelectorAll(".rdb-user-row").forEach((b, i) => b.classList.toggle("active", users[i] ? keyOf(users[i]) === selected : false));
    const rights = [
      u.superuser ? (pg ? "Superuser" : "All rights on the server") : "",
      u.createDb ? "Creates databases" : "",
      pg && u.createRole ? "Creates roles" : "",
      pg ? (u.canLogin ? "Signs in" : "Group role (members sign in)") : `Signs in with ${u.plugin || "a password"}`,
    ].filter(Boolean);
    const grants = h("pre", { class: "rdb-plan" }, "Loading…");
    const dbPick = h("select", { class: "input" });
    const access = select([["read", "Read"], ["write", "Read and write"], ["all", "Everything (owner-like)"], ["none", "None"]], "read");
    const give = h("button", { class: "btn btn-sm", type: "button" }, "Set access");
    give.addEventListener("click", async () => {
      if (!dbPick.value || !(await guard("Change access"))) return;
      give.disabled = true;
      try {
        await api.setAccess(conn.id, u.name, u.host, dbPick.value, access.value as Access);
        ctx.toast.success(`${u.name}: ${access.selectedOptions[0]?.textContent ?? ""} on ${dbPick.value}`);
        void loadGrants();
      } catch (error) {
        ctx.toast.error(errorText(error));
      } finally {
        give.disabled = false;
      }
    });
    const edit = h("button", { class: "btn btn-sm", type: "button", onClick: () => userDialog(u) }, "Edit");
    const remove = h("button", { class: "btn btn-sm btn-danger", type: "button", disabled: u.current, title: u.current ? "This connection signs in as this user" : "" }, "Remove");
    remove.addEventListener("click", async () => {
      const ok = await confirmDialog({ title: `Remove ${u.name}?`, message: pg ? "The role is dropped. Objects it owns must be given to another role first." : "The account and its rights are removed.", confirmLabel: "Remove", danger: true, requireTyped: conn.kind === "production" ? u.name : undefined, within: ctx.root });
      if (!ok) return;
      try {
        await api.dropUser(conn.id, u.name, u.host);
        await refresh();
      } catch (error) {
        ctx.toast.error(errorText(error));
      }
    });
    detail.replaceChildren(
      h("div", { class: "rdb-toolbar" }, h("h3", { class: "rdb-grow" }, pg ? u.name : `${u.name}@${u.host}`), edit, remove),
      h("ul", { class: "rdb-facts" }, ...rights.map((r) => h("li", {}, r)), ...(u.memberOf.length ? [h("li", {}, `Member of ${u.memberOf.join(", ")}`)] : [])),
      h("h4", {}, "Access to a database"),
      h("div", { class: "rdb-toolbar" }, dbPick, access, give),
      h("p", { class: "rdb-muted" }, pg ? "Read: SELECT on every table of every schema. Read and write: also INSERT, UPDATE, DELETE. Everything: all rights, also on tables made later." : "Read: SELECT. Read and write: also INSERT, UPDATE, DELETE. Everything: ALL PRIVILEGES on the database."),
      h("h4", {}, "Rights now"),
      grants,
    );
    void databases().then((names) => {
      dbPick.replaceChildren(...names.map((n) => h("option", { value: n }, n)));
    });
    const loadGrants = async (): Promise<void> => {
      try {
        const lines = await api.grants(conn.id, u.name, u.host);
        grants.textContent = lines.length ? lines.join("\n") : "Rights on databases show here once given.";
      } catch (error) {
        grants.textContent = errorText(error);
      }
    };
    void loadGrants();
  }

  function userDialog(u: DbUser | null): void {
    const name = input({ value: u?.name ?? "", placeholder: "app_user" });
    name.disabled = u !== null;
    const host = input({ value: u?.host ?? "%", placeholder: "%" });
    host.disabled = u !== null;
    const password = input({ type: "password", placeholder: u ? "Leave empty to keep it" : "", autocomplete: "new-password" });
    const check = (label: string, on: boolean): { box: HTMLInputElement; el: HTMLElement } => {
      const box = h("input", { type: "checkbox" });
      box.checked = on;
      return { box, el: h("label", { class: "rdb-check" }, box, h("span", {}, label)) };
    };
    const login = check("Signs in (off: a group role)", u?.canLogin ?? true);
    const superuser = check(pg ? "Superuser" : "All rights on the server (with GRANT OPTION)", u?.superuser ?? false);
    const createDb = check("Creates databases", u?.createDb ?? false);
    const createRole = check("Creates roles", u?.createRole ?? false);
    const error = h("div", { class: "rdb-test-status bad" });
    const body = h("div", { class: "rdb-form" },
      h("div", { class: "rdb-form-grid" }, field("Name", name), ...(pg ? [] : [field("From host", host, "% is any host; localhost only this machine")])),
      field("Password", password),
      ...(pg ? [login.el, superuser.el, createDb.el, createRole.el] : u ? [] : [superuser.el, createDb.el]),
      error,
    );
    modal({
      title: u ? `Edit ${u.name}` : pg ? "New role" : "New user",
      within: ctx.root,
      body,
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: u ? "Save" : "Add",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            if (!(await guard(u ? "Change" : "Add"))) return;
            const payload: Record<string, unknown> = { name: name.value.trim(), host: pg ? "" : host.value.trim() || "%", password: password.value };
            if (pg) {
              payload.canLogin = login.box.checked;
              payload.superuser = superuser.box.checked;
              payload.createDb = createDb.box.checked;
              payload.createRole = createRole.box.checked;
            } else if (!u) {
              payload.superuser = superuser.box.checked;
              payload.createDb = createDb.box.checked;
            }
            try {
              if (u) await api.updateUser(conn.id, payload);
              else await api.createUser(conn.id, payload);
              selected = `${payload.name}@${payload.host}`;
              close();
              await refresh();
            } catch (err) {
              error.textContent = errorText(err);
            }
          },
        },
      ],
    });
  }

  void refresh();
  return { el, refresh };
}
