import { json } from "../http";
import type { IdentityConfig } from "../identity";
import { fixedVerificationKeys } from "../identity/keys";
import { type NAccountEnv, naccountConfig } from "../identity/naccount-config";

const gameTables = [
  "games",
  "game_blobs",
  "game_versions",
  "game_version_files",
  "game_version_slices",
  "game_publications",
  "game_preview_tickets",
  "game_saves",
  "game_events",
  "game_creators",
  "game_reactions",
  "game_creator_follows",
];

const coreTables = ["mutation_requests", ...gameTables];

export interface StorageEnv {
  DB: D1Database;
  OBJECTS: R2Bucket;
}

const verifiedTablesCache = new WeakMap<D1Database, Map<number, number>>();
const SCHEMA_CACHE_TTL_MS = 30_000;

async function hasTables(db: D1Database, required: string[]) {
  const now = Date.now();
  let perDb = verifiedTablesCache.get(db);
  const cachedUntil = perDb?.get(required.length) ?? 0;
  if (cachedUntil > now) return true;

  const row = await db
    .prepare(`SELECT count(*) AS n FROM sqlite_schema
      WHERE type = 'table' AND name IN (${required.map(() => "?").join(",")})`)
    .bind(...required)
    .first<{ n: number }>();
  const ok = row?.n === required.length;
  if (ok) {
    if (!perDb) {
      perDb = new Map<number, number>();
      verifiedTablesCache.set(db, perDb);
    }
    perDb.set(required.length, now + SCHEMA_CACHE_TTL_MS);
  }
  return ok;
}

function storageReady(bucket: R2Bucket) {
  return probe(async () => {
    await bucket.head("__gamewars_readiness_probe__");
    return true;
  });
}

async function probe(action: () => Promise<boolean>) {
  try {
    return (await action()) ? "available" : "unavailable";
  } catch {
    return "unavailable";
  }
}

export async function readiness(env: StorageEnv & IdentityConfig & NAccountEnv) {
  const [identity, database, storage] = await Promise.all([
    probe(async () => {
      if (env.NACCOUNT_ISSUER) {
        naccountConfig(env);
        return true;
      }
      if (!env.AUTH_ISSUER || !env.AUTH_AUDIENCE) return false;
      await fixedVerificationKeys(env);
      return true;
    }),
    probe(() =>
      hasTables(
        env.DB,
        env.NACCOUNT_ISSUER ? [...coreTables, "auth_sessions", "auth_transactions"] : coreTables,
      ),
    ),
    storageReady(env.OBJECTS),
  ]);
  const ready = [identity, database, storage].every((state) => state === "available");
  return json(
    {
      service: "gamewars",
      scope: "private_dependencies",
      status: ready ? "ready" : "degraded",
      checks: { identity, database, storage },
    },
    ready ? 200 : 503,
  );
}

export async function gameReadiness(env: StorageEnv) {
  const [database, storage] = await Promise.all([
    probe(() => hasTables(env.DB, gameTables)),
    storageReady(env.OBJECTS),
  ]);
  const ready = database === "available" && storage === "available";
  return json(
    { status: ready ? "ready" : "degraded", checks: { database, storage } },
    ready ? 200 : 503,
  );
}
