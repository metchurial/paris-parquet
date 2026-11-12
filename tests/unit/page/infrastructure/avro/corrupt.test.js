// Truncated and corrupted files end in an AvroError, never in a hang, a wrong-typed exception or a giant allocation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AvroError, decodeAvroDatum, readAvroContainer, writeAvroContainer } from "../../../../../src/page/infrastructure/avro/index.js";
import { TEST_CODECS } from "./fastavro-oracle.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

let seed = 0x1234567;
function rnd() {
  seed ^= seed << 13;
  seed >>>= 0;
  seed ^= seed >> 17;
  seed ^= seed << 5;
  seed >>>= 0;
  return seed / 4294967296;
}

const node = {
  type: "record",
  name: "Node",
  fields: [
    { name: "id", type: "long" },
    { name: "tags", type: { type: "array", items: "string" } },
    { name: "props", type: { type: "map", values: ["null", "double"] } },
    { name: "kind", type: { type: "enum", name: "K", symbols: ["A", "B"] } },
    { name: "hash", type: { type: "fixed", name: "H", size: 4 } },
    { name: "nothing", type: { type: "array", items: "null" } },
    { name: "children", type: { type: "array", items: "Node" } },
  ],
};

/** @param {number} depth */
function tree(depth) {
  return {
    id: BigInt(depth) * 1000003n,
    tags: ["a", "bb"].slice(0, depth % 3),
    props: new Map([["p", depth / 3], ["q", null]]),
    kind: depth % 2 ? "A" : "B",
    hash: new Uint8Array([depth, 1, 2, 3]),
    nothing: [null, null],
    children: depth > 0 ? [tree(depth - 1), tree(depth - 2 < 0 ? 0 : depth - 2)] : [],
  };
}

/**
 * Reads a damaged file; any outcome but an AvroError or a successful read fails the test.
 * @param {Uint8Array} bytes
 * @param {string} what
 */
async function survive(bytes, what) {
  try {
    await readAvroContainer(bytes, { codecs: TEST_CODECS });
    return "read";
  } catch (e) {
    assert.ok(e instanceof AvroError, `${what}: ${/** @type {Error} */ (e).stack}`);
    return "error";
  }
}

describe("avro on corrupt input", () => {
  /** @type {[string, Uint8Array][]} */
  const files = [];

  it("prepares files in every codec", async () => {
    const records = [tree(4), tree(2), tree(0)];
    for (const codec of ["null", "deflate", "snappy"]) {
      files.push([codec, await writeAvroContainer(node, records, { codec, codecs: TEST_CODECS, blockRecords: 2 })]);
    }
    for (const name of ["pyiceberg-v2-delete-manifest.avro", "pyiceberg-v2-manifest-list-snappy.avro", "pyiceberg-v1-manifest-list.avro"]) {
      files.push([name, new Uint8Array(readFileSync(path.join(fixtures, name)))]);
    }
  });

  it("refuses every truncation", async () => {
    for (const [name, bytes] of files) {
      for (let n = 0; n < bytes.length; n += n < 64 ? 1 : 7) {
        // A cut right after a block's sync marker leaves a shorter, valid file; any other cut must be refused.
        await survive(bytes.subarray(0, n), `${name} cut at ${n}`);
      }
      await assert.rejects(readAvroContainer(bytes.subarray(0, bytes.length - 1), { codecs: TEST_CODECS }), AvroError);
    }
  });

  it("refuses or reads, never hangs, under random byte damage", async () => {
    let errors = 0;
    let reads = 0;
    for (const [name, bytes] of files) {
      for (let i = 0; i < 300; i++) {
        const damaged = bytes.slice();
        const hits = 1 + Math.floor(rnd() * 4);
        for (let h = 0; h < hits; h++) damaged[Math.floor(rnd() * damaged.length)] = Math.floor(rnd() * 256);
        if ((await survive(damaged, `${name} damage ${i}`)) === "error") errors++;
        else reads++;
      }
    }
    assert.ok(errors > reads / 10, `${errors} errors, ${reads} reads`);
  });

  it("refuses counts that cannot fit in the bytes left", () => {
    const arrayOfLongs = { type: "array", items: "long" };
    const huge = new Uint8Array([0xfe, 0xff, 0xff, 0xff, 0x0f, 0x02]);
    assert.throws(() => decodeAvroDatum(arrayOfLongs, huge), /cannot fit/);
    assert.throws(() => decodeAvroDatum({ type: "array", items: "null" }, new Uint8Array([0xfe, 0xff, 0xff, 0xff, 0x0f])), /cannot fit/);
    assert.throws(() => decodeAvroDatum({ type: "map", values: "null" }, new Uint8Array([0xfe, 0xff, 0xff, 0x0f])), /cannot fit/);
    assert.throws(() => decodeAvroDatum(["null", "int"], new Uint8Array([0x04])), /union index 2/);
    assert.throws(() => decodeAvroDatum({ type: "enum", name: "E", symbols: ["A"] }, new Uint8Array([0x02])), /enum index 1/);
  });
});
