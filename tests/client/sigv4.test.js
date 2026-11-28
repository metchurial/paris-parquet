// SigV4 presigning against AWS's own worked example (Amazon S3 API Reference, "Authenticating Requests: Using Query
// Parameters", the GET Object example): the same keys, bucket, time and expiry give the same signature.
import assert from "node:assert/strict";
import { test } from "node:test";
import { awsEncode, presignV4 } from "../../src/client/auth/sigv4.js";

test("signs AWS's example presigned GET as AWS does", async () => {
  const url = await presignV4({
    url: "https://examplebucket.s3.amazonaws.com/test.txt",
    region: "us-east-1",
    credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
    expiresIn: 86400,
    at: new Date("2013-05-24T00:00:00Z"),
  });
  const u = new URL(url);
  assert.equal(u.searchParams.get("X-Amz-Signature"), "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  assert.equal(u.searchParams.get("X-Amz-Credential"), "AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request");
  assert.equal(u.searchParams.get("X-Amz-SignedHeaders"), "host");
});

test("carries a session token, and signs a key's segments and a listing's query as S3 reads them", async () => {
  const url = await presignV4({
    url: "https://b.s3.eu-west-1.amazonaws.com/?list-type=2&prefix=a%20b%2F",
    region: "eu-west-1",
    credentials: { accessKeyId: "AK", secretAccessKey: "SK", sessionToken: "TOKEN/+=" },
    expiresIn: 900,
    at: new Date("2026-01-02T03:04:05Z"),
  });
  const u = new URL(url);
  assert.equal(u.searchParams.get("X-Amz-Security-Token"), "TOKEN/+=");
  assert.equal(u.searchParams.get("prefix"), "a b/");
  assert.equal(u.searchParams.get("X-Amz-Expires"), "900");
  assert.match(url, /prefix=a%20b%2F/);
  assert.equal(awsEncode("a b*~'"), "a%20b%2A~%27");
});
