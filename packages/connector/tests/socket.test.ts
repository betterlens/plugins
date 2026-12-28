import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, jest, spyOn, test } from "bun:test";
import { Centrifuge } from "centrifuge";
import { connect, verifier } from "../src/socket.js";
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

test("an unregistered key retries until connected without restarting the app", () => {
  jest.useFakeTimers();
  let socket: Centrifuge;
  const attempts = spyOn(Centrifuge.prototype, "connect").mockImplementation(function (this: Centrifuge) {
    socket = this;
  });
  try {
    connect(project, async () => ({}));
    for (const delay of [30, 60, 120, 240, 300, 300]) {
      attempts.mockClear();
      socket!.emit("disconnected", { code: 4501, reason: "Invalid key" });
      jest.advanceTimersByTime(delay * 1000 - 1);
      expect(attempts).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(attempts).toHaveBeenCalledTimes(1);
    }
    socket!.emit("connected", { client, transport: "websocket" });
    jest.advanceTimersByTime(600_000);
    expect(attempts).toHaveBeenCalledTimes(1);
  } finally {
    attempts.mockRestore();
    jest.useRealTimers();
  }
});
