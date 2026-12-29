import assert from "node:assert/strict";
import test from "node:test";

import { cellValue, columnName, detectDelimiter, guessType, parseCsv, sqlType } from "../src/apps/rast-db/csv";
import { columnY, layoutErd, relatedNeighborhood, type ForeignKey } from "../src/apps/rast-db/erd";
import { analyzeSqlDump, detectImportFormat, parseJsonImport, stripTransactionWrappers } from "../src/apps/rast-db/import-data";
import { jumpMatches, jumpScore, type JumpEntry } from "../src/apps/rast-db/jump";
import { buildSelectSql, emptyBuilderState, suggestJoins } from "../src/apps/rast-db/query-builder";
import { diffSchemas, generateMigrationSql } from "../src/apps/rast-db/schema-diff";
import { keepText, restoreState, targetState, targetText, tookText } from "../src/apps/rast-db/restore-plan";
import {
  formatFilterLabel,
  generateDeleteSql,
  generateInsertSql,
  generateSelectSql,
  generateUpdateSql,
  prettyJson,
  toMarkdownTable,
  upsertFilter,
  whereClause,
} from "../src/apps/rast-db/table-sql";
import { computeColumnStats, detectChartSpec, formatSql, parseJsonSafe } from "../src/apps/rast-db/workbench-utils";
import { changesData, completionPlace, errorSpot, type MapTable, splitStatements, statementAt, stripComments, suggest, tableAliases, tokenize } from "../src/apps/rast-db/sqltext";

test("a script splits at semicolons outside strings, comments and dollar quotes", () => {
  const sql = "SELECT 'a;b';\n-- c;d\nSELECT \"x;y\" FROM t; /* e; */ SELECT 1";
  assert.deepEqual(
    splitStatements(sql, "postgres").map((s) => s.text),
    ["SELECT 'a;b'", "-- c;d\nSELECT \"x;y\" FROM t", "/* e; */ SELECT 1"],
  );
  const fn = "CREATE FUNCTION f() RETURNS int AS $body$ BEGIN; RETURN 1; END $body$ LANGUAGE plpgsql; SELECT f();";
  assert.equal(splitStatements(fn, "postgres").length, 2);
  // MySQL: backslash escapes, # comments and backticks.
  const my = "SELECT 'it\\'s;'; # x;\nSELECT `a;b` FROM t";
  assert.deepEqual(splitStatements(my, "mysql").map((s) => s.text), ["SELECT 'it\\'s;'", "# x;\nSELECT `a;b` FROM t"]);
  // Only comments or blanks are not statements.
  assert.equal(splitStatements("  ;  -- nothing\n; ", "postgres").length, 0);
});

test("statement offsets point into the script", () => {
  const sql = "  SELECT 1;\n\nSELECT 2 ;";
  for (const s of splitStatements(sql, "sqlite")) assert.equal(sql.slice(s.start, s.end), s.text);
});

test("the statement at the cursor, also just after its semicolon", () => {
  const sql = "SELECT 1;\nSELECT 2;\n\nSELECT 3";
  assert.equal(statementAt(sql, 3, "postgres")?.text, "SELECT 1");
  assert.equal(statementAt(sql, sql.indexOf("2"), "postgres")?.text, "SELECT 2");
  // On the blank line after "SELECT 2;": the statement before it.
  assert.equal(statementAt(sql, sql.indexOf("\n\n") + 1, "postgres")?.text, "SELECT 2");
  assert.equal(statementAt(sql, sql.length, "postgres")?.text, "SELECT 3");
  assert.equal(statementAt("   ", 1, "postgres"), null);
});

test("tokens cover the whole text and colour what they should", () => {
  const sql = "select id, 'x''y' -- c\nfrom \"T\" where n > 1.5e3 and p = $1";
  const tokens = tokenize(sql, "postgres");
  assert.equal(tokens.map((t) => t.text).join(""), sql);
  const kinds = (k: string): string[] => tokens.filter((t) => t.kind === k).map((t) => t.text);
  assert.deepEqual(kinds("keyword"), ["select", "from", "where", "and"]);
  assert.deepEqual(kinds("string"), ["'x''y'"]);
  assert.deepEqual(kinds("comment"), ["-- c\n"]);
  assert.deepEqual(kinds("quoted"), ['"T"']);
  assert.deepEqual(kinds("number"), ["1.5e3"]);
  assert.deepEqual(kinds("param"), ["$1"]);
  // An unclosed string still ends at the end of the text.
  assert.equal(tokenize("select 'abc", "mysql").map((t) => t.text).join(""), "select 'abc");
});

