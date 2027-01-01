// RK9-1434: runs scripts/outreach-window-report-test.sh, so that CI notices when
// a schema change breaks the cutover report or the rollback SQL in the runbook.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../../scripts/outreach-window-report-test.sh", import.meta.url));
const PG_ROOT = "/usr/lib/postgresql";
const hasPostgres =
  existsSync(PG_ROOT) && readdirSync(PG_ROOT).some((version) => existsSync(`${PG_ROOT}/${version}/bin/initdb`));

// The GitHub runners have PostgreSQL. A skip there would hide that nothing runs the script.
it.skipIf(!hasPostgres && !process.env.CI)("the cutover report works on the real schema", async () => {
  const child = spawn("bash", [SCRIPT], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
  expect(output).not.toMatch(/SKIP|FAIL:|VIRHE:/);
  expect({ code, output }).toMatchObject({ code: 0, output: expect.stringContaining(" 0 virhettä") });
}, 180_000);
