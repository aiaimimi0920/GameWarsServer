import type { NAccountEnv } from "../identity/naccount-config";
import { expireAuth } from "../identity/session-store";
import { observeSchedule, observeStage } from "./events";
import type { StorageEnv } from "./readiness";

async function expirePreviewTickets(db: D1Database): Promise<number> {
  const now = Date.now();
  const res = await db
    .prepare(
      `DELETE FROM game_preview_tickets
       WHERE ticket_sha256 IN (
         SELECT ticket_sha256 FROM game_preview_tickets
         WHERE expires_at <= ? ORDER BY expires_at LIMIT 200
       )`,
    )
    .bind(now)
    .run();
  return res.meta.changes;
}

export async function scheduledWork(env: StorageEnv & Pick<NAccountEnv, "NACCOUNT_ISSUER">) {
  const runId = crypto.randomUUID();
  const start = performance.now();
  let failedStages = 0;
  let firstError: string | undefined;

  const stages = [
    {
      name: "preview_tickets" as const,
      error: "PREVIEW_TICKET_CLEANUP_INCOMPLETE",
      run: async () => {
        const removed = await expirePreviewTickets(env.DB);
        return { processed: removed, completed: removed, failed: 0 };
      },
    },
    {
      name: "auth" as const,
      error: "AUTH_CLEANUP_INCOMPLETE",
      run: async () => {
        const removed = env.NACCOUNT_ISSUER ? await expireAuth(env.DB) : 0;
        return { processed: removed, completed: removed, failed: 0 };
      },
    },
  ];

  for (const stage of stages) {
    const stageStart = performance.now();
    let counts: Awaited<ReturnType<typeof stage.run>> | undefined;
    let failed = false;
    try {
      counts = await stage.run();
      failed = counts.failed > 0;
    } catch {
      failed = true;
    }
    if (failed) {
      failedStages++;
      firstError ??= stage.error;
    }
    observeStage(runId, stage.name, failed, stageStart, counts);
  }

  observeSchedule(runId, failedStages, start);
  if (firstError) throw new Error(firstError);
}
