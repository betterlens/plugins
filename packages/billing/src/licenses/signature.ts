import { createPrivateKey, createPublicKey } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";

export interface License {
  userId: string;
  license: string;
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
  return ({ userId, license, expiresAt }: License) =>
    new SignJWT({ license })
      .setProtectedHeader({ alg: "EdDSA", typ })
      .setAudience(product)
      .setSubject(userId)
      .setExpirationTime(Math.floor(+expiresAt / 1000))
      .sign(key);
}

// The offline client pins its own public key, product and authenticated account.
export async function verifyLicense(
  token: string,
  expected: { publicKey: string; product: string; userId: string },
): Promise<License> {
  const key = createPublicKey(expected.publicKey);
  if (!expected.product || !expected.userId || key.asymmetricKeyType !== "ed25519")
    throw new Error("Invalid license verifier");
  const { payload } = await jwtVerify(token, key, {
    algorithms: ["EdDSA"],
    typ,
    audience: expected.product,
    subject: expected.userId,
    requiredClaims: ["exp"],
  });
  if (typeof payload.license !== "string" || !payload.license) throw new Error("Invalid license");
  return { userId: expected.userId, license: payload.license, expiresAt: new Date(payload.exp! * 1000) };
}
