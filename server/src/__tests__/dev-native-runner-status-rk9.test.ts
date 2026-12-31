import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, instanceSettings } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// RK9-705: `pnpm dev:once` runs this script before the server starts. When it reports nativeRunnerRequired, the dev
// runner calls cargo. Production has no cargo, so a wrong "true" makes the service exit on each start.
const run = promisify(execFile);
const serverRoot = fileURLToPath(new URL("../..", import.meta.url));
const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("dev native runner status (RK9-705)", () => {
  let database: EmbeddedPostgresTestDatabase;
  let tempRoot: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-dev-native-runner-status-");
    // A fake getconf reports a glibc that the Runner supports, so the platform never hides the defect.
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-getconf-"));
    fs.writeFileSync(path.join(tempRoot, "getconf"), "#!/bin/sh\necho 'glibc 2.41'\n", { mode: 0o755 });
  }, 120_000);

  afterAll(async () => {
    await database?.cleanup();
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  async function readStatus(experimental: Record<string, unknown>) {
    const db = createDb(database.connectionString);
    await db
      .insert(instanceSettings)
      .values({ experimental })
      .onConflictDoUpdate({ target: instanceSettings.singletonKey, set: { experimental } });
    const { stdout } = await run(
      process.execPath,
      ["--import", createRequire(import.meta.url).resolve("tsx"), "src/dev-native-runner-status.ts"],
      {
        cwd: serverRoot,
        env: {
          ...process.env,
          DATABASE_URL: database.connectionString,
          PATH: `${tempRoot}${path.delimiter}${process.env.PATH ?? ""}`,
        },
      },
    );
    return JSON.parse(stdout.trim().split("\n").at(-1)!) as { nativeRunnerRequired: boolean };
  }

  it("does not require the native binary on a supported platform while both flags are off", async () => {
    expect(await readStatus({ enableNativeRunner: false })).toMatchObject({
      nativeRunnerRequired: false,
      rolloutEnabled: false,
      dotRolloutEnabled: false,
    });
  }, 60_000);

  it.each([{ enableNativeRunner: true }, { enableNativeRunner: false, enableOpenAiDot: true }])(
    "requires the native binary for %o",
    async (experimental) => {
      expect(await readStatus(experimental)).toMatchObject({ nativeRunnerRequired: true });
    },
    60_000,
  );
});
