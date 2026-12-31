import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import {
  afterPublicationChecks,
  makeExecCtx,
  makeMemoryEdgeCache,
  seedPublishedWithHtml,
  withFixedLengthStreamShim,
  withMockCaches,
} from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

for (const fail of [false, true]) {
  test(`共享尾窗慢写期间只复用覆盖区间，写${fail ? "失败" : "成功"}后释放`, {
    timeout: 20000,
  }, async (t) => {
    const f = await fixture();
    const opened = Promise.withResolvers();
    const headers = Promise.withResolvers();
    const putting = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const looking = Promise.withResolvers();
    const lookup = Promise.withResolvers();
    try {
      const worker = await hostWorker();
      const size = 2 << 20;
      const length = 128 * 1024;
      const offset = size - length;
      const tail = Array.from({ length: 8 }, (_, i) => String.fromCharCode(66 + i).repeat(16384));
      const html = "A".repeat(offset) + tail.join("");
      const a = await seedPublishedWithHtml(f, { slug: "tail-put-a", html });
      const b = await seedPublishedWithHtml(f, { slug: "tail-put-b", html });
      const { ctx, drain } = makeExecCtx();
      const edge = makeMemoryEdgeCache();
      const reads = [];
      let matches = 0;
      const cache = {
        async match(req) {
          if (req.headers.get("Range") === `bytes=${size - 3}-${size - 1}`) {
            looking.resolve();
            return lookup.promise;
          }
          matches++;
          return edge.cache.match(req);
        },
        async put(req, res) {
          putting.resolve();
          await finish.promise;
          if (fail) throw new Error("tail put rejected");
          return edge.cache.put(req, res);
        },
      };
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 2, headers.resolve),
        OBJECTS: {
          head: async () => null,
          async get(key, opts) {
            reads.push(opts?.range ?? null);
            opened.resolve();
            await headers.promise;
            return f.bucket.get(key, opts);
          },
        },
      };
      const load = (pub, range, target = env) => {
        const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
        return worker.fetch(
          new Request(url, { headers: range ? { Range: range } : {} }),
          target,
          ctx,
        );
      };
      const seek = async (pub, start, len, source = "MISS") => {
        const end = start + len - 1;
        const res = await load(pub, `bytes=${start}-${end}`);
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${size}`);
        assert.equal(res.headers.get("Content-Length"), String(len));
        assert.equal(res.headers.get("X-GameWars-Blob-Cache"), source);
        assert.ok((await res.text()) === html.slice(start, end + 1));
      };
      await withFixedLengthStreamShim(() =>
        withMockCaches(cache, async () => {
          // 单独挂起一次先于并发回源发起的缓存查找，不计入下面 11 次请求。
          const late = load(a, "bytes=-3", { ...env, DB: f.db });
          await looking.promise;
          const first = seek(a, offset, length);
          await opened.promise;
          await Promise.all([first, seek(b, offset, length)]);
          await putting.promise;
          for (let i = 1; i <= 8; i++) await seek(b, size - i * 16384, i * 16384);
          await seek(a, offset + 32767, 2);
          const bytes = reads.reduce((sum, range) => sum + (range?.length ?? size), 0);
          t.diagnostic(
            `11 GET: D1=${env.DB.checks}, edge=${matches}, R2=${reads.length}, bytes=${bytes}`,
          );
          assert.equal(env.DB.checks, 11);
          assert.equal(matches, 1);
          assert.deepEqual(reads, [{ offset, length }]);

          lookup.resolve();
          const delayed = await late;
          assert.equal(delayed.status, 206);
          assert.equal(await delayed.text(), html.slice(-3));
          assert.equal(reads.length, 1);
          const head = new Request(`https://gamewars.test/v1/games/play/${b.pubId}/index.html`, {
            method: "HEAD",
          });
          assert.equal((await worker.fetch(head, env, ctx)).status, 404, "尾段不能证明整块可用");
          const other = { ...env, OBJECTS: { get: async () => null } };
          assert.equal((await load(a, "bytes=-2", other)).status, 404);
          await seek(a, offset - 1, 2);
          const full = await load(b);
          assert.equal(full.status, 200);
          assert.ok((await full.text()) === html);
          assert.deepEqual(reads.slice(1), [{ offset: offset - 1, length: 2 }, null]);
          await f.db
            .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
            .bind(a.pubId)
            .run();
          assert.equal((await load(a, "bytes=-2")).status, 410);
          finish.resolve();
          assert.equal(await drain(), 0);
          assert.equal(edge.stats().puts, fail ? 0 : 1);
          await seek(b, size - 2, 2, fail ? "MISS" : "HIT");
          assert.equal(reads.length, fail ? 4 : 3);
          assert.equal(await drain(), 0);
        }),
      );
    } finally {
      lookup.resolve();
      headers.resolve();
      finish.resolve();
      await f.dispose();
    }
  });
}