test("comments go, strings stay", () => {
  assert.equal(stripComments("a -- x\nb /* y */ c '-- z'", "postgres"), "a  b   c '-- z'");
});

const MAP: MapTable[] = [
  { schema: "public", name: "users", kind: "table", columns: [
    { name: "id", dataType: "bigint", nullable: false, primaryKey: true },
    { name: "name", dataType: "text", nullable: true, primaryKey: false },
    { name: "Email", dataType: "text", nullable: true, primaryKey: false },
  ] },
  { schema: "public", name: "orders", kind: "table", columns: [
    { name: "id", dataType: "bigint", nullable: false, primaryKey: true },
    { name: "user_id", dataType: "bigint", nullable: false, primaryKey: false },
  ] },
  { schema: "sales", name: "user_totals", kind: "view", columns: [] },
];

test("aliases name their tables", () => {
  const a = tableAliases("SELECT u.id FROM public.users AS u JOIN orders o ON o.user_id = u.id WHERE 1");
  assert.equal(a.get("u"), "users");
  assert.equal(a.get("o"), "orders");
  assert.equal(a.get("users"), "users");
  assert.equal(a.has("on"), false);
  assert.equal(tableAliases('UPDATE "orders" SET x = 1').get("orders"), "orders");
});

test("completion after a dot lists that table's columns", () => {
  const sql = "SELECT u.na FROM users u";
  const place = completionPlace(sql, sql.indexOf(" FROM"));
  assert.deepEqual(place, { prefix: "na", start: 9, qualifier: "u" });
  const out = suggest(MAP, sql, place, "postgres");
  assert.equal(out[0]?.label, "name");
  assert.equal(out[0]?.kind, "column");
  // A schema before the dot: its tables.
  const s2 = "SELECT * FROM sales.";
  assert.deepEqual(suggest(MAP, s2, completionPlace(s2, s2.length), "postgres").map((x) => x.label), ["user_totals"]);
});

test("completion of a bare word: columns of tables in use, then tables, then keywords", () => {
  const sql = "SELECT us FROM orders";
  const out = suggest(MAP, sql, completionPlace(sql, 9), "postgres");
  assert.equal(out[0]?.label, "user_id");
  assert.ok(out.some((x) => x.label === "users" && x.kind === "table"));
  assert.ok(out.some((x) => x.label === "USING" && x.kind === "keyword"));
  // Names that need quotes get them.
  const e = "SELECT Em FROM users";
  assert.equal(suggest(MAP, e, completionPlace(e, 9), "postgres")[0]?.insert, '"Email"');
  assert.equal(suggest(MAP, e, completionPlace(e, 9), "mysql")[0]?.insert, "Email");
});

test("which statements change data", () => {
  assert.equal(changesData("SELECT * FROM t", "postgres"), false);
  assert.equal(changesData("  -- hi\n explain select 1", "postgres"), false);
  assert.equal(changesData("WITH x AS (SELECT 1) SELECT * FROM x", "postgres"), false);
  assert.equal(changesData("WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x", "postgres"), true);
  assert.equal(changesData("WITH x AS (SELECT 'delete') SELECT 1", "postgres"), false);
  assert.equal(changesData("update t set a = 1", "mysql"), true);
  assert.equal(changesData("DROP TABLE t", "sqlite"), true);
});

test("CSV: quotes, doubled quotes, line breaks in cells, CRLF and a BOM", () => {
  const text = "﻿a,b,c\r\n1,\"x, y\",\"he said \"\"hi\"\"\"\r\n2,\"two\nlines\",\r\n";
  assert.deepEqual(parseCsv(text), [
    ["a", "b", "c"],
    ["1", "x, y", 'he said "hi"'],
    ["2", "two\nlines", ""],
  ]);
  assert.deepEqual(parseCsv("a;b\n1;2", ";"), [["a", "b"], ["1", "2"]]);
  assert.deepEqual(parseCsv("x\ny", ",", 1), [["x"]]);
  assert.deepEqual(parseCsv("last,row"), [["last", "row"]]);
});

