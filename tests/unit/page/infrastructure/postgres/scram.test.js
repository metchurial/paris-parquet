import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PgScramClient, pgSaslPrep } from "../../../../../src/page/infrastructure/postgres/index.js";

const cp = (...points) => String.fromCodePoint(...points);

describe("postgres SCRAM-SHA-256", () => {
  it("reproduces the RFC 7677 example exchange and accepts its server signature", async () => {
    const client = new PgScramClient("pencil", { user: "user", nonce: "rOprNGfwEbeRWgbNEkqO" });
    assert.equal(client.first(), "n,,n=user,r=rOprNGfwEbeRWgbNEkqO");
    const final = await client.final("r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096");
    assert.equal(final, "c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=");
    client.verify("v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=");
  });

  it("refuses a server signature that does not match", async () => {
    const client = new PgScramClient("pencil", { user: "user", nonce: "rOprNGfwEbeRWgbNEkqO" });
    await client.final("r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096");
    assert.throws(() => client.verify("v=AAAATRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4="), /signature is wrong/);
    assert.throws(() => client.verify("e=invalid-proof"), /refused the proof: invalid-proof/);
  });

  it("refuses a server nonce that does not extend the client's, and absurd iteration counts", async () => {
    const client = new PgScramClient("pencil", { nonce: "abc" });
    await assert.rejects(client.final("r=xyz123,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096"), /nonce/);
    await assert.rejects(client.final("r=abc123,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=0"), /iteration/);
    await assert.rejects(client.final("r=abc123,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=99999999999"), /iteration/);
  });

  it("sends an empty user name and no channel binding, as PostgreSQL expects", () => {
    assert.match(new PgScramClient("x").first(), /^n,,n=,r=[A-Za-z0-9+/]{24}$/);
  });
});

describe("postgres SASLprep", () => {
  it("follows the RFC 4013 examples", () => {
    assert.equal(pgSaslPrep("I" + cp(0xad) + "X"), "IX", "soft hyphen maps to nothing");
    assert.equal(pgSaslPrep("user"), "user");
    assert.equal(pgSaslPrep("USER"), "USER", "case is kept");
    assert.equal(pgSaslPrep(cp(0xaa)), "a", "NFKC");
    assert.equal(pgSaslPrep(cp(0x2168)), "IX", "NFKC");
    assert.equal(pgSaslPrep(cp(0x07)), null, "a control character is prohibited");
    assert.equal(pgSaslPrep(cp(0x627) + "1"), null, "right-to-left text must also end right-to-left");
  });

  it("maps non-ASCII spaces to a space and keeps well-formed right-to-left text", () => {
    assert.equal(pgSaslPrep("a" + cp(0x3000) + "b" + cp(0xa0) + "c"), "a b c");
    assert.equal(pgSaslPrep(cp(0x5d0, 0x5d1)), cp(0x5d0, 0x5d1));
    assert.equal(pgSaslPrep(cp(0x5d0) + "x" + cp(0x5d1)), null, "mixed directions");
  });

  it("gives up (so the raw password is used, as the server does) on private use, non-characters and lone surrogates", () => {
    assert.equal(pgSaslPrep("a" + cp(0xe000)), null);
    assert.equal(pgSaslPrep("a" + cp(0x1fffe)), null);
    assert.equal(pgSaslPrep("a" + String.fromCharCode(0xd800)), null);
    assert.equal(pgSaslPrep(cp(0xad)), null, "nothing left after mapping");
  });

  it("leaves printable ASCII exactly as it is", () => {
    assert.equal(pgSaslPrep("p@ss w0rd!~"), "p@ss w0rd!~");
  });
});
