import { createHash, createPublicKey, verify } from "node:crypto";
import { Centrifuge } from "centrifuge";
import WebSocket from "ws";
import { z } from "zod";

const endpoint = "wss://ws.betterlens.dev/connection/websocket";
const publicKey = createPublicKey({ format: "jwk", key: {
  kty: "OKP", crv: "Ed25519", x: Buffer.from("YSyUG0UxpR7Bg+5eRikzjBM8JdtyEOrvgcmUTmGjYj4=", "base64").toString("base64url"),
} });
const envelope = z.strictObject({
  message: z.string().max(16384),
  signature: z.string().length(88),
});
const instruction = z.strictObject({
  id: z.string().uuid(),
  client: z.string().uuid(),
  project: z.string().length(64),
  reply: z.string().regex(/^reply:[a-f0-9-]{36}$/),
  expires: z.number().int(),
  action: z.string().max(1024),
  params: z.record(z.string(), z.union([z.string(), z.number()])),
});
type Reader = (action: string, params: unknown) => Promise<unknown>;

/* Verify the exact UTF-8 bytes before parsing, including the destination and expiry. */
export function verifier(project: string, key = publicKey) {
  const seen = new Map<string, number>();
  return (data: unknown, client: string) => {
    const { message, signature } = envelope.parse(data);
    const bytes = Buffer.from(message);
    if (bytes.length > 16384 || !verify(null, bytes, key, Buffer.from(signature, "base64"))) return;
    const cmd = instruction.parse(JSON.parse(message));
    const now = Date.now();
    if (cmd.project !== project || cmd.client !== client || cmd.expires < now || cmd.expires > now + 15000) return;
    for (const [id, expiry] of seen) if (expiry < now) seen.delete(id);
    if (seen.has(cmd.id)) return;
    seen.set(cmd.id, cmd.expires);
    return cmd;
  };
}

class NodeSocket extends WebSocket {
  constructor(url: string) {
    super(url, { perMessageDeflate: false, maxPayload: 65536 });
    this.on("unexpected-response", (request, response) => {
      if (response.headers["cf-mitigated"] === "challenge")
        console.warn("[BetterLens] Cloudflare challenged the WebSocket connection.");
      response.resume();
      request.destroy(new Error("WebSocket upgrade refused"));
    });
  }
}

/* Replacing the same connector on a hot reload must not leave the old connection active. */
const runtime = globalThis as typeof globalThis & { betterLensSockets?: Map<string, () => void> };
const sockets = runtime.betterLensSockets ??= new Map<string, () => void>();
export function connect(apiKey: string, read: Reader) {
  const project = createHash("sha256").update(apiKey).digest("hex");
  sockets.get(project)?.();
  const validate = verifier(project);
  const socket = new Centrifuge(endpoint, {
    websocket: typeof Bun === "undefined" ? NodeSocket : globalThis.WebSocket,
    data: { apiKey }, minReconnectDelay: 2000, maxReconnectDelay: 60000,
  });
  let current = "";
  let stopped = false;
  let retryDelay = 30_000;
  let retry: ReturnType<typeof setTimeout> | undefined;
  socket.on("connected", ({ client }) => {
    current = client;
    retryDelay = 30_000;
  });
  socket.on("connecting", () => { current = ""; });
  socket.on("disconnected", ({ code }) => {
    current = "";
    if (stopped) return;
    if (code === 4501) {
      // The app may start before its key is registered in BetterLens.
      if (retryDelay === 30_000) console.warn("[BetterLens] Check the connector key. Retrying automatically.");
      retry = setTimeout(() => socket.connect(), retryDelay).unref();
      retryDelay = Math.min(retryDelay * 2, 300_000);
    } else if (code === 4502) {
      retry = setTimeout(() => socket.connect(), 120_000 + Math.random() * 180_000);
    } else {
      console.warn("[BetterLens] Connection refused. Check the connector key and project access.");
    }
  });
  socket.on("publication", ({ channel, data }) => {
    if (!current || channel !== "cmd:" + current) return;
    void respond(data, current).catch(() => { /* Ignore invalid commands and interrupted reads. */ });
  });
  async function respond(data: unknown, client: string) {
    const cmd = validate(data, client);
    if (!cmd) return;
    let result: { status: number; body?: unknown };
    try {
      result = { status: 200, body: await read(cmd.action, cmd.params) };
      if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) result = { status: 413 };
    } catch (error) {
      result = { status: (error as { statusCode?: number })?.statusCode ?? 503 };
    }
    if (current === client && Date.now() <= cmd.expires)
      await socket.publish(cmd.reply, { id: cmd.id, ...result });
  }
  sockets.set(project, () => {
    stopped = true;
    clearTimeout(retry);
    socket.disconnect();
  });
  socket.connect();
}
