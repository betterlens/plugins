const project = "betterlens-test-" + crypto.randomUUID();
function compose(...args: string[]) {
  const result = Bun.spawnSync(["docker", "compose", "-p", project, "-f", "compose.test.yml", ...args], {
    stderr: "inherit",
  });
  if (result.exitCode) throw new Error("Docker Compose failed");
  return result.stdout.toString().trim();
}

try {
  compose("up", "-d", "--wait");
  const host = compose("port", "db", "5432");
  if (!/^127\.0\.0\.1:\d+$/.test(host)) throw new Error("Expected a disposable localhost database");
  const test = Bun.spawnSync(["bun", "--no-env-file", "test", "--timeout", "15000"], {
    env: {
      ...process.env,
      BETTERLENS_DISPOSABLE_PG: "postgres://plugin_tests:local_only@" + host + "/plugin_tests",
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exitCode = test.exitCode;
} finally {
  compose("down", "--volumes");
}
