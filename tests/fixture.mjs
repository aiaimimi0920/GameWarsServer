import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Log, LogLevel, Miniflare } from "miniflare";
import { textModules } from "./worker-fixture.mjs";

export const reviewerConfig = JSON.stringify(["user:reviewer-1", "user:reviewer-2"]);

export async function fixture({
  schema = true,
  identity = true,
  reviewers = reviewerConfig,
  textEnv = {},
} = {}) {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  const bundle = process.env.GAMEWARS_BUNDLE;
  if (!bundle) throw new Error("GAMEWARS_BUNDLE_REQUIRED");
  const persist = await mkdtemp(
    path.join(path.dirname(path.dirname(bundle)), "gamewars-test-storage-"),
  );
  const mf = new Miniflare({
    cf: false,
    log: new Log(LogLevel.ERROR),
    telemetry: { enabled: false },
    unsafeTriggerHandlers: true,
    resourcePersistencePath: persist,
    resourceTmpPath: path.join(persist, "tmp"),
    workers: [
      {
        config: {
          name: "gamewars-test",
          compatibilityDate: "2026-10-01",
          compatibilityFlags: ["enable_request_signal"],
          manifest: {
            mainModule: "index.js",
            modulesRoot: path.dirname(bundle),
            modules: {
              "index.js": { type: "esm", contents: await readFile(bundle, "utf8") },
              ...(await textModules(bundle)),
            },
          },
          env: {
            DB: { type: "d1", id: "gamewars-test-db" },
            OBJECTS: { type: "r2", name: "gamewars-test-objects" },
            RATE_LIMIT_PUBLIC_PER_MIN: { type: "text", value: "10000" },
            RATE_LIMIT_AUTH_PER_MIN: { type: "text", value: "10000" },
            RATE_LIMIT_WRITE_PER_MIN: { type: "text", value: "10000" },
            ...Object.fromEntries(
              Object.entries(textEnv).map(([k, v]) => [k, { type: "text", value: String(v) }]),
            ),
            ...(reviewers === undefined
              ? {}
              : { REVIEWER_PRINCIPALS: { type: "text", value: reviewers } }),
            ...(identity
              ? {
                  AUTH_PUBLIC_JWK: { type: "text", value: JSON.stringify(jwk) },
                  AUTH_ISSUER: { type: "text", value: "https://identity.gamewars.test" },
                  AUTH_AUDIENCE: { type: "text", value: "gamewars-test" },
                }
              : {}),
          },
        },
      },
    ],
  });

  try {
    const db = await mf.getD1Database("DB");
    const bucket = await mf.getR2Bucket("OBJECTS");
    if (schema) {
      const migrations = (await readdir(new URL("../db/", import.meta.url)))
        .filter((name) => name.endsWith(".sql"))
        .sort();
      const sql = (
        await Promise.all(
          migrations.map((name) => readFile(new URL(`../db/${name}`, import.meta.url), "utf8")),
        )
      ).join("\n");
      await db.batch(
        sql
          .split(";")
          .filter((part) => part.trim())
          .map((part) => db.prepare(part)),
      );
    }

    async function token(principal = "user:alice", options = {}) {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        sub: principal,
        iat: now,
        exp: now + 300,
        iss: "https://identity.gamewars.test",
        aud: "gamewars-test",
        ...options,
      })
        .setProtectedHeader({ alg: "RS256" })
        .sign(privateKey);
    }

    async function request(method, routePath, body, options = {}) {
      const auth =
        options.token === null
          ? null
          : (options.token ?? (await token(options.principal ?? "user:alice")));
      const key =
        options.key === null
          ? null
          : (options.key ??
            (["POST", "PATCH", "DELETE"].includes(method) ? `idem-${randomUUID()}` : null));
      const headers = {
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        ...(key ? { "idempotency-key": key } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(options.headers ?? {}),
      };
      const res = await mf.dispatchFetch(`http://localhost${routePath}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const contentType = res.headers.get("content-type") ?? "";
      const parsed =
        res.status === 204 || method === "HEAD"
          ? null
          : contentType.includes("application/json")
            ? await res.json()
            : await res.text();
      return { status: res.status, headers: res.headers, body: parsed };
    }

    return {
      mf,
      db,
      bucket,
      env: await mf.getBindings(),
      token,
      request,
      dispose: () => mf.dispose(),
    };
  } catch (err) {
    await mf.dispose();
    throw err;
  }
}
