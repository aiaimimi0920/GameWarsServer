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

test("大文件后半段跳读只回填起点以后的数据，重播和后续窗口都命中", {
  timeout: 30000,
}, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const costs = [];
    const backwards = [];
    for (const [mib, length] of [
      [2, 131072],
      [8, 262144],
      [4, 524288],
      [6, 786432],
    ]) {
      const size = mib << 20;
      const start = (size * 3) / 4;
      const html = Array.from({ length: size / 16384 }, (_, i) =>
        String.fromCharCode(65 + (i % 26)).repeat(16384),
      ).join("");
      const pub = await seedPublishedWithHtml(f, { slug: `late-seek-${mib}`, html });
      const reads = [];
      const env = {
        ...f.env,
        OBJECTS: {
          get(key, options) {
            reads.push(options?.range ?? null);
            return f.bucket.get(key, options);
          },
        },
      };
      const edge = makeMemoryEdgeCache();
      const { ctx, drain } = makeExecCtx();
      const seek = async (offset, len, status) => {
        const end = offset + len - 1;
        const res = await worker.fetch(
          new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
            headers: { Range: `bytes=${offset}-${end}` },
          }),
          env,
          ctx,
        );
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("X-GameWars-Blob-Cache"), status);
        assert.equal(res.headers.get("Content-Length"), String(len));
        assert.equal(res.headers.get("Content-Range"), `bytes ${offset}-${end}/${size}`);
        assert.ok((await res.text()) === html.slice(offset, end + 1));
        assert.equal(await drain(), 0);
      };
      await withFixedLengthStreamShim(() =>
        withMockCaches(edge.cache, async () => {
          await seek(start, length, "MISS");
          for (let i = start; i < size; i += length) await seek(i, length, "HIT");
          await seek(size - 2, 2, "HIT");
          const bytes = reads.reduce((sum, r) => sum + (r?.length ?? size), 0);
          const cached = edge.entries.values().next().value.bytes.byteLength;
          t.diagnostic(
            `${mib} MiB late seek: R2 GET=${reads.length}, requested bytes=${bytes}, cached=${cached}`,
          );
          assert.equal(edge.stats().puts, 1);
          costs.push({ reads: reads.slice(), cached });
          // 回跳的跨界窗口必须按绝对位置取数，不能用尾段内的相对偏移。
          await seek(start - 1, 2, "MISS");
          assert.deepEqual(reads.at(-1), { offset: start - 1, length: 2 });
          await seek(start, length, "HIT");
          assert.equal(edge.stats().puts, 1);
          // 连续向前拖动时不应每退一窗就重写一次越来越大的尾段。
          await seek(start - length, length, "MISS");
          await seek(start - 2 * length, length, "HIT");
          await seek(size / 2, length, "HIT");
          await seek(start - 1, 2, "HIT");
          await seek(start, size - start, "HIT");
          const extra = reads.slice(costs.at(-1).reads.length + 1);
          t.diagnostic(
            `${mib} MiB rewind: R2 GET=${extra.length}, requested bytes=${extra.reduce((sum, r) => sum + (r?.length ?? size), 0)}`,
          );
          backwards.push(extra);
          assert.equal(edge.stats().puts, 2);
          assert.equal(edge.entries.size, 1);
        }),
      );
    }
    assert.deepEqual(backwards, [
      [
        { offset: 1441792, length: 131072 },
        { offset: 1048576, length: 393216 },
      ],
      [
        { offset: 6029312, length: 262144 },
        { offset: 4194304, length: 1835008 },
      ],
      [
        { offset: 2621440, length: 524288 },
        { offset: 2097152, length: 524288 },
      ],
      [
        { offset: 3932160, length: 786432 },
        { offset: 3145728, length: 786432 },
      ],
    ]);
    assert.deepEqual(costs, [
      {
        reads: [{ offset: 1572864, length: 524288 }],
        cached: 524288,
      },
      {
        reads: [{ offset: 6291456, length: 2097152 }],
        cached: 2097152,
      },
      {
        reads: [{ offset: 3145728, length: 1048576 }],
        cached: 1048576,
      },
      {
        reads: [{ offset: 4718592, length: 1572864 }],
        cached: 1572864,
      },
    ]);
  } finally {
    await f.dispose();
  }
});

