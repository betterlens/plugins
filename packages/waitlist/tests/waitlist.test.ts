import { expect, onTestFinished, setSystemTime, spyOn, test } from "bun:test";
import { setup } from "../../../tests/helpers.js";
import { waitlist } from "../src/index.js";

const path = "/waitlist/join";
const email = "visitor@example.org";

test("join validates the public fields and preserves the first registration", async () => {
  const { request, adapter } = await setup([waitlist()]);
  for (const body of [
    {}, { email: "invalid" }, { email, locale: "!" }, { email, locale: "a".repeat(36) },
    { email, createdAt: new Date() }, { email, id: "client" },
  ]) {
    expect((await request(path, body)).status).toBe(400);
  }
  expect(await adapter.count({ model: "waitlist" })).toBe(0);
  const first = await request(path, { email: " Visitor@EXAMPLE.org ", locale: "fr-BE" });
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ success: true });
  const rows = await adapter.findMany({ model: "waitlist" });
  expect(rows).toMatchObject([{ email, locale: "fr-BE", createdAt: expect.any(Date) }]);
  const repeat = await request(path, { email, locale: "es" });
  expect(repeat.status).toBe(200);
  expect(await repeat.json()).toEqual({ success: true });
  expect(await adapter.findMany({ model: "waitlist" })).toEqual(rows);
  for (const model of ["user", "account", "session"]) expect(await adapter.count({ model })).toBe(0);
});

test("concurrent joins produce a single row and identical responses", async () => {
  const { request, adapter } = await setup([waitlist()]);
  const results = await Promise.all([email, email.toUpperCase()].map((email) => request(path, { email })));
  for (const response of results) {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
  }
  expect(await adapter.count({ model: "waitlist" })).toBe(1);
});

test("Better Auth applies the default five requests per IP only to join", async () => {
  const { request, adapter } = await setup([waitlist()], undefined, { rateLimit: { enabled: true } });
  const ip = { "x-forwarded-for": "192.0.2.1" };
  const writes = spyOn(adapter, "create");
  for (let n = 0; n < 5; n++) {
    expect((await request(path, { email: `person${n}@example.org` }, ip)).status).toBe(200);
  }
  expect((await request(path, { email }, ip)).status).toBe(429);
  expect(writes).toHaveBeenCalledTimes(5);
  expect((await request("/get-session", undefined, ip)).status).toBe(200);
  expect((await request(path, { email }, { "x-forwarded-for": "192.0.2.2" })).status).toBe(200);
});

test("global limit reserves slots before writes and recovers as each slot expires", async () => {
  const plugin = waitlist({ rateLimit: { window: 10, max: 1, globalMax: 2 } });
  const { request, adapter } = await setup([plugin], undefined, { rateLimit: { enabled: true } });
  const writes = spyOn(adapter, "create");
  const join = (i: number) => request(path, { email: `g${i}@example.org` }, { "x-forwarded-for": `192.0.2.${i}` });
  const start = Date.now();
  onTestFinished(() => setSystemTime());
  setSystemTime(start);
  expect((await join(10)).status).toBe(200);
  expect((await join(10)).status).toBe(429);
  setSystemTime(start + 3000);
  const results = await Promise.all([join(11), join(12)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
  expect(results.find((r) => r.status === 429)?.headers.get("x-retry-after")).toBe("7");
  expect(writes).toHaveBeenCalledTimes(2);
  setSystemTime(start + 10000);
  expect((await join(10)).status).toBe(200);
  expect((await join(13)).status).toBe(429);
  setSystemTime(start + 13000);
  expect((await join(14)).status).toBe(200);
});

test("four busy submissions reject overflow before the database and release their slots", async () => {
  const { request, adapter } = await setup([waitlist({ rateLimit: { globalMax: 5 } })]);
  const gate = Promise.withResolvers<void>();
  const full = Promise.withResolvers<void>();
  const create = adapter.create.bind(adapter);
  let started = 0;
  adapter.create = async (query) => {
    if (++started === 4) full.resolve();
    if (started <= 4) await gate.promise;
    return create(query);
  };
  const pending = Array.from({ length: 4 }, () => request(path, { email }));
  try {
    await full.promise;
    const overflow = await request(path, { email: "next@example.org" });
    expect(overflow.status).toBe(429);
    expect(overflow.headers.get("x-retry-after")).toBe("1");
    expect(started).toBe(4);
  } finally {
    gate.resolve();
  }
  for (const response of await Promise.all(pending)) expect(response.status).toBe(200);
  expect((await request(path, { email: "next@example.org" })).status).toBe(200);
  expect(await adapter.count({ model: "waitlist" })).toBe(2);
});

test("global limits belong to one plugin instance", async () => {
  for (const rateLimit of [{ window: 0 }, { globalMax: -1 }, { max: 1.5 }]) {
    expect(() => waitlist({ rateLimit })).toThrow();
  }
  for (let i = 0; i < 2; i++) {
    const { request } = await setup([waitlist({ rateLimit: { globalMax: 1 } })]);
    expect((await request(path, { email })).status).toBe(200);
    expect((await request(path, { email })).status).toBe(429);
  }
});
