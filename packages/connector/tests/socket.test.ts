import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, test } from "bun:test";
import { verifier } from "../src/socket.js";
import { connector } from "../src/index.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const project = "a".repeat(64);
const client = randomUUID();
function command(expires = Date.now() + 6000) {
  const message = JSON.stringify({
    id: randomUUID(), client, project, expires,
    reply: "reply:" + randomUUID(), action: "users", params: {},
  });
  return { message, signature: sign(null, Buffer.from(message), privateKey).toString("base64") };
}

test("WebSocket mode exposes no HTTP endpoints", () => {
  expect("endpoints" in connector({ apiKey: project })).toBe(false);
});

test("only the intended client can accept a signed read, once", () => {
  const read = verifier(project, publicKey);
  const data = command();
  expect(verifier(project)(data, client)).toBeUndefined();
  expect(verifier("b".repeat(64), publicKey)(data, client)).toBeUndefined();
  expect(read(data, randomUUID())).toBeUndefined();
  expect(read({ ...data, message: data.message.replace("users", "sessions") }, client)).toBeUndefined();
  expect(read(command(Date.now() - 1), client)).toBeUndefined();
  expect(read(command(Date.now() + 60000), client)).toBeUndefined();
  expect(read(data, client)?.action).toBe("users");
  expect(read(data, client)).toBeUndefined();
});
