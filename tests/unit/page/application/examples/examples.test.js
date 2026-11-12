import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { commentedExample, exampleCommandAt, exampleCompletions, expandExample, expandExampleLines } from "../../../../../src/page/application/examples/commands.js";
import { TPCDS_TABLES, tpcdsRows } from "../../../../../src/page/application/examples/tpcds.js";
import { TPCDS_QUERIES } from "../../../../../src/page/application/examples/tpcds-queries.js";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));

test("a command is a whole comment line; the spellings read as it; anything else is not one", () => {
  assert.deepEqual(exampleCommandAt("-- @paris::examples::tpc-ds::generate"), { command: "generate" });
  assert.deepEqual(exampleCommandAt("  --@paris::examples::TPC-DS::query-7  "), { command: "queries", n: 7 });
  assert.deepEqual(exampleCommandAt("-- @paris::examples::tpc-ds::queries-7"), { command: "queries", n: 7 }, "queries-N, as it was first named, still reads");
  assert.deepEqual(exampleCommandAt("/* @paris::examples::tcp-ds::query-12 */"), { command: "queries", n: 12 });
  assert.deepEqual(exampleCommandAt("-- @paris::examples::tpcds::generate;"), { command: "generate" });
  for (const no of ["SELECT 1 -- @paris::examples::tpc-ds::generate", "-- see @paris::examples::tpc-ds::generate", "-- @paris::examples::tpc-ds::generat", "-- @paris::examples::tpc-ds::query-", ""]) assert.equal(exampleCommandAt(no), null, no);
});

test("the ghost's list: one level of the path at a time, so each level is a choice", () => {
  assert.deepEqual(exampleCompletions("@"), ["@paris"]);
  assert.deepEqual(exampleCompletions("@paris::"), ["@paris::help", "@paris::system", "@paris::draw", "@paris::examples", "@paris::settings", "@paris::lake"]);
  assert.deepEqual(exampleCompletions("@paris::lake::"), ["@paris::lake::expire", "@paris::lake::orphans", "@paris::lake::compact", "@paris::lake::flush"]);
  assert.deepEqual(exampleCompletions("@paris::set"), ["@paris::settings"], "the rest of the level being typed");
  assert.deepEqual(exampleCompletions("@paris::settings::"), ["@paris::settings::appearance", "@paris::settings::feedback"]);
  assert.deepEqual(exampleCompletions("@paris::settings"), ["@paris::settings::appearance", "@paris::settings::feedback"], "a level just typed: the next one's names");
  assert.deepEqual(exampleCompletions("@paris::settings::appearance::"), ["@paris::settings::appearance::mode", "@paris::settings::appearance::theme", "@paris::settings::appearance::color"]);
  assert.deepEqual(exampleCompletions("@paris::examples::tpc-ds::"), ["@paris::examples::tpc-ds::generate", "@paris::examples::tpc-ds::query-"], "numbered names once, as their stem");
  assert.equal(exampleCompletions("@paris::examples::tpc-ds::query-").length, TPCDS_QUERIES.length);
  assert.deepEqual(exampleCompletions("@paris::examples::tpc-ds::query-9"), ["@paris::examples::tpc-ds::query-90", "@paris::examples::tpc-ds::query-91", "@paris::examples::tpc-ds::query-92", "@paris::examples::tpc-ds::query-93", "@paris::examples::tpc-ds::query-94", "@paris::examples::tpc-ds::query-95", "@paris::examples::tpc-ds::query-96", "@paris::examples::tpc-ds::query-97", "@paris::examples::tpc-ds::query-98", "@paris::examples::tpc-ds::query-99"]);
  assert.deepEqual(exampleCompletions("@paris::examples::tpc-ds::generate"), [], "a whole command has nothing more to offer");
  assert.deepEqual(exampleCompletions("paris"), []);
});

test("the data is the same every time, and every row has its table's columns", () => {
  const a = tpcdsRows(), b = tpcdsRows();
  assert.deepEqual(a, b);
  assert.equal(TPCDS_TABLES.length, 24);
  for (const t of TPCDS_TABLES) {
    assert.ok(a[t.name] && a[t.name].length > 0, t.name + " has rows");
    for (const row of a[t.name]) assert.equal(row.length, t.cols.length, t.name);
  }
});

test("the keys the facts hold are rows of their dimensions", () => {
  const rows = tpcdsRows(), keys = (t) => new Set(rows[t].map((r) => r[0]));
  const dates = keys("date_dim"), items = keys("item"), custs = keys("customer"), stores = keys("store");
  const colOf = (t, name) => TPCDS_TABLES.find((x) => x.name === t).cols.findIndex(([c]) => c === name);
  const within = (t, col, set) => { const i = colOf(t, col); for (const r of rows[t]) if (r[i] !== null) assert.ok(set.has(r[i]), t + "." + col + " " + r[i]); };
  within("store_sales", "ss_sold_date_sk", dates); within("store_sales", "ss_item_sk", items); within("store_sales", "ss_customer_sk", custs); within("store_sales", "ss_store_sk", stores);
  within("catalog_sales", "cs_sold_date_sk", dates); within("catalog_sales", "cs_ship_date_sk", dates); within("web_sales", "ws_item_sk", items);
  within("store_returns", "sr_returned_date_sk", dates); within("inventory", "inv_item_sk", items); within("inventory", "inv_date_sk", dates);
});

