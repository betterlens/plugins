import { Database } from "bun:sqlite";
import { onTestFinished } from "bun:test";
import { Pool } from "pg";
import { betterAuth, type BetterAuthPlugin, type BetterAuthOptions } from "better-auth";
import { getMigrations } from "better-auth/db/migration";

export const origin = "http://localhost:3000";
export const token = "local-testing-only-no-external-access";
export const postgres = process.env.BETTERLENS_DISPOSABLE_PG;
if (postgres && !/^postgres:\/\/plugin_tests:local_only@127\.0\.0\.1:\d+\/plugin_tests$/.test(postgres)) {
  throw new Error("Expected the disposable PostgreSQL test instance");
}
export function clock() {
  let ms = Date.now();
  return {
    now: () => new Date(ms),
    operationId: () => Bun.randomUUIDv7("hex", ms),
    advance: (delta: number) => {
      ms += delta;
    },
  };
}

export function sessionStorage() {
  const store = new Map<string, string>();
  const secondaryStorage = {
    get: (key: string) => store.get(key) ?? null,
    set: (key: string, value: string) => {
      store.set(key, value);
    },
    delete: (key: string) => {
      store.delete(key);
    },
    getAndDelete(key: string) {
      const value = store.get(key);
      store.delete(key);
      return value ?? null;
    },
    increment: () => 1,
  };
  return { store, secondaryStorage };
}

export async function database(file?: string) {
  if (!postgres || file) {
    const db = new Database(file ?? ":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    onTestFinished(() => db.close());
    return db;
  }
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const pool = new Pool({
    connectionString: postgres,
    options: "-c search_path=" + schema,
    application_name: schema,
  });
  onTestFinished(async () => {
    try {
      await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    } finally {
      await pool.end();
    }
  });
  await pool.query("CREATE SCHEMA " + schema);
  return pool;
}

export async function setup<const T extends BetterAuthPlugin[]>(
  plugins: T,
  existing?: Database | Pool,
  overrides: Pick<BetterAuthOptions, "secondaryStorage" | "session" | "rateLimit"> = {},
) {
  const options = {
    database: existing ?? (await database()),
    plugins,
    baseURL: origin,
    secret: "local-tests-only-better-auth-dummy-3azQ27",
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: false },
    ...overrides,
    telemetry: { enabled: false },
    logger: { disabled: true },
  };
  await (await getMigrations(options)).runMigrations();
  const auth = betterAuth(options);
  const { adapter } = await auth.$context;
  async function user(email = "test@example.com") {
    return adapter.create<{ id: string } & Record<string, unknown>>({
      model: "user",
      data: {
        name: "Test",
        email,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
  }
  function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
    return auth.handler(
      new Request(origin + "/api/auth" + path, {
        method: body === undefined ? "GET" : "POST",
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { "content-type": "application/json", ...(headers.cookie ? { origin } : {}), ...headers },
      }),
    );
  }
  return { auth, adapter, user, request };
}
