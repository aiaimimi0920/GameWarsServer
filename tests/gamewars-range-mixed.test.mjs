import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import {
  makeExecCtx,
  makeMemoryEdgeCache,
  seedPublishedWithHtml,
  withFixedLengthStreamShim,
  withMockCaches,
} from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("短探测可以复用在途首窗或续窗，但不等待超过两倍的流", { timeout: 30000 }, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const html = Array.from({ length: 2048 }, (_, i) =>
      i.toString(16).padStart(4, "0").repeat(256),
    ).join("");
    const pub = await seedPublishedWithHtml(f, { slug: "mixed-range", html });
    const medium = await seedPublishedWithHtml(f, {
      slug: "medium-mixed",
      html: html.slice(0, 131072),
    });
    const results = [];
    for (const [offset, asset] of [
      [0, pub],
      [131072, pub],
      [0, medium],
    ]) {
      const url = `https://gamewars.test/v1/games/play/${asset.pubId}/index.html`;
      const size = asset.bytes.byteLength;
      const gate = Promise.withResolvers();
      const started = Promise.withResolvers();
      const { ctx, drain } = makeExecCtx();
      const reads = [];
      const edge = makeMemoryEdgeCache();
      let misses = 0;
      const cache = {
        ...edge.cache,
        async match() {
          if (++misses === 9) setImmediate(gate.resolve);
        },
      };
      const env = {
        ...f.env,
        OBJECTS: {
          async get(key, opts) {
            reads.push(opts?.range ?? null);
            started.resolve();
            await gate.promise;
            return f.bucket.get(key, opts);
          },
        },
      };
      const read = async (delta, length) => {
        const start = offset + delta;
        const end = start + length - 1;
        const res = await worker.fetch(
          new Request(url, {
            headers: { Range: `bytes=${start}-${end}` },
          }),
          env,
          ctx,
        );
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Length"), String(length));
        assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${size}`);
        assert.equal(await res.text(), html.slice(start, end + 1));
      };
      try {
        await withFixedLengthStreamShim(() =>
          withMockCaches(cache, async () => {
            const leader = read(0, 16384);
            await started.promise;
            const probes = [0, 1, 257, 1025, 3001, 4097, 8192].map((delta) => read(delta, 8192));
            await Promise.all([leader, ...probes, read(3, 8191)]);
            assert.equal(await drain(), 0);
            assert.equal(edge.stats().puts, offset === 0 ? 1 : 0);
          }),
        );
      } finally {
        gate.resolve();
      }
      t.diagnostic(
        `9 mixed size=${size} offset=${offset}: R2 GET=${reads.length}, requested bytes=${reads.reduce((sum, r) => sum + (r?.length ?? size), 0)}`,
      );
      results.push(reads);
    }
    assert.deepEqual(results, [
      [null, { offset: 3, length: 8191 }],
      [
        { offset: 131072, length: 16384 },
        { offset: 131075, length: 8191 },
      ],
      [null, { offset: 3, length: 8191 }],
    ]);
  } finally {
    await f.dispose();
  }
});

test("大首窗回填期间，相同短首窗合并且不等整块", { timeout: 20000 }, async (t) => {
  const f = await fixture();
  const whole = Promise.withResolvers();
  const exact = Promise.withResolvers();
  const { ctx, drain } = makeExecCtx();
  try {
    const worker = await hostWorker();
    const html = Array.from({ length: 512 }, (_, i) =>
      i.toString(16).padStart(4, "0").repeat(256),
    ).join("");
    const pub = await seedPublishedWithHtml(f, { slug: "busy-prefix", html });
    const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
    const edge = makeMemoryEdgeCache();
    const started = Promise.withResolvers();
    const reads = [];
    // 错误地等待大首窗时也能释放两个闸门，不让未完成的请求拖住夹具。
    t.signal.addEventListener("abort", () => {
      started.resolve();
      exact.resolve();
      whole.resolve();
    });
    let misses = 0;
    const cache = {
      ...edge.cache,
      async match() {
        if (++misses === 8) setImmediate(exact.resolve);
      },
    };
    const env = {
      ...f.env,
      OBJECTS: {
        async get(key, opts) {
          reads.push(opts?.range ?? null);
          started.resolve();
          await (opts?.range ? exact : whole).promise;
          return f.bucket.get(key, opts);
        },
      },
    };
    const read = async (length) => {
      const req = new Request(url, { headers: { Range: `bytes=0-${length - 1}` } });
      const res = await worker.fetch(req, env, ctx);
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("Content-Length"), String(length));
      assert.equal(res.headers.get("Content-Range"), `bytes 0-${length - 1}/${html.length}`);
      assert.equal(await res.text(), html.slice(0, length));
    };
    await withFixedLengthStreamShim(() =>
      withMockCaches(cache, async () => {
        const leader = read(262144);
        try {
          await started.promise;
          await Promise.all(Array.from({ length: 7 }, () => read(65536)));
          assert.equal(misses, 8);
          assert.equal(edge.stats().puts, 0);
        } finally {
          whole.resolve();
          exact.resolve();
          await leader;
        }
        assert.equal(await drain(), 0);
        assert.equal(edge.stats().puts, 1);
      }),
    );
    const bytes = reads.reduce((n, range) => n + (range?.length ?? html.length), 0);
    t.diagnostic(`8 busy prefix: R2 GET=${reads.length}, requested bytes=${bytes}`);
    assert.deepEqual(reads, [null, { offset: 0, length: 65536 }]);
  } finally {
    whole.resolve();
    exact.resolve();
    await f.dispose();
  }
});
