// The connection dialog: where the database is (Main), how to reach it
// through an SSH server (SSH), how TLS is checked (SSL), and how the window
// treats it (Options). Test tries the settings before they are saved.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { modal } from "../../core/ui";
import type { Connection, ConnectionInput, DbApi, Engine, SslMode } from "./api";
import { ENGINES, errorText, field, input, select, tabStrip, textarea } from "./common";

const SSL_HINTS: Record<SslMode, string> = {
  disable: "A plain connection, without TLS.",
  prefer: "TLS when the server offers it.",
  require: "Always TLS, with any certificate the server shows.",
  "verify-ca": "Always TLS, with a certificate signed by the CA below (or a public one).",
  "verify-full": "As verify-ca, and the certificate names this host.",
};

export function connectionDialog(
  ctx: AppContext,
  api: DbApi,
  existing: Connection | null,
  onSaved: (conn: Connection) => void,
): void {
  let engine: Engine = existing?.engine ?? "postgres";
  const clear = new Set<string>();

  // --- Main
  const engineButtons = (["postgres", "mysql", "sqlite"] as Engine[]).map((e) =>
    h("button", { class: "rdb-strip-tab", type: "button", onClick: () => setEngine(e) }, ENGINES[e].label),
  );
  const name = input({ value: existing?.name ?? "", placeholder: "Production database" });
  const host = input({ value: existing?.host ?? "", placeholder: "127.0.0.1" });
  const port = input({ value: existing ? String(existing.port) : "", placeholder: "5432" });
  port.inputMode = "numeric";
  const database = input({ value: existing?.database ?? "", placeholder: "postgres" });
  const user = input({ value: existing?.username ?? "", placeholder: "postgres", autocomplete: "off" });
  const password = input({
    type: "password",
    placeholder: existing?.hasPassword ? "Saved (leave empty to keep it)" : "",
    autocomplete: "new-password",
  });
  const file = input({ value: existing?.filePath ?? "", placeholder: "app.db" });
  const network = h("div", { class: "rdb-form-grid" },
    field("Host", host),
    field("Port", port),
    field("Database", database, "Empty: the server's list of databases"),
    field("User", user),
    field("Password", password),
  );
  const sqliteRow = field("File", file, "A name (kept with RAST DB Studio's data) or a full path on the server");
  const main = h("div", { class: "rdb-form" },
    existing ? h("div", { class: "rdb-form-engine" }, ENGINES[engine].label) : h("div", { class: "rdb-strip" }, ...engineButtons),
    field("Name", name),
    network,
    sqliteRow,
  );

  // --- SSH
  const ssh = existing?.ssh;
  const sshOn = h("input", { type: "checkbox" });
  sshOn.checked = ssh?.enabled ?? false;
  const sshHost = input({ value: ssh?.host ?? "", placeholder: "bastion.example.com" });
  const sshPort = input({ value: ssh ? String(ssh.port) : "22" });
  const sshUser = input({ value: ssh?.username ?? "", placeholder: "ubuntu" });
  const sshAuth = select([["password", "Password"], ["key", "Private key"]], ssh?.auth ?? "password");
  const sshPassword = input({ type: "password", placeholder: ssh?.hasPassword ? "Saved (leave empty to keep it)" : "", autocomplete: "new-password" });
  const sshKey = textarea("", ssh?.hasPrivateKey ? "Saved (paste a new key to replace it)" : "-----BEGIN OPENSSH PRIVATE KEY-----", 5);
  const sshPassphrase = input({ type: "password", placeholder: ssh?.hasPassphrase ? "Saved" : "Only for a key with a passphrase", autocomplete: "new-password" });
  const keyLine = h("div", { class: "rdb-hostkey" });
  const showHostKey = (key: string): void => {
    keyLine.replaceChildren();
    if (!key) {
      keyLine.append(h("span", { class: "rdb-muted" }, "The server's key is remembered at the first connection."));
      return;
    }
    const forget = h("button", { class: "btn btn-sm", type: "button", onClick: () => { clear.add("sshHostKey"); showHostKey(""); } }, "Forget");
    keyLine.append(h("span", {}, "Server key "), h("code", {}, key), forget);
  };
  showHostKey(ssh?.hostKey ?? "");
  const passwordRow = field("Password", sshPassword);
  const keyRows = h("div", { class: "rdb-form" }, field("Private key", sshKey), field("Passphrase", sshPassphrase));
  const sshFields = h("div", { class: "rdb-form" },
    h("div", { class: "rdb-form-grid" }, field("SSH server", sshHost), field("Port", sshPort), field("User", sshUser), field("Sign in with", sshAuth)),
    passwordRow,
    keyRows,
    keyLine,
  );
  const sshPane = h("div", { class: "rdb-form" },
    h("label", { class: "rdb-check" }, sshOn, h("span", {}, "Connect through an SSH server")),
    h("p", { class: "rdb-muted" }, "For a database that listens only on its own machine or a private network: RAST DB Studio signs in to the SSH server and reaches the database from there."),
    sshFields,
  );
  const syncSsh = (): void => {
    sshFields.hidden = !sshOn.checked;
    passwordRow.hidden = sshAuth.value !== "password";
    keyRows.hidden = sshAuth.value !== "key";
  };
  sshOn.addEventListener("change", syncSsh);
  sshAuth.addEventListener("change", syncSsh);

  // --- SSL
  const sslMode = select(
    (["disable", "prefer", "require", "verify-ca", "verify-full"] as SslMode[]).map((m) => [m, m]),
    existing?.sslMode ?? "prefer",
  );
  const sslHint = h("p", { class: "rdb-muted" });
  const ca = textarea(existing?.sslCa ?? "", "-----BEGIN CERTIFICATE----- (the server's CA)", 4);
  const cert = textarea("", existing?.hasSslCert ? "Saved (paste a new certificate to replace it)" : "-----BEGIN CERTIFICATE----- (only when the server asks for one)", 3);
  const key = textarea("", existing?.hasSslKey ? "Saved" : "-----BEGIN PRIVATE KEY-----", 3);
  const sslPane = h("div", { class: "rdb-form" },
    field("SSL mode", sslMode),
    sslHint,
    field("CA certificate", ca),
    field("Client certificate", cert),
    field("Client key", key),
  );
  const syncSsl = (): void => {
    sslHint.textContent = SSL_HINTS[sslMode.value as SslMode];
  };
  sslMode.addEventListener("change", syncSsl);

  // --- Options
  const kind = select([["", "None"], ["development", "Development"], ["test", "Test"], ["production", "Production"]], existing?.kind ?? "");
  const readOnly = h("input", { type: "checkbox" });
  readOnly.checked = existing?.readOnly ?? false;
  const folder = input({ value: existing?.folder ?? "", placeholder: "Customers" });
  const optionsPane = h("div", { class: "rdb-form" },
    field("Type", kind, "A colour in the list; Production asks before every change."),
    h("label", { class: "rdb-check" }, readOnly, h("span", {}, "Read-only: the database refuses changes made here")),
    field("Folder", folder, "Connections with the same folder are listed together."),
  );

  const status = h("div", { class: "rdb-test-status", ariaLive: "polite" });
  const tabs = tabStrip([
    { id: "main", label: "Main", pane: main },
    { id: "ssh", label: "SSH tunnel", pane: sshPane },
    { id: "ssl", label: "SSL", pane: sslPane },
    { id: "options", label: "Options", pane: optionsPane },
  ]);
  const body = h("div", { class: "rdb-dialog" }, tabs.el, main, sshPane, sslPane, optionsPane, status);

  function setEngine(next: Engine): void {
    engine = next;
    engineButtons.forEach((b, i) => b.classList.toggle("active", (["postgres", "mysql", "sqlite"] as Engine[])[i] === next));
    const meta = ENGINES[next];
    port.placeholder = String(meta.port);
    user.placeholder = meta.user;
    database.placeholder = meta.database || "(all)";
    network.hidden = next === "sqlite";
    sqliteRow.hidden = next !== "sqlite";
    const tabsEl = tabs.el.querySelectorAll<HTMLButtonElement>(".rdb-strip-tab");
    tabsEl.forEach((b, i) => {
      if (i > 0 && i < 3) b.hidden = next === "sqlite";
    });
  }

  function collect(): ConnectionInput {
    const out: ConnectionInput = {
      name: name.value.trim() || (engine === "sqlite" ? file.value.trim() : host.value.trim()) || ENGINES[engine].label,
      engine,
      host: host.value.trim(),
      port: Number(port.value) || 0,
      username: user.value.trim(),
      database: database.value.trim(),
      filePath: file.value.trim(),
      sslMode: sslMode.value as SslMode,
      sslCa: ca.value,
      kind: kind.value,
      readOnly: readOnly.checked,
      folder: folder.value.trim(),
      ssh: {
        enabled: sshOn.checked,
        host: sshHost.value.trim(),
        port: Number(sshPort.value) || 22,
        username: sshUser.value.trim(),
        auth: sshAuth.value as "password" | "key",
      },
      clear: [...clear],
    };
    if (password.value) out.password = password.value;
    if (cert.value.trim()) out.sslCert = cert.value;
    if (key.value.trim()) out.sslKey = key.value;
    if (out.ssh) {
      if (sshPassword.value) out.ssh.password = sshPassword.value;
      if (sshKey.value.trim()) out.ssh.privateKey = sshKey.value;
      if (sshPassphrase.value) out.ssh.passphrase = sshPassphrase.value;
    }
    if (!existing) {
      out.username = out.username || ENGINES[engine].user;
      out.database = out.database || ENGINES[engine].database;
    }
    return out;
  }

  setEngine(engine);
  syncSsh();
  syncSsl();

  modal({
    title: existing ? `Edit ${existing.name}` : "New connection",
    wide: true,
    within: ctx.root,
    body,
    actions: [
      {
        label: "Test",
        variant: "ghost",
        keepOpen: true,
        onClick: async () => {
          status.className = "rdb-test-status";
          status.textContent = "Connecting…";
          try {
            const answer = await api.testDraft({ ...collect(), id: existing?.id });
            status.className = "rdb-test-status ok";
            status.textContent = `Connected: ${answer.version} (${answer.elapsedMs} ms)`;
            if (answer.sshHostKey) status.append(h("div", { class: "rdb-muted" }, `SSH server key ${answer.sshHostKey}`));
          } catch (error) {
            status.className = "rdb-test-status bad";
            status.textContent = errorText(error);
          }
        },
      },
      { label: "Cancel", variant: "ghost", onClick: (close) => close() },
      {
        label: "Save",
        variant: "primary",
        keepOpen: true,
        onClick: async (close) => {
          try {
            const saved = existing ? await api.updateConnection(existing.id, collect()) : await api.createConnection(collect());
            close();
            onSaved(saved);
          } catch (error) {
            status.className = "rdb-test-status bad";
            status.textContent = errorText(error);
          }
        },
      },
    ],
  });
  setTimeout(() => (existing ? name : engine === "sqlite" ? file : host).focus(), 50);
}
