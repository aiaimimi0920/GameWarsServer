import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Miniflare } from "miniflare";
import { build } from "./build.mjs";
import { artifactRoot, root } from "./source-scope.mjs";

const output = await build();
const bundle = path.join(output, "index.js");
const manifest = JSON.parse(await readFile(path.join(output, "manifest.json"), "utf8"));
const modules = {};
for (const name of Object.keys(manifest.modules)) {
  modules[name] = { type: "text", contents: await readFile(path.join(output, name), "utf8") };
}

const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = await exportJWK(publicKey);
const persist = await mkdtemp(path.join(artifactRoot, "gamewars-trial-"));

const mf = new Miniflare({
  cf: false,
  telemetry: { enabled: false },
  resourcePersistencePath: persist,
  resourceTmpPath: path.join(persist, "tmp"),
  workers: [
    {
      config: {
        name: "gamewars-trial",
        compatibilityDate: "2026-10-01",
        compatibilityFlags: ["enable_request_signal"],
        manifest: {
          mainModule: "index.js",
          modulesRoot: output,
          modules: {
            "index.js": { type: "esm", contents: await readFile(bundle, "utf8") },
            ...modules,
          },
        },
        env: {
          DB: { type: "d1", id: "gamewars-trial-db" },
          OBJECTS: { type: "r2", name: "gamewars-trial-objects" },
          AUTH_PUBLIC_JWK: { type: "text", value: JSON.stringify(jwk) },
          AUTH_ISSUER: { type: "text", value: "https://trial.gamewars.local" },
          AUTH_AUDIENCE: { type: "text", value: "gamewars-trial" },
          REVIEWER_PRINCIPALS: { type: "text", value: JSON.stringify(["trial:10002"]) },
        },
      },
    },
  ],
});

const db = await mf.getD1Database("DB");
for (const name of (await readdir(path.join(root, "db")))
  .filter((f) => f.endsWith(".sql"))
  .sort()) {
  const sql = await readFile(path.join(root, "db", name), "utf8");
  await db.batch(
    sql
      .split(";")
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
}

async function issueToken(principal) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    sub: principal,
    iat: now,
    exp: now + 900,
    iss: "https://trial.gamewars.local",
    aud: "gamewars-trial",
  })
    .setProtectedHeader({ alg: "RS256" })
    .sign(privateKey);
}

const server = createServer(async (req, res) => {
  if (req.url === "/__trial/tokens" && req.method === "GET") {
    const body = JSON.stringify({
      creator_10001: await issueToken("trial:10001"),
      reviewer_10002: await issueToken("trial:10002"),
      player_10003: await issueToken("trial:10003"),
    });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(body);
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyBuf = chunks.length ? Buffer.concat(chunks) : undefined;
  const upstream = await mf.dispatchFetch(`http://127.0.0.1:8788${req.url}`, {
    method: req.method,
    headers: req.headers,
    ...(bodyBuf && !["GET", "HEAD"].includes(req.method ?? "GET") ? { body: bodyBuf } : {}),
  });
  res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
  if (upstream.body) {
    for await (const chunk of upstream.body) res.write(chunk);
  }
  res.end();
});

server.listen(8788, "127.0.0.1", () => {
  console.log("GameWars Local Trial ready at http://127.0.0.1:8788");
  console.log("Fetch fresh 15-min trial tokens at http://127.0.0.1:8788/__trial/tokens");
});