test("CSV: the delimiter that splits rows evenly", () => {
  assert.equal(detectDelimiter("a;b;c\n1;2;3\n4;5;6"), ";");
  assert.equal(detectDelimiter("a\tb\n1\t2"), "\t");
  assert.equal(detectDelimiter("name,note\nAnn,\"a; b; c\"\nBo,x"), ",");
  assert.equal(detectDelimiter("one column\nonly"), ",");
});

test("CSV: column types from the values", () => {
  assert.equal(guessType(["1", "-20", ""]), "integer");
  assert.equal(guessType(["007"]), "text");
  assert.equal(guessType(["1.5", "2", "3e4"]), "decimal");
  assert.equal(guessType(["true", "no", "T"]), "boolean");
  assert.equal(guessType(["2026-12-17"]), "date");
  assert.equal(guessType(["2026-12-17 10:00:00", "2026-12-18"]), "timestamp");
  assert.equal(guessType(["2026-12-17T10:00:00Z"]), "timestamp");
  assert.equal(guessType(["abc", "1"]), "text");
  assert.equal(guessType(["", " "]), "text");
  assert.equal(sqlType("timestamp", "postgres"), "TIMESTAMPTZ");
  assert.equal(sqlType("boolean", "mysql"), "TINYINT(1)");
  assert.equal(columnName("  ", 2), "column_3");
  assert.equal(columnName(" Price ", 0), "Price");
  assert.equal(cellValue("", true, "text", "postgres"), null);
  assert.equal(cellValue("", false, "text", "postgres"), "");
  assert.equal(cellValue("yes", true, "boolean", "mysql"), "1");
  assert.equal(cellValue("yes", true, "boolean", "postgres"), "yes");
});

test("ER layout puts referenced tables to the left and links the right columns", () => {
  const keys: ForeignKey[] = [
    { name: "orders_user", schema: "public", table: "orders", columns: ["user_id"], refSchema: "public", refTable: "users", refColumns: ["id"] },
  ];
  const tables = MAP.filter((t) => t.schema === "public");
  const layout = layoutErd([...tables, { schema: "public", name: "loose", kind: "table", columns: [] }], keys);
  const users = layout.nodes.find((n) => n.table.name === "users");
  const orders = layout.nodes.find((n) => n.table.name === "orders");
  const loose = layout.nodes.find((n) => n.table.name === "loose");
  assert.ok(users && orders && loose);
  assert.ok(users.x + users.w < orders.x, "users is left of orders");
  assert.ok(loose.x > orders.x, "tables without keys come last");
  assert.equal(layout.edges.length, 1);
  assert.equal(columnY(orders, "user_id"), 30 + 20 + 10);
  assert.match(layout.edges[0]?.path ?? "", /^M \d+(\.\d+)? \d+/);
  assert.ok(layout.width > orders.x + orders.w);
  // Keys to tables outside the map are left out; cycles still lay out.
  const cyc = layoutErd(tables, [
    ...keys,
    { name: "back", schema: "public", table: "users", columns: ["id"], refSchema: "public", refTable: "orders", refColumns: ["id"] },
    { name: "gone", schema: "public", table: "users", columns: ["id"], refSchema: "x", refTable: "missing", refColumns: ["id"] },
  ]);
  assert.equal(cyc.edges.length, 2);
  assert.equal(cyc.nodes.length, 2);
});

const entry = (name: string, database: string, kind: JumpEntry["kind"] = "table", place: JumpEntry["place"] = "mine"): JumpEntry => ({
  place,
  kind,
  name,
  path: `${database} · My MySQL`,
  connId: "my-mysql",
  database,
  schema: database,
  tableKind: "table",
  rows: null,
  engine: "mysql",
});

test("Go to a table: the name as typed first, then its start, a word, anywhere, the letters in order", () => {
  assert.equal(jumpScore("customers", "customers"), 100);
  assert.ok(jumpScore("customers", "cust") > jumpScore("old_customers", "cust"));
  assert.ok(jumpScore("old_customers", "cust") > jumpScore("bigcustomers", "cust"));
  assert.ok(jumpScore("bigcustomers", "cust") > jumpScore("cxustomers", "cst"));
  assert.ok(jumpScore("customers", "cst") > 0);
  assert.equal(jumpScore("orders", "cust"), 0);
  assert.equal(jumpScore("Customers", "CUST"), jumpScore("customers", "cust"));
});

