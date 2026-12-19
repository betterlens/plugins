import { createPrivateKey, createPublicKey } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";

export interface License {
  id: string;
  license: string;
  fingerprint: string;
  expiresAt: Date;
}

export interface SigningOptions {
  product: string;
  privateKey: string;
}

const typ = "betterlens-license+jwt";

export function signer({ product, privateKey }: SigningOptions) {
  const key = createPrivateKey(privateKey);
  if (!product.trim() || key.asymmetricKeyType !== "ed25519")
    throw new Error("Expected product and Ed25519 signing key");
  return ({ id, license, fingerprint, expiresAt }: License) =>
    new SignJWT({ license, fingerprint })
      .setProtectedHeader({ alg: "EdDSA", typ })
      .setAudience(product)
      .setSubject(id)
      .setExpirationTime(Math.floor(+expiresAt / 1000))
      .sign(key);
}

// The desktop app supplies its own fingerprint and pins the product and public key.
export async function verifyLicense(
  token: string,
  expected: { publicKey: string; product: string; fingerprint: string },
): Promise<License> {
  const key = createPublicKey(expected.publicKey);
  if (!expected.product || !expected.fingerprint || key.asymmetricKeyType !== "ed25519")
    throw new Error("Invalid license verifier");
  const { payload } = await jwtVerify(token, key, {
    algorithms: ["EdDSA"],
    typ,
    audience: expected.product,
    requiredClaims: ["sub", "exp"],
  });
  if (!payload.sub || typeof payload.license !== "string" || payload.fingerprint !== expected.fingerprint)
    throw new Error("Invalid license");
  return {
    id: payload.sub,
    license: payload.license,
    fingerprint: expected.fingerprint,
    expiresAt: new Date(payload.exp! * 1000),
  };
}
