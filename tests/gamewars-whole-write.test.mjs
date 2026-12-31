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

function load(worker, pub, env, ctx, range) {
  const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
  return worker.fetch(new Request(url, { headers: range ? { Range: range } : {} }), env, ctx);
}

test("流式整读先写完时慢探测不再回填，写失败仍可接手", { timeout: 30000 }, async (t) => {
  const f = await fixture({ identity: false });
  try {
    const worker = await hostWorker();
    for (const [size, length] of [
      [131072, 2],
      [524288, 16384],
      [2097152, 65536],
    ]) {
      const html = `AB${"x".repeat(size - 4)}YZ`;
      const pub = await seedPublishedWithHtml(f, { slug: `late-probe-${size}`, html });
      for (const fail of [false, true]) {
        const owner = makeExecCtx();
        const probe = makeExecCtx();
        const putting = Promise.withResolvers();
        const release = Promise.withResolvers();
        const edge = makeMemoryEdgeCache();
        const reads = [];
        let puts = 0;
        const cache = {
          ...edge.cache,
          async put(key, res) {
            if (++puts === 1) {
              putting.resolve();
              await release.promise;
              if (fail) {
                await res.body.cancel();
                throw new Error("PUT_FAILED");
              }
            }
            return edge.cache.put(key, res);
          },
        };
        const env = {
          ...f.env,
          OBJECTS: {
            async get(key, opts) {
              reads.push(opts?.range ?? null);
              if (opts?.range) {
                release.resolve();
                assert.equal(await owner.drain(), 0);
              }
              return f.bucket.get(key, opts);
            },
          },
        };
        await withMockCaches(cache, async () => {
          try {
            const first = await load(worker, pub, env, owner.ctx);
            assert.equal(first.status, 200);
            assert.ok((await first.text()) === html);
            await putting.promise;
            const res = await load(worker, pub, env, probe.ctx, `bytes=0-${length - 1}`);
            assert.equal(res.status, 206);
            assert.equal(res.headers.get("Content-Range"), `bytes 0-${length - 1}/${size}`);
            assert.equal(await res.text(), html.slice(0, length));
          } finally {
            release.resolve();
            await owner.drain();
          }
          assert.equal(await probe.drain(), 0);
          const replay = await load(worker, pub, env, probe.ctx);
          assert.equal(replay.headers.get("X-GameWars-Blob-Cache"), "HIT");
          assert.ok((await replay.text()) === html);
        });
        t.diagnostic(`streaming size=${size} fail=${fail}: GET=${reads.length} put=${puts}`);
        const exact = { offset: 0, length };
        assert.deepEqual(reads, fail ? [null, exact, null] : [null, exact]);
        assert.equal(puts, fail ? 2 : 1);
      }
    }
  } finally {
    await f.dispose();
  }
});

test("查边缘期间只认可同桶的新写入；丢失缓存后仍会回填", { timeout: 30000 }, async () => {
  const f = await fixture({ identity: false });
  try {
    const worker = await hostWorker();
    const html = `AB${"z".repeat(131070)}`;
    const pub = await seedPublishedWithHtml(f, { slug: "slow-edge-match", html });
    const env = { ...f.env, OBJECTS: { get: (...args) => f.bucket.get(...args) } };
    for (const sameBucket of [true, false]) {
      const owner = makeExecCtx();
      const probe = makeExecCtx();
      const edge = makeMemoryEdgeCache();
      const cache = {
        ...edge.cache,
        async match(req) {
          const result = await edge.cache.match(req);
          if (req.headers.has("Range")) {
            const source = sameBucket ? env : { ...env, OBJECTS: { ...env.OBJECTS } };
            const whole = await load(worker, pub, source, owner.ctx);
            assert.ok((await whole.text()) === html);
            assert.equal(await owner.drain(), 0);
          }
          return result;
        },
      };
      const run = () =>
        withFixedLengthStreamShim(async () => {
          const res = await load(worker, pub, env, probe.ctx, "bytes=0-1");
          assert.equal(res.status, 206);
          assert.equal(await res.text(), "AB");
          assert.equal(await probe.drain(), 0);
        });
      await withMockCaches(cache, run);
      assert.equal(edge.stats().puts, sameBucket ? 1 : 2);
      const cold = makeMemoryEdgeCache();
      await withMockCaches(cold.cache, run);
      assert.equal(cold.stats().puts, 1);
    }
  } finally {
    await f.dispose();
  }
});

test("整块首写失败时两个慢探测只接手一次", { timeout: 30000 }, async (t) => {
  const f = await fixture({ identity: false });
  try {
    const worker = await hostWorker();
    const html = `AB${"x".repeat(131068)}YZ`;
    const pub = await seedPublishedWithHtml(f, { slug: "two-late-probes", html });
    for (const block of ["get", "put"]) {
      const gates = [0, 1, 2].map(() => ({
        started: Promise.withResolvers(),
        go: Promise.withResolvers(),
        ...makeExecCtx(),
      }));
      const wait = async (i) => {
        gates[i].started.resolve();
        await gates[i].go.promise;
      };
      const edge = makeMemoryEdgeCache();
      const reads = [];
      let puts = 0;
      const cache = {
        ...edge.cache,
        async put(key, res) {
          if (++puts !== 1) return edge.cache.put(key, res);
          if (block === "put") await wait(0);
          await res.body.cancel();
          throw new Error("PUT_FAILED");
        },
      };
      const OBJECTS = {
        async get(key, opts) {
          reads.push(opts?.range ?? null);
          if (opts?.range) await wait(opts.range.offset ? 2 : 1);
          else if (reads.length === 1 && block === "get") await wait(0);
          return f.bucket.get(key, opts);
        },
      };
      await withMockCaches(cache, async () => {
        const tasks = [];
        try {
          for (const [i, range] of [undefined, "bytes=0-1", "bytes=-2"].entries()) {
            tasks.push(load(worker, pub, { ...f.env, OBJECTS }, gates[i].ctx, range));
            await gates[i].started.promise;
          }
          for (const [i, expected] of [html, "AB", "YZ"].entries()) {
            gates[i].go.resolve();
            const res = await tasks[i];
            assert.equal(res.status, i ? 206 : 200);
            assert.ok((await res.text()) === expected);
            assert.equal(await gates[i].drain(), 0);
          }
        } finally {
          for (const gate of gates) gate.go.resolve();
        }
      });
      t.diagnostic(`two probes at ${block}: GET=${reads.length} put=${puts}`);
      assert.deepEqual(reads, [
        null,
        { offset: 0, length: 2 },
        { offset: html.length - 2, length: 2 },
        null,
      ]);
      assert.equal(puts, 2);
      assert.equal(edge.stats().puts, 1);
    }
  } finally {
    await f.dispose();
  }
});