test("Go to a table: tables before databases, and db.table narrows to one database", () => {
  const all = [entry("shop", "shop", "database"), entry("shop_items", "shop"), entry("customers", "shop"), entry("customers", "crm"), entry("orders", "shop")];
  const shop = jumpMatches(all, "shop", 10);
  assert.equal(shop[0]?.name, "shop");
  assert.equal(shop[1]?.name, "shop_items");
  const crm = jumpMatches(all, "crm.cust", 10);
  assert.equal(crm[0]?.database, "crm");
  assert.equal(crm[0]?.name, "customers");
  assert.equal(jumpMatches(all, "crm cust", 10)[0]?.database, "crm");
  assert.deepEqual(jumpMatches(all, "zzz", 10), []);
  assert.equal(jumpMatches(all, "o", 2).length, 2);
});

test("table SQL generators quote identifiers per engine and escape literals", () => {
  assert.equal(
    generateSelectSql("postgres", "sales", "orders", ["id", "note"], { id: "7" }),
    'SELECT "id", "note"\nFROM "sales"."orders"\nWHERE "id" = \'7\'\nLIMIT 100;\n',
  );
  assert.equal(
    generateInsertSql("mysql", "shop", "users", ["id", "name"], { id: "1", name: "O'Hara" }),
    "INSERT INTO `users` (`id`, `name`)\nVALUES ('1', 'O''Hara');\n",
  );
  assert.equal(
    generateUpdateSql("sqlite", "main", "users", ["id", "name", "role"], { id: "1" }, { id: "1", name: "Ada", role: null }),
    'UPDATE "users"\nSET\n  "name" = \'Ada\',\n  "role" = NULL\nWHERE "id" = \'1\';\n',
  );
  assert.equal(
    generateDeleteSql("postgres", "public", "users", { id: "1" }),
    'DELETE FROM "users"\nWHERE "id" = \'1\';\n',
  );
  assert.equal(whereClause("postgres", { a: null, b: "x" }), '"a" IS NULL AND "b" = \'x\'');
});

test("Markdown export, filter chips and JSON pretty-printer", () => {
  assert.equal(
    toMarkdownTable(["id", "note"], [{ id: "1", note: "a | b\nc" }, { id: "2", note: null }]),
    "| id | note |\n| --- | --- |\n| 1 | a \\| b c |\n| 2 | NULL |\n",
  );
  assert.equal(formatFilterLabel({ column: "status", op: "eq", value: "active" }), "status = active");
  assert.equal(formatFilterLabel({ column: "deleted_at", op: "is_null", value: "" }), "deleted_at IS NULL");
  const f1 = upsertFilter([], { column: "status", op: "eq", value: "active" });
  const f2 = upsertFilter(f1, { column: "status", op: "eq", value: "paused" });
  assert.deepEqual(f2, [{ column: "status", op: "eq", value: "paused" }]);
  assert.equal(prettyJson('{"a":1}'), '{\n  "a": 1\n}');
  assert.equal(prettyJson("plain text"), null);
});

test("SQL formatter preserves string literals and formats major clauses", () => {
  const formatted = formatSql("select id, name from users where status = 'from where' and active = 1 order by id desc limit 10;");
  assert.equal(
    formatted,
    "SELECT id, name\nFROM users\nWHERE status = 'from where'\n  AND active = 1\nORDER BY id desc\nLIMIT 10;\n",
  );
});

test("column statistics, chart series detection, and JSON parser", () => {
  const stats = computeColumnStats(
    [{ price: 10 }, { price: 20 }, { price: 10 }, { price: null }],
    "price",
  );
  assert.equal(stats.total, 4);
  assert.equal(stats.nonNull, 3);
  assert.equal(stats.nulls, 1);
  assert.equal(stats.distinct, 2);
  assert.equal(stats.min, 10);
  assert.equal(stats.max, 20);
  assert.equal(stats.topValues[0]?.label, "10");
  assert.equal(stats.topValues[0]?.count, 2);

  const chart = detectChartSpec(["month", "orders", "revenue"], [
    ["Jan", 12, "1200.5"],
    ["Feb", 18, "1950.0"],
  ]);
  assert.deepEqual(chart, { labelCol: 0, numericCols: [1, 2] });
  assert.equal(detectChartSpec(["a", "b"], [["x", "y"]]), null);

  assert.deepEqual(parseJsonSafe('{"ok":true}'), { ok: true });
  assert.equal(parseJsonSafe("hello"), null);
});

