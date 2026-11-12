import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { pgMd5, pgMd5Password } from "../../../../../src/page/infrastructure/postgres/index.js";

const hex = (bytes) => Buffer.from(bytes).toString("hex");

describe("postgres md5", () => {
  it("matches the RFC 1321 test suite", () => {
    const suite = {
      "": "d41d8cd98f00b204e9800998ecf8427e",
      a: "0cc175b9c0f1b6a831c399e269772661",
      abc: "900150983cd24fb0d6963f7d28e17f72",
      "message digest": "f96b697d7cb7938d525a2f31aaf161d0",
      abcdefghijklmnopqrstuvwxyz: "c3fcd3d76192e4007dfb496cca67e13b",
      ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789: "d174ab98d277d9f5a5611c2c9f419d9f",
      "12345678901234567890123456789012345678901234567890123456789012345678901234567890": "57edf4a22be3c955ac49da2e2107b67a",
    };
    for (const [text, want] of Object.entries(suite)) assert.equal(hex(pgMd5(new TextEncoder().encode(text))), want, JSON.stringify(text));
  });

  it("agrees with Node's MD5 at every length around the 64-byte block and its padding", () => {
    for (let n = 0; n <= 200; n++) {
      const bytes = new Uint8Array(n).map((_x, i) => (i * 31 + n) & 255);
      assert.equal(hex(pgMd5(bytes)), createHash("md5").update(bytes).digest("hex"), "length " + n);
    }
  });

  it("answers AuthenticationMD5Password as md5(md5(password + user) + salt)", () => {
    const salt = Uint8Array.of(0x01, 0x02, 0x03, 0x04);
    const inner = createHash("md5").update("secret" + "alice").digest("hex");
    const want = "md5" + createHash("md5").update(Buffer.concat([Buffer.from(inner), Buffer.from(salt)])).digest("hex");
    assert.equal(pgMd5Password("alice", "secret", salt), want);
  });
});
