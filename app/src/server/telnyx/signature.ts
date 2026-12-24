import crypto from "node:crypto";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

// Telnyx signs `${timestamp}|${rawBody}` with Ed25519; the public key is on the portal (Account > Public Key).
export function verifyTelnyxSignature(
  rawBody: string,
  signatureB64: string | undefined,
  timestamp: string | undefined,
  publicKeyB64: string,
  toleranceSec = 300,
): boolean {
  if (!signatureB64 || !timestamp || !publicKeyB64) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  if (toleranceSec > 0 && Math.abs(Date.now() / 1000 - ts) > toleranceSec) return false;
  try {
    const key = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyB64, "base64")]),
      format: "der",
      type: "spki",
    });
    return crypto.verify(null, Buffer.from(`${timestamp}|${rawBody}`), key, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

// For tests: an Ed25519 key pair in the same base64 form Telnyx uses, plus a signer.
export function makeTestKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const publicKeyB64 = spki.subarray(ED25519_SPKI_PREFIX.length).toString("base64");
  const sign = (rawBody: string, timestamp: string) =>
    crypto.sign(null, Buffer.from(`${timestamp}|${rawBody}`), privateKey).toString("base64");
  return { publicKeyB64, sign };
}