test("visual query builder generates dialect-correct SQL and suggests FK joins", () => {
  const schemaMap = {
    tables: [
      {
        schema: "public",
        name: "users",
        kind: "table",
        columns: [
          { name: "id", dataType: "bigint", primaryKey: true },
          { name: "email", dataType: "text", primaryKey: false },
        ],
      },
      {
        schema: "public",
        name: "orders",
        kind: "table",
        columns: [
          { name: "id", dataType: "bigint", primaryKey: true },
          { name: "user_id", dataType: "bigint", primaryKey: false },
          { name: "total", dataType: "numeric", primaryKey: false },
        ],
      },
    ],
    foreignKeys: [
      {
        name: "orders_user_fk",
        schema: "public",
        table: "orders",
        columns: ["user_id"],
        refSchema: "public",
        refTable: "users",
        refColumns: ["id"],
      },
    ],
    truncated: false,
  };

  const state = emptyBuilderState({ schema: "public", table: "orders" });
  const suggested = suggestJoins(schemaMap, [state.base!]);
  assert.equal(suggested.length, 1);
  assert.equal(suggested[0]?.table, "users");
  assert.equal(suggested[0]?.leftCol, "user_id");
  assert.equal(suggested[0]?.rightCol, "id");

  state.joins.push({
    id: "j1",
    type: "LEFT",
    schema: "public",
    table: "users",
    alias: "u",
    leftAlias: state.base!.alias,
    leftCol: "user_id",
    rightCol: "id",
  });
  state.select.push(
    { id: "c1", tableAlias: "u", column: "email", aggregate: "", alias: "" },
    { id: "c2", tableAlias: state.base!.alias, column: "total", aggregate: "SUM", alias: "revenue" },
  );
  state.where.push(
    { id: "w1", conj: "AND", tableAlias: "u", column: "email", op: "ilike", value: "%@example.com" },
    { id: "w2", conj: "AND", tableAlias: state.base!.alias, column: "total", op: "gte", value: "50" },
  );
  state.groupBy.push({ tableAlias: "u", column: "email" });
  state.orderBy.push({ id: "o1", tableAlias: state.base!.alias, column: "total", dir: "DESC" });
  state.limit = 25;
  state.offset = 10;

  const pg = buildSelectSql(state, "postgres");
  assert.match(pg, /SELECT "u"\."email", SUM\("o"\."total"\) AS "revenue"/);
  assert.match(pg, /LEFT JOIN "users" AS "u" ON "o"\."user_id" = "u"\."id"/);
  assert.match(pg, /WHERE "u"\."email" ILIKE '%@example\.com'/);
  assert.match(pg, /GROUP BY "u"\."email"/);
  assert.match(pg, /LIMIT 25\nOFFSET 10;/);

  const mysql = buildSelectSql(state, "mysql");
  assert.match(mysql, /SELECT `u`\.`email`, SUM\(`o`\.`total`\) AS `revenue`/);
  assert.match(mysql, /LOWER\(`u`\.`email`\) LIKE LOWER\('%@example\.com'\)/);
});

test("unified import parses JSON, NDJSON, and analyzes SQL dumps", () => {
  assert.equal(detectImportFormat("dump.sql", ""), "sql");
  assert.equal(detectImportFormat("rows.ndjson", ""), "json");
  assert.equal(detectImportFormat("data.txt", '[{"id":1}]'), "json");
  assert.equal(detectImportFormat("script.txt", "CREATE TABLE a (id INT);"), "sql");

  const wrapped = parseJsonImport('{"data":[{"id":1,"meta":{"k":"v"}},{"id":2,"name":"Bob"}]}');
  assert.equal(wrapped.format, "json");
  assert.deepEqual(wrapped.columns, ["id", "meta", "name"]);
  assert.equal(wrapped.guesses[1], "json");
  assert.equal(wrapped.rows[0]?.[1], '{"k":"v"}');
  assert.equal(wrapped.rows[1]?.[1], null);

  const ndjson = parseJsonImport('{"a":1,"ok":true}\n{"a":2,"ok":false}\n');
  assert.equal(ndjson.format, "ndjson");
  assert.equal(ndjson.rows.length, 2);

  const dump = analyzeSqlDump(
    "BEGIN;\nDROP TABLE IF EXISTS t;\nCREATE TABLE t (id INT);\nINSERT INTO t VALUES (1);\nCOMMIT;\n",
    "postgres",
  );
  assert.equal(dump.statements.length, 5);
  assert.equal(dump.destructiveCount, 1);
  assert.equal(dump.counts.ddl, 1);
  assert.equal(dump.counts.insert, 1);
  assert.equal(dump.hasExplicitTx, true);
  assert.equal(stripTransactionWrappers(dump.statements).length, 3);
});

