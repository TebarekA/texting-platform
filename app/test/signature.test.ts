import { describe, expect, it } from "vitest";
import { makeTestKeyPair, verifyTelnyxSignature } from "../src/server/telnyx/signature";

describe("Telnyx webhook signature", () => {
  const { publicKeyB64, sign } = makeTestKeyPair();
  const body = JSON.stringify({ data: { event_type: "message.received", id: "x", payload: { text: "hi" } } });
  const ts = String(Math.floor(Date.now() / 1000));

  it("accepts a valid signature", () => {
    expect(verifyTelnyxSignature(body, sign(body, ts), ts, publicKeyB64)).toBe(true);
  });

  it("rejects a changed body", () => {
    expect(verifyTelnyxSignature(body + " ", sign(body, ts), ts, publicKeyB64)).toBe(false);
  });

  it("rejects a wrong key", () => {
    const other = makeTestKeyPair();
    expect(verifyTelnyxSignature(body, sign(body, ts), ts, other.publicKeyB64)).toBe(false);
  });

  it("rejects an old timestamp", () => {
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    expect(verifyTelnyxSignature(body, sign(body, old), old, publicKeyB64)).toBe(false);
    expect(verifyTelnyxSignature(body, sign(body, old), old, publicKeyB64, 0)).toBe(true);
  });

  it("rejects missing headers", () => {
    expect(verifyTelnyxSignature(body, undefined, ts, publicKeyB64)).toBe(false);
    expect(verifyTelnyxSignature(body, sign(body, ts), undefined, publicKeyB64)).toBe(false);
  });
});
