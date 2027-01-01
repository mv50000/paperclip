import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  closeRegisteredClients,
  createDb,
  heartbeatRuns,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { resolveMigrationConnection } from "@paperclipai/db/migration-runtime";

import { instanceSettingsService } from "./services/instance-settings.js";

async function main(): Promise<void> {
  const connection = await resolveMigrationConnection();
  const db = createDb(connection.connectionString, { maxConnections: 1 });

  try {
    const experimental = await instanceSettingsService(db).getExperimental();
    const persistedActiveNativeRun = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.runtimeMode, "native"),
          inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
        ),
      )
      .limit(1)
      .then((rows) => rows.length > 0);
    const persistedRetryableFailedNativeRun = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .innerJoin(
        nativeRunFinalizations,
        eq(nativeRunFinalizations.runId, heartbeatRuns.id),
      )
      .where(
        and(
          eq(heartbeatRuns.runtimeMode, "native"),
          eq(heartbeatRuns.status, "failed"),
          eq(nativeRunFinalizations.phase, "retryable_failure"),
          isNull(nativeRunFinalizations.resultId),
        ),
      )
      .limit(1)
      .then((rows) => rows.length > 0);
    const persistedNativeRun =
      persistedActiveNativeRun || persistedRetryableFailedNativeRun;

    console.log(
      JSON.stringify({
        // --- RK9 Custom (RK9-705) ---
        // Upstream v2026.1106.0 also requires the binary on every platform that supports the Runner. Production
        // starts with `pnpm dev:once` and has no cargo, so that rule makes the service exit on each start.
        // The fork builds the binary only when a flag or a stored native run needs it.
        nativeRunnerRequired: experimental.enableNativeRunner === true
          || experimental.enableOpenAiDot === true
          || persistedNativeRun,
        rolloutEnabled: experimental.enableNativeRunner === true,
        dotRolloutEnabled: experimental.enableOpenAiDot === true,
        persistedNativeRun,
        persistedActiveNativeRun,
        persistedRetryableFailedNativeRun,
      }),
    );
  } finally {
    await closeRegisteredClients(connection.connectionString);
    await connection.stop();
  }
}

main().catch((error) => {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