test("interactive ERD compact mode and relationship neighborhood", () => {
  const tables: MapTable[] = [
    {
      schema: "public",
      name: "users",
      kind: "table",
      columns: [
        { name: "id", dataType: "bigint", primaryKey: true },
        { name: "bio", dataType: "text", primaryKey: false },
        { name: "notes", dataType: "text", primaryKey: false },
      ],
    },
    {
      schema: "public",
      name: "orders",
      kind: "table",
      columns: [
        { name: "id", dataType: "bigint", primaryKey: true },
        { name: "user_id", dataType: "bigint", primaryKey: false },
        { name: "memo", dataType: "text", primaryKey: false },
      ],
    },
    {
      schema: "public",
      name: "audit_logs",
      kind: "table",
      columns: [{ name: "id", dataType: "bigint", primaryKey: true }],
    },
  ];
  const fks: ForeignKey[] = [
    {
      name: "fk_orders_user",
      schema: "public",
      table: "orders",
      columns: ["user_id"],
      refSchema: "public",
      refTable: "users",
      refColumns: ["id"],
    },
  ];
  const compact = layoutErd(tables, fks, { compact: true, linkedOnly: true });
  assert.equal(compact.nodes.length, 2);
  const ordersNode = compact.nodes.find((n) => n.table.name === "orders");
  assert.deepEqual(ordersNode?.visibleColumns.map((c) => c.name), ["id", "user_id"]);

  const hood = relatedNeighborhood(compact, "public.users");
  assert.equal(hood.nodes.has("public.users"), true);
  assert.equal(hood.nodes.has("public.orders"), true);
  assert.equal(hood.edges.size, 1);
});

test("schema diff detects added/changed/removed tables and generates migration SQL", () => {
  const src = {
    tables: [
      {
        schema: "public",
        name: "users",
        kind: "table",
        columns: [
          { name: "id", dataType: "bigint", primaryKey: true },
          { name: "email", dataType: "varchar(320)", primaryKey: false },
          { name: "active", dataType: "boolean", primaryKey: false },
        ],
      },
      {
        schema: "public",
        name: "invoices",
        kind: "table",
        columns: [
          { name: "id", dataType: "bigint", primaryKey: true },
          { name: "user_id", dataType: "bigint", primaryKey: false },
        ],
      },
    ],
    foreignKeys: [
      {
        name: "fk_inv_user",
        schema: "public",
        table: "invoices",
        columns: ["user_id"],
        refSchema: "public",
        refTable: "users",
        refColumns: ["id"],
      },
    ],
    truncated: false,
  };
  const tgt = {
    tables: [
      {
        schema: "public",
        name: "users",
        kind: "table",
        columns: [
          { name: "id", dataType: "bigint", primaryKey: true },
          { name: "email", dataType: "text", primaryKey: false },
          { name: "legacy_col", dataType: "text", primaryKey: false },
        ],
      },
      {
        schema: "public",
        name: "old_temp",
        kind: "table",
        columns: [{ name: "id", dataType: "integer", primaryKey: true }],
      },
    ],
    foreignKeys: [],
    truncated: false,
  };

  const diff = diffSchemas(src, tgt, "public", "public");
  assert.equal(diff.addedCount, 1);
  assert.equal(diff.changedCount, 1);
  assert.equal(diff.removedCount, 1);

  const safeSql = generateMigrationSql(diff, "postgres", { includeDrops: false });
  assert.match(safeSql, /CREATE TABLE "invoices"/);
  assert.match(safeSql, /ADD COLUMN "active" boolean/);
  assert.match(safeSql, /ALTER COLUMN "email" TYPE varchar\(320\)/);
  assert.match(safeSql, /ADD CONSTRAINT "fk_inv_user" FOREIGN KEY/);
  assert.doesNotMatch(safeSql, /DROP TABLE "old_temp"/);

  const dropSql = generateMigrationSql(diff, "postgres", { includeDrops: true });
  assert.match(dropSql, /DROP TABLE "old_temp";/);
  assert.match(dropSql, /DROP COLUMN "legacy_col";/);
});

