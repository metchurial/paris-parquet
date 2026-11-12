// The trace: off builds and writes nothing, on writes under the producer's badge, an object is refused, the
// cap drops and says how many, a family's switch takes its numbered members, and a group opened while on is closed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { traceFor, traceInstall, traceMask, traceOnChange, traceSet, traceText } from "../../../../../src/page/application/ports/index.js";
import { consoleSink } from "../../../../../src/page/infrastructure/trace/index.js";

/** A console that keeps each call: its method and arguments. */
function recorder() {
  const calls = [];
  const c = {};
  for (const m of ["debug", "info", "warn", "error", "groupCollapsed", "groupEnd"]) c[m] = (...args) => calls.push({ m, args });
  return { console: /** @type {Console} */ (/** @type {unknown} */ (c)), calls };
}

describe("trace", () => {
  const out = recorder();
  let clock = 0;
  const pending = [];
  traceInstall(consoleSink({ console: out.console, now: () => clock, strict: true, cap: 5, later: (fn) => pending.push(fn) }));

  it("off: a guarded call builds no string and writes nothing; warnings and errors still print", () => {
    traceSet("");
    const t = traceFor("engine");
    let built = 0;
    const costly = { toString() { built++; return "expensive"; } };
    const before = out.calls.length;
    t.on && t.info("plan: " + costly);
    t.debug("chatter");
    t.group("Run: SELECT 1");
    t.groupEnd();
    assert.equal(built, 0, "the string was never built");
    assert.equal(out.calls.length, before, "nothing written");
    t.warn("refused: 3 GB over a 1 GB budget");
    t.error("boom");
    assert.deepEqual(out.calls.slice(before).map((c) => c.m), ["warn", "error"]);
  });

  it("on: one line under the producer's badge, made once: the format, its style, a reset, the stamp, then the text", () => {
    traceSet("engine");
    clock = 1234.4;
    const before = out.calls.length;
    traceFor("engine").info("plan: 3 of 12 row groups", 42);
    const [line] = out.calls.slice(before);
    assert.equal(line.m, "info");
    assert.equal(line.args[0], "%c engine %c");
    assert.match(line.args[1], /background:#[0-9a-f]{6};color:#fff;font-weight:700/);
    assert.equal(line.args[2], "");
    assert.deepEqual(line.args.slice(3), ["+1234ms", "plan: 3 of 12 row groups", 42]);
    /* a % in the text stays text: it is an argument, never the format */
    traceFor("engine").info("100%c done");
    assert.equal(out.calls.at(-1).args[0], "%c engine %c");
  });

  it("takes strings, numbers and booleans only: an object would stay alive in the Console", () => {
    traceSet("engine");
    assert.throws(() => traceFor("engine").info("a batch", new Uint8Array(4)), /strings, numbers and booleans only/);
    const lax = recorder();
    consoleSink({ console: lax.console, now: () => 0 })("engine", "info", ["a batch", { rows: 3 }]);
    assert.deepEqual(lax.calls[0].args.slice(4), ["a batch", "[object]"]);
  });

  it("caps a producer family's lines a second, and once the second is over says how many it dropped", () => {
    traceSet("pool");
    clock = 10000;
    const before = out.calls.length;
    for (let i = 0; i < 8; i++) traceFor("pool/3").debug("job " + i);
    assert.equal(out.calls.length - before, 5, "five a second, the cap here");
    assert.equal(pending.length, 1, "one report waits");
    pending.shift()();
    assert.equal(out.calls.at(-1).m, "warn");
    assert.equal(out.calls.at(-1).args.at(-1), "3 lines dropped (over 5 a second)");
    clock = 11001;
    traceFor("pool/3").debug("a new second");
    assert.equal(out.calls.at(-1).args.at(-1), "a new second");
    /* the members of a family share its cap: four workers' lines are the pool's, not four times as many */
    clock = 12002;
    const at = out.calls.length;
    for (let i = 0; i < 8; i++) traceFor("pool/" + (1 + (i % 4))).debug("job " + i);
    assert.equal(out.calls.length - at, 5, "five a second across pool/1 to pool/4");
    pending.shift()();
    assert.equal(out.calls.at(-1).args[0], "%c pool %c", "the drop is said under the family's badge");
  });

  it("a family's switch takes its numbered members; the switch is said as text, and heard", () => {
    const heard = [];
    traceOnChange((m) => heard.push(m));
    assert.deepEqual(traceSet("pool,db"), { mask: "pool,db" });
    assert.equal(traceFor("pool/2").on, true);
    assert.equal(traceFor("pool/7").on, true);
    assert.equal(traceFor("kernels").on, false);
    assert.equal(traceMask(), "pool,db");
    assert.deepEqual(traceSet("on"), { mask: "*" });
    assert.equal(traceFor("kernels").on, true);
    assert.deepEqual(traceSet("off"), { mask: "" });
    assert.equal(traceFor("db").on, false);
    assert.deepEqual(heard, ["pool,db", "*", ""]);
    assert.match(traceSet("pool,nope").error, /no producer nope/);
    assert.equal(traceMask(), "", "a wrong switch changes nothing");
  });

  it("a group opened while on closes even when the switch went off before its end", () => {
    traceSet("engine");
    const t = traceFor("engine"), before = out.calls.length;
    t.group("Run: SELECT 1");
    traceSet("");
    t.groupEnd();
    t.groupEnd();
    assert.deepEqual(out.calls.slice(before).map((c) => c.m), ["groupCollapsed", "groupEnd"]);
  });

  it("an error is one string: its message, then its stack, the message not said twice", () => {
    const e = new TypeError("bad value");
    const text = traceText(e);
    assert.match(text, /bad value/);
    assert.equal(text.split("bad value").length - 1, 1);
    assert.equal(traceText("plain"), "plain");
    assert.equal(traceText({ message: "no stack" }), "no stack");
  });
});
