import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PgMessageReader, PgMessageWriter } from "../../../../../src/page/infrastructure/postgres/index.js";

/** A few server messages back to back: a ParameterStatus, a long DataRow, an empty-bodied message and a ReadyForQuery. */
function stream() {
  const w = new PgMessageWriter();
  w.begin("S").cstr("TimeZone").cstr("UTC").end();
  const big = new Uint8Array(70000).map((_x, i) => i % 251);
  w.begin("D").i16(1).i32(big.length).bytes(big).end();
  w.begin("1").end();
  w.begin("Z").u8(73).end();
  return w.take();
}

function read(chunks) {
  const got = [];
  const reader = new PgMessageReader((type, body) => got.push([String.fromCharCode(type), Array.from(body)]));
  for (const c of chunks) reader.push(c);
  return { got, reader };
}

describe("postgres wire framing", () => {
  const bytes = stream();
  const whole = read([bytes]).got;

  it("splits a stream into messages with their bodies", () => {
    assert.deepEqual(whole.map(([t, b]) => [t, b.length]), [["S", 13], ["D", 70006], ["1", 0], ["Z", 1]]);
    assert.equal(whole[3][1][0], 73);
  });

  it("gives the same messages however the stream is cut into chunks", () => {
    for (const cut of [1, 2, 3, 4, 5, 6, 7, 13, 18, 19, 20, 1000, 70011, 70016]) {
      assert.deepEqual(read([bytes.subarray(0, cut), bytes.subarray(cut)]).got, whole, "one cut at " + cut);
    }
    const ones = [];
    for (let i = 0; i < 64; i++) ones.push(bytes.subarray(i, i + 1));
    ones.push(bytes.subarray(64));
    assert.deepEqual(read(ones).got, whole, "the first 64 bytes one at a time");
  });

  it("hands out a body that later chunks never overwrite", () => {
    const kept = [];
    const reader = new PgMessageReader((_t, body) => kept.push(body));
    const w = new PgMessageWriter();
    w.begin("D").i32(1).end().begin("D").i32(2).end();
    const two = w.take();
    reader.push(two.subarray(0, 7));
    reader.push(two.subarray(7));
    assert.deepEqual(kept.map((b) => Array.from(b)), [[0, 0, 0, 1], [0, 0, 0, 2]]);
  });

  it("refuses a length that cannot be PostgreSQL's", () => {
    const reader = new PgMessageReader(() => {});
    assert.throws(() => reader.push(Uint8Array.of(0x44, 0, 0, 0, 2)), /impossible length 2/);
  });

  it("writes the length of each message, counting itself but not the type byte", () => {
    const w = new PgMessageWriter();
    w.begin("Q").cstr("SELECT 1").end();
    assert.deepEqual(Array.from(w.take()), [81, 0, 0, 0, 13, ...Buffer.from("SELECT 1"), 0]);
    w.begin(null).i32(80877102).i32(7).bytes(Uint8Array.of(1, 2, 3, 4)).end();
    assert.deepEqual(Array.from(w.take()), [0, 0, 0, 16, 4, 210, 22, 46, 0, 0, 0, 7, 1, 2, 3, 4]);
  });

  it("refuses a NUL inside a string, which would end it early on the server", () => {
    assert.throws(() => new PgMessageWriter().cstr("a\0b"), /NUL/);
  });
});