const mapOf = (columns: Array<Partial<MapTable["columns"][number]>>, keys: object[] = [], more: Partial<MapTable> = {}) =>
  ({ tables: [{ schema: "public", name: "t", kind: "table", columns, ...more }], foreignKeys: keys, truncated: false }) as unknown as Parameters<typeof diffSchemas>[0];
const migrate = (from: Parameters<typeof diffSchemas>[0], to: Parameters<typeof diffSchemas>[0], engine: "postgres" | "mysql" | "sqlite", includeDrops = false) =>
  generateMigrationSql(diffSchemas(from, to), engine, { includeDrops });

test("a migration changes a MySQL column with all that belongs to it", () => {
  const old = mapOf([{ name: "id", dataType: "int", definition: "int NOT NULL AUTO_INCREMENT" }]);
  const now = mapOf([{ name: "id", dataType: "bigint", definition: "bigint NOT NULL AUTO_INCREMENT COMMENT 'Key'" }]);
  assert.equal(migrate(now, old, "mysql"), "ALTER TABLE `t` MODIFY COLUMN `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Key';\n");
  assert.match(migrate(now, now, "mysql"), /identical/);
  // The type alone is the same.
  const named = mapOf([{ name: "id", dataType: "int", definition: "int NOT NULL" }]);
  assert.equal(migrate(named, old, "mysql"), "ALTER TABLE `t` MODIFY COLUMN `id` int NOT NULL;\n");
});

test("a migration changes PostgreSQL's type, default and NOT NULL in the order that works", () => {
  const old = mapOf([{ name: "n", dataType: "text", nullable: true, definition: "text DEFAULT '0'::text", defaultValue: "'0'::text" }]);
  const now = mapOf([{ name: "n", dataType: "integer", nullable: false, definition: "integer DEFAULT 0 NOT NULL", defaultValue: "0" }]);
  assert.deepEqual(migrate(now, old, "postgres").trim().split("\n\n"), [
    'ALTER TABLE "t" ALTER COLUMN "n" DROP DEFAULT;',
    'ALTER TABLE "t" ALTER COLUMN "n" TYPE integer USING "n"::integer;',
    'ALTER TABLE "t" ALTER COLUMN "n" SET DEFAULT 0;',
    'ALTER TABLE "t" ALTER COLUMN "n" SET NOT NULL;',
  ]);
  // Capitals in a default count.
  const big = mapOf([{ name: "n", dataType: "text", nullable: true, definition: "text DEFAULT 'A'::text", defaultValue: "'A'::text" }]);
  const small = mapOf([{ name: "n", dataType: "text", nullable: true, definition: "text DEFAULT 'a'::text", defaultValue: "'a'::text" }]);
  assert.equal(migrate(big, small, "postgres"), `ALTER TABLE "t" ALTER COLUMN "n" SET DEFAULT 'A'::text;\n`);
  // A sequence of its own is made with the column; later that is a person's work.
  const serial = mapOf([{ name: "n", dataType: "integer", nullable: false, definition: "serial NOT NULL" }]);
  const plain = mapOf([{ name: "n", dataType: "integer", nullable: false, definition: "integer NOT NULL" }]);
  assert.match(migrate(serial, plain, "postgres"), /^-- n is "integer NOT NULL" and becomes "serial NOT NULL"/);
  const wide = mapOf([{ name: "n", dataType: "bigint", nullable: false, definition: "bigserial NOT NULL" }]);
  assert.equal(migrate(wide, serial, "postgres"), 'ALTER TABLE "t" ALTER COLUMN "n" TYPE bigint USING "n"::bigint;\n');
});

