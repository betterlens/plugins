import { timingSafeEqual } from "node:crypto";
import { APIError } from "better-auth/api";

export function checkToken(token: string) {
  if (!/^[!-~]{32,}$/.test(token)) throw new TypeError("Expected a service secret of at least 32 characters");
}

export function requireToken(headers: Headers | undefined, token?: string) {
  const actual = Buffer.from(headers?.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + token);
  if (!token || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new APIError("UNAUTHORIZED");
  }
}