test("generate writes PostgreSQL: each table dropped if there and made again as a temporary table, then filled", () => {
  const sql = expandExample({ command: "generate" }).text;
  assert.match(sql, /\nDROP TABLE IF EXISTS store_sales;\nCREATE TEMP TABLE store_sales \(\n {2}ss_sold_date_sk BIGINT,[\s\S]*\);\nINSERT INTO store_sales VALUES\n {2}\(/);
  assert.doesNotMatch(sql, /USING parquet|DECLARE GLOBAL|SESSION\./, "no other dialect's way of making tables");
  assert.ok(sql.length < 400 * 1024, "the text stays a few hundred KB: " + sql.length);
  assert.match(sql, /DATE '1998-01-01'/);
  assert.match(sql, /, NULL,/);
});

test("query-N is query N in PostgreSQL's form; past 99 is said", () => {
  const q3 = expandExample({ command: "queries", n: 3 }).text;
  assert.match(q3, /^-- TPC-DS query 3\nSELECT dt\.d_year,/);
  assert.match(q3, /LIMIT 100;$/);
  /* a quoted alias is PostgreSQL's double-quoted name, not Spark's backquotes */
  assert.match(expandExample({ command: "queries", n: 16 }).text, /AS "order count"/);
  assert.match(expandExample({ command: "queries", n: 100 }).error, /TPC-DS has 99 queries/);
  assert.match(expandExample({ command: "queries", n: 0 }).error, /TPC-DS has 99 queries/);
});

test("expandExampleLines replaces the command lines and keeps every other line", () => {
  const out = expandExampleLines("-- a note\n-- @paris::examples::tpc-ds::query-1\nSELECT 1;");
  assert.match(out, /^-- a note\n-- TPC-DS query 1\nWITH customer_total_return AS/);
  assert.match(out, /\nSELECT 1;$/);
  assert.throws(() => expandExampleLines("-- @paris::examples::tpc-ds::query-120"), /99 queries/);
});

test("the page's copy of the queries is what tests/conformance/tpcds-pg says (tools/generators/examples-tpcds-pg.mjs --check)", () => {
  const out = execFileSync(process.execPath, ["tools/generators/examples-tpcds-pg.mjs", "--check"], { cwd: root, encoding: "utf-8" });
  assert.match(out, /in step/);
});

test("what a command writes is commented out, one level on every line, so one uncommenting gives back exactly the SQL", () => {
  const sql = expandExample({ command: "queries", n: 3 }).text;
  const out = commentedExample(sql);
  const lines = out.split("\n");
  assert.match(lines[0], /^-- -- Commented out: select these lines, press Ctrl\/Cmd\+\/ to uncomment them, then Run/);
  assert.ok(lines.every((l) => !l.trim() || l.startsWith("-- ")), "every line that is not blank is commented");
  const back = lines.map((l) => l.replace(/^-- ?/, "")).join("\n");
  assert.equal(back.split("\n").slice(1).join("\n"), sql);
  assert.match(back, /^-- Commented out:/);
});

test("@paris::help lists every command by its whole name and what it does, one to a line; written as it is", () => {
  assert.deepEqual(exampleCommandAt("-- @paris::help"), { command: "help" });
  const r = expandExample({ command: "help" });
  assert.equal(r.plain, true);
  const lines = r.text.split("\n");
  assert.ok(lines.every((l) => l.startsWith("--") && !l.includes("\t")), "comments, no tabs");
  const rows = lines.filter((l) => l.startsWith("-- @paris::"));
  const names = rows.map((l) => l.split(/ {2,}/)[0].slice(3));
  assert.equal(names[0], "@paris::help");
  for (const n of ["@paris::system::banner", "@paris::draw::christmas-1", "@paris::examples::tpc-ds::generate", "@paris::examples::tpc-ds::query-N"]) assert.ok(names.includes(n), n);
  assert.ok(rows.every((l) => /^-- @paris::[\w:-]+( {2,}\S.*)?$/.test(l)), "each row is a whole name, then what it does where it says");
  /* no line of the help is itself a command: a Run over it sets and writes nothing */
  assert.deepEqual(lines.filter((l) => exampleCommandAt(l)), []);
  assert.ok(rows.every((l) => / {2,}\S/.test(l)), "every row says what it does");
  /* the explanations start at one column */
  const said = rows.filter((l) => / {2,}\S/.test(l));
  assert.equal(new Set(said.map((l) => l.search(/ {2,}\S/) + l.slice(l.search(/ {2,}\S/)).search(/\S/))).size, 1);
});

test("@paris::settings:: commands name a setting and a value Settings has; a wrong one says what there is", () => {
  assert.deepEqual(exampleCommandAt("-- @paris::settings::appearance::mode::dark"), { command: "setting", key: "appearance::mode", value: "dark" });
  assert.deepEqual(exampleCommandAt("-- @paris::settings::feedback::CALM"), { command: "setting", key: "feedback", value: "calm" });
  const r = expandExample({ command: "setting", key: "appearance::color", value: "crimson" });
  assert.deepEqual(r.setting, { key: "appearance::color", value: "crimson" });
  assert.equal(r.plain, true);
  assert.equal(r.text, "", "nothing is written into the text");
  assert.match(r.say, /^appearance color: crimson/);
  assert.match(expandExample({ command: "setting", key: "appearance::color", value: "pink" }).error, /takes default, autumn, crimson, ocean, forest/);
  assert.match(expandExample({ command: "setting", key: "font", value: "big" }).error, /has appearance::mode, appearance::theme, appearance::color, feedback/);
  const help = expandExample({ command: "help" }).text;
  for (const name of ["@paris::settings::appearance::mode::dark", "@paris::settings::appearance::theme::vscode", "@paris::settings::appearance::color::forest", "@paris::settings::feedback::relaxed"]) {
    assert.ok(help.split("\n").some((l) => l.startsWith("-- " + name)), name);
    /* reachable level by level: each level's options hold the next step */
    const parts = name.split("::");
    for (let k = 2; k < parts.length; k++) assert.ok(exampleCompletions(parts.slice(0, k).join("::") + "::").includes(parts.slice(0, k + 1).join("::")), name + " at level " + k);
  }
});

test("@paris::draw:: draws by name in a block comment; an unknown name says what there is", () => {
  for (const name of ["christmas-1", "christmas-2"]) {
    const r = expandExample(exampleCommandAt("-- @paris::draw::" + name));
    assert.equal(r.plain, true);
    assert.match(r.text, /^\/\*\n[\s\S]*\n\*\/$/);
    assert.equal(r.text.slice(2, -2).includes("*/") || r.text.slice(2, -2).includes("/*"), false, name + " holds no comment delimiter");
    assert.ok(exampleCompletions("@paris::draw::").some((c) => ("@paris::draw::" + name).startsWith(c)), name);
  }
  assert.match(expandExample(exampleCommandAt("-- @paris::draw::moon")).error, /has christmas-1, christmas-2/);
  assert.equal(exampleCommandAt("-- @paris::christmas-1"), null);
  assert.deepEqual(exampleCommandAt("-- @paris::system::banner"), { command: "banner" });
});

test("a lake maintenance command names its table and reads its options; anything else it says is wrong", () => {
  const run = (line) => expandExample(exampleCommandAt(line), "spark");
  assert.deepEqual(run("-- @paris::lake::expire lake.sales.orders older-than=7d keep=3").lake, { action: "expire", name: ["lake", "sales", "orders"], options: { olderThanAgeMs: 7 * 86400000, retainLast: 3 } });
  assert.deepEqual(run("/* @paris::lake::orphans lake.sales.t older-than=12h dry-run */").lake.options, { olderThanAgeMs: 12 * 3600000, dryRun: true });
  assert.deepEqual(run("-- @paris::lake::compact lake.sales.t target=8mb small=1.5mb min-files=3;").lake.options, { targetFileBytes: 8 << 20, smallFileBytes: 1.5 * (1 << 20), minFiles: 3 });
  assert.deepEqual(run("-- @paris::lake::flush lake.sales.t").lake, { action: "flush", name: ["lake", "sales", "t"], options: {} });
  assert.match(run("-- @paris::lake::expire").error, /name the table as catalog\.namespace\.table/);
  assert.match(run("-- @paris::lake::orphans lake.sales.t keep=2").error, /keep=2 is not an option of orphans/);
  assert.match(run("-- @paris::lake::expire lake.sales.t older-than=7").error, /an age such as 7d/);
  assert.match(run("-- @paris::lake::expire lake.sales.t keep=0").error, /a whole number from 1/);
  assert.equal(run("-- @paris::lake::expire lake.sales.t").text, "", "the page carries it out; nothing is written into the box");
  for (const no of ["-- @paris::lake::expired lake.sales.t", "SELECT 1 -- @paris::lake::expire lake.sales.t", "-- @paris::lake::expire <catalog.ns.table> older-than=5d keep=1    what it does"]) assert.equal(exampleCommandAt(no), null, no);
});

test("@paris::system::trace:: sets the trace: on, off, or producers; a wrong producer says which there are", () => {
  assert.deepEqual(exampleCommandAt("-- @paris::system::trace::on"), { command: "trace", mask: "on" });
  assert.deepEqual(exampleCommandAt("-- @paris::system::trace::Pool, kernels,db"), { command: "trace", mask: "pool,kernels,db" });
  assert.equal(expandExample({ command: "trace", mask: "on" }).trace, "*");
  assert.equal(expandExample({ command: "trace", mask: "off" }).trace, "");
  const r = expandExample({ command: "trace", mask: "pool,db" });
  assert.deepEqual([r.trace, r.text, r.plain], ["pool,db", "", true]);
  assert.match(r.say, /^trace on: pool, db/);
  assert.match(expandExample({ command: "trace", mask: "pool,disk" }).error, /takes on, off, or producers among page, engine.*\(not disk\)/);
});