test("达到回填门槛的中小尾窗复用精确读取，并发跟随者不触发整块回填", {
  timeout: 30000,
}, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    for (const [mib, length, count] of [
      [2, 131072, 1],
      [8, 262144, 8],
    ]) {
      const size = mib << 20;
      const offset = size - length;
      const html = `${"A".repeat(offset)}${"B".repeat(length - 2)}YZ`;
      const pub = await seedPublishedWithHtml(f, { slug: `medium-tail-${mib}`, html });
      const reads = [];
      const gate = Promise.withResolvers();
      const started = Promise.withResolvers();
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, count, gate.resolve),
        OBJECTS: {
          async get(key, options) {
            reads.push(options?.range ?? null);
            started.resolve();
            await gate.promise;
            return f.bucket.get(key, options);
          },
        },
      };
      const edge = makeMemoryEdgeCache();
      let matches = 0;
      const cache = {
        ...edge.cache,
        async match(key) {
          matches++;
          return edge.cache.match(key);
        },
      };
      const { ctx, drain } = makeExecCtx();
      const seek = async (len, status) => {
        const res = await worker.fetch(
          new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
            headers: { Range: `bytes=-${len}` },
          }),
          env,
          ctx,
        );
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("X-GameWars-Blob-Cache"), status);
        assert.equal(res.headers.get("Content-Range"), `bytes ${size - len}-${size - 1}/${size}`);
        assert.equal(await res.text(), html.slice(-len));
      };
      await withFixedLengthStreamShim(() =>
        withMockCaches(cache, async () => {
          const leader = seek(length, "MISS");
          await started.promise;
          const followers = Array.from({ length: count - 1 }, () => seek(length, "MISS"));
          await Promise.all([leader, ...followers]);
          assert.equal(await drain(), 0);
          assert.equal(env.DB.checks, count);
          assert.equal(matches, 1);
          await seek(2, "HIT");
          t.diagnostic(
            `medium suffix ${count} x ${length}/${size}: R2 GET=${reads.length}, requested bytes=${reads.reduce((sum, r) => sum + (r?.length ?? size), 0)}`,
          );
          assert.deepEqual(reads, [{ offset, length }]);
          assert.equal(edge.stats().puts, 1);
          assert.equal(edge.entries.values().next().value.bytes.byteLength, length);
        }),
      );
    }
  } finally {
    await f.dispose();
  }
});

test("缓存忽略 Range 时只复用完整且长度匹配的尾段，不将整段误交付给子窗", {
  timeout: 30000,
}, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const size = 2 << 20;
    const length = 128 << 10;
    const offset = size - length;
    const html = `${"A".repeat(offset)}${"B".repeat(length - 2)}YZ`;
    const pub = await seedPublishedWithHtml(f, { slug: "tail-no-range", html });
    const reads = [];
    const env = {
      ...f.env,
      OBJECTS: {
        get(key, options) {
          reads.push(options?.range ?? null);
          return f.bucket.get(key, options);
        },
      },
    };
    const edge = makeMemoryEdgeCache({ supportRange: false });
    const lookups = [];
    const cache = {
      ...edge.cache,
      match(key) {
        lookups.push(key.headers.get("Range"));
        return edge.cache.match(key);
      },
    };
    const { ctx, drain } = makeExecCtx();
    const seek = async (range, len = length) => {
      const res = await worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: range },
        }),
        env,
        ctx,
      );
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("Content-Length"), String(len));
      assert.equal(res.headers.get("Content-Range"), `bytes ${size - len}-${size - 1}/${size}`);
      assert.equal(await res.text(), html.slice(-len));
      assert.equal(await drain(), 0);
      return res.headers.get("X-GameWars-Blob-Cache");
    };
    await withFixedLengthStreamShim(() =>
      withMockCaches(cache, async () => {
        const results = [];
        for (let i = 0; i < 8; i++) {
          results.push(await seek(i % 2 ? `bytes=${offset}-` : `bytes=-${length}`));
        }
        const bytes = reads.reduce((sum, r) => sum + (r?.length ?? size), 0);
        t.diagnostic(
          `exact suffix x8: R2 GET=${reads.length}, requested bytes=${bytes}, match=${lookups.length}, put=${edge.stats().puts}`,
        );
        assert.deepEqual(results, ["MISS", ...Array(7).fill("HIT")]);
        assert.deepEqual(reads, [{ offset, length }]);
        assert.equal(edge.stats().puts, 1);
        assert.deepEqual(lookups, [`bytes=${offset}-${size - 1}`, ...Array(7).fill(null)]);

        // 其他实例可能覆盖同键，错长或伪装成区间的 200 都必须丢弃并精确回源。
        for (const [name, value] of [
          ["Content-Length", String(length - 1)],
          ["Content-Range", `bytes 0-${length - 1}/${length}`],
        ]) {
          const stored = edge.entries.values().next().value;
          stored.headers.set(name, value);
          assert.equal(await seek(`bytes=-${length}`), "MISS");
          assert.equal(await seek(`bytes=-${length}`), "HIT");
        }
        assert.equal(await seek("bytes=-2", 2), "MISS");
        assert.equal(reads.length, 4);
        assert.deepEqual(reads.at(-1), { offset: size - 2, length: 2 });
      }),
    );
  } finally {
    await f.dispose();
  }
});