test("a migration keeps a foreign key's rules, and replaces the key when they change", () => {
  const id = [{ name: "id", dataType: "int" }];
  const fk = (onDelete: string) => ({ name: "k", schema: "public", table: "t", columns: ["id"], refSchema: "public", refTable: "o", refColumns: ["id"], onDelete, onUpdate: "NO ACTION" });
  const sql = migrate(mapOf(id, [fk("CASCADE")]), mapOf(id, [fk("NO ACTION")]), "mysql");
  assert.deepEqual(sql.trim().split("\n\n"), [
    "ALTER TABLE `t` DROP FOREIGN KEY `k`;",
    "ALTER TABLE `t` ADD CONSTRAINT `k` FOREIGN KEY (`id`) REFERENCES `o` (`id`) ON DELETE CASCADE;",
  ]);
});

test("a new table is made with its own statement", () => {
  const none = { tables: [], foreignKeys: [], truncated: false };
  const create = "CREATE TABLE `t` (\n  `id` int NOT NULL,\n  KEY `k` (`id`)\n) ENGINE=InnoDB;";
  const fk = { name: "f", schema: "main", table: "t", columns: ["id"], refSchema: "main", refTable: "o", refColumns: ["id"] };
  const now = mapOf([{ name: "id", dataType: "int" }], [fk], { create });
  assert.ok(migrate(now, none, "mysql").startsWith(`${create}\n\nALTER TABLE \`t\` ADD CONSTRAINT \`f\``));
  assert.equal(migrate(now, none, "sqlite"), `${create}\n`, "SQLite's has its keys");
});

test("a restore says what the database it goes into has", () => {
  const there = ["shop", "empty"];
  assert.equal(targetState("shop", there, 71), "full");
  assert.equal(targetState("empty", there, 0), "empty");
  assert.equal(targetState("other", there, null), "new");
  // Nothing is replaced on a guess.
  assert.equal(targetState("shop", there, null), "unknown");
  assert.equal(targetState("shop", null, null), "unknown");
  assert.equal(targetState(" ", there, null), "unknown");
  assert.equal(targetText("shop", "full", 71), "shop has 71 tables now.");
  assert.equal(targetText("shop", "full", 1), "shop has 1 table now.");
  assert.equal(targetText(" other ", "new", null), "other is new: it is made first.");
  assert.notEqual(keepText("postgres"), keepText("mysql"));
});

test("a restore under way says how far it is", () => {
  const at = { status: "running", step: "restoring", percent: 34, database: "shop" } as const;
  assert.equal(restoreState(at), "Restoring, 34%");
  assert.equal(restoreState({ ...at, step: "starting", percent: 0 }), "Starting");
  assert.equal(restoreState({ ...at, step: "saving" }), "Backing up what shop has now");
  assert.equal(restoreState({ ...at, step: "finishing", percent: 100 }), "Finishing");
  assert.equal(restoreState({ ...at, status: "done", step: "" }), "Restored");
  assert.equal(tookText(40), "40 s");
  assert.equal(tookText(750), "13 min");
  assert.equal(tookText(7500), "2 h 5 min");
  assert.equal(tookText(7200), "2 h");
});

test("a mistake is found in the text that ran", () => {
  const sql = "select id,\n  statu\nfrom orders where";
  // PostgreSQL: the place under its message.
  assert.deepEqual(errorSpot('column "statu" does not exist\nHint: Perhaps "status".\nLine 2, column 3', sql), {
    message: 'column "statu" does not exist\nHint: Perhaps "status".',
    at: 13,
    length: 5,
  });
  // Columns count characters, an emoji is one of them.
  assert.equal(errorSpot("oops\nLine 1, column 13", "select '\u{1F600}', nope")?.at, 13);
  // MySQL: the rest of the text from the mistake on.
  const mysql = errorSpot("You have an error in your SQL syntax; check the manual for the right syntax to use near 'frm orders' at line 2 (1064)", "select *\nfrm orders");
  assert.deepEqual([mysql?.at, mysql?.length], [9, 3]);
  // SQLite: the word.
  assert.equal(errorSpot("no such column: statu", sql)?.at, 13);
  assert.equal(errorSpot('near "frm": syntax error', "select * frm orders")?.at, 9);
  assert.equal(errorSpot("no such table: order", "select * from orders"), null, "part of another word");
  assert.equal(errorSpot("incomplete input", sql), null);
});
