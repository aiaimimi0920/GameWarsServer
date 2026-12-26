import { createHash, randomUUID } from "node:crypto";

export function syntheticMp4(durationMs, timescale = 1000) {
  const ftyp = Buffer.alloc(20);
  ftyp.writeUInt32BE(20, 0);
  ftyp.write("ftypisom", 4, "ascii");
  ftyp.write("isom", 16, "ascii");
  const mdat = Buffer.alloc(24);
  mdat.writeUInt32BE(24, 0);
  mdat.write("mdat", 4, "ascii");
  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write("mvhd", 4, "ascii");
  mvhd.writeUInt32BE(timescale, 20);
  mvhd.writeUInt32BE(Math.round((durationMs * timescale) / 1000), 24);
  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write("moov", 4, "ascii");
  mvhd.copy(moov, 8);
  return Buffer.concat([ftyp, mdat, moov]);
}

export function makeMemoryEdgeCache({ supportRange = true } = {}) {
  const entries = new Map();
  let puts = 0;
  const cache = {
    async match(req) {
      const url = typeof req === "string" ? req : req.url;
      const stored = entries.get(url);
      if (!stored) return undefined;
      const rangeHeader = req instanceof Request ? req.headers.get("range") : null;
      if (rangeHeader && supportRange) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (match) {
          const start = Number(match[1]);
          const end = Number(match[2]);
          const slice = stored.bytes.subarray(start, end + 1);
          const headers = new Headers(stored.headers);
          headers.set("Content-Range", `bytes ${start}-${end}/${stored.bytes.byteLength}`);
          headers.set("Content-Length", String(slice.byteLength));
          return new Response(slice, { status: 206, headers });
        }
      }
      return new Response(stored.bytes, { status: 200, headers: new Headers(stored.headers) });
    },
    async put(req, res) {
      puts += 1;
      const url = typeof req === "string" ? req : req.url;
      entries.set(url, {
        bytes: new Uint8Array(await res.arrayBuffer()),
        headers: new Headers(res.headers),
      });
    },
    async delete(req) {
      return entries.delete(typeof req === "string" ? req : req.url);
    },
  };
  return { cache, entries, stats: () => ({ puts, size: entries.size }) };
}

export function makeExecCtx() {
  const pending = [];
  let rejected = 0;
  return {
    ctx: {
      waitUntil(promise) {
        pending.push(
          Promise.resolve(promise).catch(() => {
            rejected += 1;
          }),
        );
      },
      passThroughOnException() {},
    },
    async drain() {
      await Promise.all(pending.splice(0));
      return rejected;
    },
  };
}

// 等每个请求独立完成发布校验再放行回源，不依赖跟随者是否访问 Cache API。
export function afterPublicationChecks(db, count, done) {
  let checked = 0;
  return {
    get checks() {
      return checked;
    },
    prepare(sql) {
      const stmt = db.prepare(sql);
      if (!sql.includes("FROM game_publications p")) return stmt;
      return {
        bind(...args) {
          const bound = stmt.bind(...args);
          return {
            async first(...cols) {
              const row = await bound.first(...cols);
              if (++checked === count) setImmediate(done);
              return row;
            },
          };
        },
      };
    },
  };
}

export function wrapDb(db, interceptAll) {
  const stats = { prepareSql: [], batchCalls: 0 };
  const proxy = {
    prepare(sql) {
      stats.prepareSql.push(sql);
      const stmt = db.prepare(sql);
      if (!interceptAll?.(sql)) return stmt;
      return {
        bind(...args) {
          const bound = stmt.bind(...args);
          return {
            all: () => interceptAll(sql, () => bound.all()),
            first: (...a) => bound.first(...a),
            run: (...a) => bound.run(...a),
          };
        },
      };
    },
    batch(stmts) {
      stats.batchCalls += 1;
      return db.batch(stmts);
    },
    exec: (...args) => db.exec(...args),
    dump: (...args) => db.dump(...args),
  };
  return { db: proxy, stats };
}

export async function withMockCaches(cache, fn) {
  const prev = globalThis.caches;
  globalThis.caches = { default: cache };
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete globalThis.caches;
    else globalThis.caches = prev;
  }
}

export async function withFixedLengthStreamShim(fn) {
  const prev = globalThis.FixedLengthStream;
  if (!prev) {
    globalThis.FixedLengthStream = class extends TransformStream {
      constructor(_size) {
        super();
      }
    };
  }
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete globalThis.FixedLengthStream;
    else globalThis.FixedLengthStream = prev;
  }
}

export async function seedPublishedWithHtml(f, { slug, html, owner = "user:author" }) {
  const [gameId, verId, pubId, now] = [randomUUID(), randomUUID(), randomUUID(), Date.now()];
  const bytes = new TextEncoder().encode(html);
  const sha = createHash("sha256").update(bytes).digest("hex");
  await f.bucket.put(`game-blobs/${sha}`, bytes, {
    sha256: sha,
    httpMetadata: { contentType: "text/html" },
  });
  await f.db.batch([
    f.db
      .prepare(
        `INSERT INTO games (id, owner, slug, title, summary, orientation, controls_json, state, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, '摘要', 'landscape', '["touch"]', 'active', 1, ?, ?)`,
      )
      .bind(gameId, owner, slug, `Title ${slug}`, now, now),
    f.db
      .prepare(
        "INSERT INTO game_creators (id, owner) VALUES (lower(hex(randomblob(16))), ?) ON CONFLICT(owner) DO NOTHING",
      )
      .bind(owner),
    f.db
      .prepare(
        `INSERT INTO game_versions
          (id, game_id, label, game_revision, title, summary, orientation, controls_json, entry_path,
           total_bytes, file_count, boot_files_json, overview_clip_json, manifest_json, state, revision, created_at, updated_at)
         VALUES (?, ?, 'v1', 1, ?, '摘要', 'landscape', '["touch"]', 'index.html', ?, 1, '["index.html"]', NULL, '{}', 'approved', 2, ?, ?)`,
      )
      .bind(verId, gameId, `Title ${slug}`, bytes.byteLength, now, now),
    f.db
      .prepare(
        "INSERT INTO game_blobs (sha256, size, content_type, duration_ms, created_at) VALUES (?, ?, 'text/html', NULL, ?) ON CONFLICT(sha256) DO NOTHING",
      )
      .bind(sha, bytes.byteLength, now),
    f.db
      .prepare(
        "INSERT INTO game_version_files (version_id, path, sha256, size, content_type) VALUES (?, 'index.html', ?, ?, 'text/html')",
      )
      .bind(verId, sha, bytes.byteLength),
    f.db
      .prepare(
        "INSERT INTO game_publications (id, game_id, version_id, version_revision, state, revision, published_at, updated_at) VALUES (?, ?, ?, 2, 'published', 1, ?, ?)",
      )
      .bind(pubId, gameId, verId, now, now),
  ]);
  return { gameId, verId, pubId, sha, bytes };
}