test("workerd 冷尾窗返回精确的定长 206", async () => {
  const f = await fixture();
  try {
    const html = `${"A".repeat(1 << 20)}${"B".repeat(262144)}Z`;
    const pub = await seedPublishedWithHtml(f, { slug: "suffix-stream", html });
    const res = await f.request("GET", `/v1/games/play/${pub.pubId}/index.html`, undefined, {
      token: null,
      headers: { Range: "bytes=-262145" },
    });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("X-GameWars-Blob-Cache"), "MISS");
    assert.equal(res.headers.get("Content-Length"), "262145");
    assert.equal(res.headers.get("Content-Range"), `bytes 1048576-1310720/${html.length}`);
    assert.equal(res.body, html.slice(-262145));
    const late = await seedPublishedWithHtml(f, { slug: "seek-stream", html: `${html}C` });
    const seek = await f.request("GET", `/v1/games/play/${late.pubId}/index.html`, undefined, {
      token: null,
      headers: { Range: "bytes=1015808-1146879" },
    });
    assert.equal(seek.status, 206);
    assert.equal(seek.headers.get("X-GameWars-Blob-Cache"), "MISS");
    assert.equal(seek.headers.get("Content-Length"), "131072");
    assert.equal(seek.headers.get("Content-Range"), `bytes 1015808-1146879/${html.length + 1}`);
    assert.equal(seek.body, html.slice(1015808, 1146880));
  } finally {
    await f.dispose();
  }
});

test("尾窗元数据错误拒绝交付；缓存失败或客户端取消不占用下一次回填预算", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const html = "A".repeat(2 << 20);
    const pub = await seedPublishedWithHtml(f, { slug: "suffix-retry", html });
    const { ctx, drain } = makeExecCtx();
    const edge = makeMemoryEdgeCache();
    let invalid = true;
    let puts = 0;
    const cache = {
      match: edge.cache.match,
      async put(key, res) {
        if (++puts < 3) throw new Error("CACHE_UNAVAILABLE");
        return edge.cache.put(key, res);
      },
    };
    const env = {
      ...f.env,
      OBJECTS: {
        async get(key, opts) {
          const obj = await f.bucket.get(key, opts);
          if (!invalid) return obj;
          return {
            size: obj.size,
            range: { offset: 0, length: opts.range.length },
            body: obj.body,
          };
        },
      },
    };
    const load = (length = 1 << 20) =>
      worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: `bytes=-${length}` },
        }),
        env,
        ctx,
      );
    await withFixedLengthStreamShim(() =>
      withMockCaches(cache, async () => {
        for (const length of [131072, 1 << 20]) {
          const bad = await load(length);
          assert.equal(bad.status, 503);
          await bad.body.cancel();
        }
        assert.equal(puts, 0);
        invalid = false;
        assert.equal(await (await load(131071)).text(), html.slice(-131071));
        assert.equal(await drain(), 0);
        assert.equal(puts, 0);
        assert.equal(await (await load()).text(), html.slice(-(1 << 20)));
        assert.equal(await drain(), 0);
        await (await load()).body.cancel();
        assert.equal(await drain(), 0);
        assert.equal(await (await load()).text(), html.slice(-(1 << 20)));
        assert.equal(await drain(), 0);
        assert.equal(puts, 3);
        assert.equal(edge.stats().puts, 1);
      }),
    );
  } finally {
    await f.dispose();
  }
});

test("大文件末尾整窗只读一次 R2，尾段缓存不覆盖前部", { timeout: 20000 }, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const html = `${"A".repeat(7 << 20)}${"B".repeat((1 << 20) - 2)}YZ`;
    const pub = await seedPublishedWithHtml(f, { slug: "tail-proof", html });
    const reads = [];
    const env = {
      ...f.env,
      OBJECTS: {
        get(key, options) {
          reads.push(options?.range ?? null);
          return f.bucket.get(key, options);
        },
      },
    };
    const { ctx, drain } = makeExecCtx();
    const edge = makeMemoryEdgeCache();
    const seek = async (range, start, length) => {
      const res = await worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: range },
        }),
        env,
        ctx,
      );
      assert.equal(res.status, 206);
      assert.equal(
        res.headers.get("Content-Range"),
        `bytes ${start}-${start + length - 1}/${html.length}`,
      );
      assert.equal(await res.text(), html.slice(start, start + length));
      assert.equal(await drain(), 0);
      return res.headers.get("X-GameWars-Blob-Cache");
    };
    await withFixedLengthStreamShim(() =>
      withMockCaches(edge.cache, async () => {
        assert.equal(await seek("bytes=-1048576", 7 << 20, 1 << 20), "MISS");
        t.diagnostic(
          `cold suffix R2 GET=${reads.length}, requested bytes=${reads.reduce((n, r) => n + (r?.length ?? html.length), 0)}`,
        );
        assert.equal(await seek("bytes=-2", html.length - 2, 2), "HIT");
        assert.equal(await seek("bytes=7340032-", 7 << 20, 1 << 20), "HIT");
        assert.deepEqual(reads, [{ offset: 7 << 20, length: 1 << 20 }]);
        assert.equal(await seek("bytes=7340031-7340032", (7 << 20) - 1, 2), "MISS");
        assert.equal(await seek("bytes=0-1", 0, 2), "MISS");
        assert.equal(edge.stats().puts, 1);
      }),
    );
  } finally {
    await f.dispose();
  }
});
