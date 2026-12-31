import assert from "node:assert/strict";
import test from "node:test";
import { id, seed, seedLarge } from "./feed-cost-fixture.mjs";
import { fixture } from "./fixture.mjs";
import { wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("大清单只因文件快照变化重新编码，连续更新卡片文字不重写文件表", async (t) => {
  const f = await fixture({ identity: false });
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  try {
    await seedLarge(f.db);
    const worker = await hostWorker();
    const url = "https://gamewars.test/v1/games/feed?limit=20";
    let rows = 0;
    let parsed = 0;
    JSON.parse = (value, ...rest) => {
      const result = parse(value, ...rest);
      if (Array.isArray(result) && result.length === 512 && result[0]?.[0] === "0.bin") {
        parsed += result.length;
      }
      return result;
    };
    JSON.stringify = (value, ...rest) => {
      if (Array.isArray(value) && value.length === 512) rows += value.length;
      for (const item of Array.isArray(value?.items) ? value.items : [value]) {
        rows += item?.files?.length ?? 0;
      }
      return stringify(value, ...rest);
    };
    const costs = [];
    for (const format of ["objects", "tuples-v1"]) {
      // 独立绑定保证两种格式都从 D1 冷查，而不是第二轮复用第一轮的文件快照。
      const { db } = wrapDb(f.db);
      const headers = format === "objects" ? {} : { "X-GameWars-Manifest-Format": format };
      const get = async (target = url) => {
        rows = 0;
        parsed = 0;
        const res = await worker.fetch(new Request(target, { headers }), {
          ...f.env,
          DB: db,
          PUBLIC_EDGE_CACHE_SECONDS: "0",
        });
        assert.equal(res.status, 200);
        return { body: await res.text(), etag: res.headers.get("ETag"), rows, parsed };
      };
      const cold = await get();
      t.diagnostic(
        `${format} 20 x 512 cold: ${cold.parsed} manifest rows parsed, ${cold.rows} re-serialized`,
      );
      assert.equal(cold.rows, 0);
      assert.equal(cold.parsed, cold.rows);
      const page = JSON.parse(cold.body);
      assert.equal(page.items.length, 20);
      assert.equal(cold.body, stringify(page));
      // 交替读取时仍按对象协议输出，不能把共享的紧凑清单展开或将元组直接发给旧端。
      const root = url.split("?")[0];
      const legacy = await get(root);
      const detail = await get(`${root}/${id(1)}`);
      assert.deepEqual([legacy.parsed, legacy.rows, detail.parsed, detail.rows], [0, 0, 0, 0]);
      const objects = parse(legacy.body);
      assert.equal(objects.items.length, 10);
      assert.equal(objects.items[0].files.length, 512);
      assert.equal(objects.items[0].files[0].path, "0.bin");
      assert.equal(detail.body, stringify(objects.items[0]));
      assert.equal(legacy.body, stringify(objects));
      const title = `${format} 🏆"}],"files":[\\`;
      await f.db.prepare("UPDATE game_versions SET title=?").bind(title).run();
      for (const item of page.items) item.title = title;
      const renamed = await get();
      assert.equal(renamed.parsed, 0);
      assert.notEqual(renamed.etag, cold.etag);
      assert.equal(renamed.body, stringify(page));
      t.diagnostic(`${format} 20 x 512 renamed: ${renamed.rows} manifest rows encoded`);
      costs.push(renamed.rows);
      await f.db.batch([
        f.db.prepare("UPDATE game_versions SET total_bytes=total_bytes+1 WHERE id=?").bind(id(1)),
        f.db
          .prepare("UPDATE game_version_files SET size=size+1 WHERE version_id=? AND path='0.bin'")
          .bind(id(1)),
      ]);
      const changed = await get();
      assert.equal(changed.rows, 0);
      assert.equal(changed.parsed, changed.rows);
      const first = page.items[0];
      first.totalBytes++;
      if (format === "objects") first.files[0].size++;
      else first.files[0][2]++;
      assert.equal(changed.body, stringify(page));
      await f.db.prepare("UPDATE game_versions SET summary=? WHERE id=?").bind(format, id(2)).run();
      page.items[1].summary = format;
      const next = await get();
      assert.equal(next.parsed, 0);
      assert.equal(next.body, stringify(page));
      costs.push(next.rows);
    }
    assert.deepEqual(costs, [0, 0, 0, 0]);
  } finally {
    JSON.stringify = stringify;
    JSON.parse = parse;
    await f.dispose();
  }
});

test("默认页、搜索和翻页只读复用原生首屏的大清单，不替换快照或复用可见性", async (t) => {
  const f = await fixture({ identity: false });
  try {
    await seedLarge(f.db);
    const worker = await hostWorker();
    const query = async (binding, suffix, headers = {}) => {
      const url = `https://gamewars.test/v1/games/feed${suffix}`;
      const res = await worker.fetch(new Request(url, { headers }), {
        ...f.env,
        DB: binding,
        PUBLIC_EDGE_CACHE_SECONDS: "0",
      });
      return { status: res.status, etag: res.headers.get("ETag"), body: await res.text() };
    };
    const reads = [];
    const { db } = wrapDb(f.db, (sql, run) => {
      if (!run) return sql.includes(" AS files_json");
      return run().then((page) => {
        reads.push({
          rows: page.meta.rows_read,
          reused: page.results.filter((r) => r.files_json === null).length,
          binds: sql.split("?").length - 1,
        });
        return page;
      });
    });
    const get = async (suffix, headers) => {
      const response = await query(db, suffix, headers);
      assert.equal(reads.length, 1);
      return { response, ...reads.pop() };
    };
    const cold = await get("");
    assert.equal(cold.response.status, 200);
    assert.equal(cold.reused, 0);
    const native = await get("?limit=20");
    assert.equal(native.reused, 0);
    const hot = await get("");
    assert.deepEqual(hot.response, cold.response);
    t.diagnostic(`10 x 512 files: default D1 rows_read=${cold.rows} -> ${hot.rows}`);
    assert.equal(hot.reused, 10);
    assert.ok(hot.rows < 100 && cold.rows - hot.rows >= 5120);
    assert.equal(hot.binds, 10 + 2, "每款清单只占一个绑定，另有两个分页参数");
    const tag = { "If-None-Match": hot.response.etag };
    assert.equal((await get("?limit=10", tag)).response.status, 304);
    const partial = `?limit=6&after=${id(17)}&q=作品&orientation=landscape`;
    const mixed = await get(partial);
    assert.equal(mixed.reused, 3);
    assert.deepEqual(mixed.response, await query(wrapDb(f.db).db, partial));
    assert.equal((await get(`?after=${id(20)}`)).binds, 3);
    const original = await get("?limit=20");
    assert.equal(original.reused, 20, "非原生页不能挤掉首屏快照");
    assert.equal(original.binds, 20 + 2 + 1, "20 份清单、两个分页参数和一份重复切片");
    assert.deepEqual(original.response, native.response);
    await f.db.batch([
      f.db.prepare("UPDATE game_publications SET state='unlisted' WHERE id=?").bind(id(1)),
      f.db.prepare("UPDATE game_versions SET total_bytes=513 WHERE id=?").bind(id(2)),
      f.db.prepare("UPDATE game_versions SET title='新标题' WHERE id=?").bind(id(3)),
      f.db.prepare("UPDATE game_versions SET file_count=511 WHERE id=?").bind(id(4)),
    ]);
    const changed = await get("", tag);
    assert.equal(changed.response.status, 200);
    assert.notEqual(changed.response.etag, hot.response.etag);
    assert.equal(changed.reused, 7, "下架补位、总字节改变和仅文件数改变都不能复用");
    assert.deepEqual(changed.response, await query(wrapDb(f.db).db, ""));
    await f.db
      .prepare(
        "UPDATE game_versions SET summary='稀有',orientation='portrait' WHERE id BETWEEN ? AND ?",
      )
      .bind(id(15), id(20))
      .run();
    for (const suffix of ["?limit=5&q=稀有", `?after=${id(3)}&limit=5&orientation=portrait`]) {
      const tail = await get(suffix);
      t.diagnostic(`filtered ${suffix}: rows_read=${tail.rows}, reused=${tail.reused}`);
      assert.deepEqual(tail.response, await query(wrapDb(f.db).db, suffix));
      const page = JSON.parse(tail.response.body);
      assert.equal(page.items[0].publicationId, id(15));
      assert.equal(page.nextAfter, id(19));
      assert.equal(tail.reused, 5);
      assert.ok(tail.rows < 150 && tail.binds <= 24);
      assert.equal(
        (await get(suffix, { "If-None-Match": tail.response.etag })).response.status,
        304,
      );
    }
    await f.db.prepare("UPDATE game_versions SET total_bytes=513 WHERE id=?").bind(id(18)).run();
    const refreshed = await get("?limit=5&q=稀有");
    assert.equal(refreshed.reused, 4);
    assert.deepEqual(refreshed.response, await query(wrapDb(f.db).db, "?limit=5&q=稀有"));
  } finally {
    await f.dispose();
  }
});

test("原生首屏只折叠重复长字段，仍能识别同版本等长变更和分页换位", (t) => checkTemplates(t, false));
test("Web 首屏复核后复用正文，不影响筛选、分页和同版本等长变更", (t) => checkTemplates(t, true));

async function checkTemplates(t, web) {
  const count = web ? 10 : 20;
  const f = await fixture({ identity: false });
  try {
    await seed(f.db);
    const paths = Array.from({ length: 64 }, (_, i) => `assets/level-${i}.bin`);
    const reversed = paths.toReversed();
    const template = JSON.stringify(paths);
    await f.db.batch([
      f.db.prepare("UPDATE game_versions SET boot_files_json=?").bind(template),
      f.db.prepare("UPDATE game_version_slices SET preload_files_json=?").bind(template),
    ]);
    const worker = await hostWorker();
    const reads = [];
    let beforeReturn;
    const db = {
      prepare(sql) {
        if (web) assert.doesNotMatch(sql, /game_version_files|MATERIALIZED/i);
        const statement = f.db.prepare(sql);
        return {
          bind(...args) {
            const bound = statement.bind(...args);
            return {
              async all() {
                const page = await bound.all();
                const interleave = beforeReturn;
                beforeReturn = undefined;
                if (interleave) await interleave();
                reads.push({
                  rows: page.meta.rows_read,
                  binds: args.length,
                  bound: Buffer.byteLength(JSON.stringify(args)),
                  bytes: Buffer.byteLength(JSON.stringify(page.results)),
                });
                return page;
              },
            };
          },
        };
      },
    };
    const get = async (tag, extra = "") => {
      const query = web ? "limit=10&view=cards" : "limit=20&orientation=landscape";
      const url = `https://gamewars.test/v1/games/feed?${query}${extra}`;
      const headers = tag ? { "If-None-Match": tag } : {};
      const res = await worker.fetch(new Request(url, { headers }), {
        ...f.env,
        DB: db,
        PUBLIC_EDGE_CACHE_SECONDS: "0",
      });
      assert.equal(reads.length, 1);
      return { res, tag: res.headers.get("ETag"), ...reads.pop() };
    };
    let encodes = 0;
    const measured = async (tag) => {
      if (!web) return get(tag);
      const stringify = JSON.stringify;
      JSON.stringify = (value, ...args) => {
        if (value?.climaxSlices) encodes++;
        if (value?.items?.[0]?.climaxSlices) encodes += value.items.length;
        return stringify(value, ...args);
      };
      try {
        return await get(tag);
      } finally {
        JSON.stringify = stringify;
      }
    };
    const cold = await measured();
    const original = await cold.res.text();
    assert.equal(cold.res.status, 200);
    if (web) assert.equal(encodes, count);
    const hot = await measured(cold.tag);
    assert.equal(hot.res.status, 304);
    assert.equal(hot.tag, cold.tag);
    assert.equal(await (await measured()).res.text(), original);
    if (web) assert.equal(encodes, count, "重新查询的 304 和 200 均不重新编码");
    t.diagnostic(
      `D1 cold=${cold.bytes + cold.bound} B, hot=${hot.bytes} B, bindings=${hot.bound} B, rows=${hot.rows}`,
    );
    if (web) {
      t.diagnostic(`cards=${Buffer.byteLength(original)} B, ETag=${hot.tag}`);
      assert.equal(hot.rows, cold.rows);
      assert.equal(cold.binds, 1);
      assert.ok(hot.rows <= 68);
      for (const extra of ["&orientation=landscape", "&q=作品", `&after=${id(10)}`]) {
        const other = await get(undefined, extra);
        assert.equal(other.binds, extra.startsWith("&q=") ? 3 : 2, "筛选和后续页不绑定首屏模板");
        const { items } = await other.res.json();
        assert.equal(items[0].publicationId, id(extra.startsWith("&after") ? 11 : 1));
      }
    } else {
      assert.ok(hot.rows <= 168);
    }
    assert.equal(hot.binds, web ? 3 : 20 + 2 + 2 + 1, "只增加两个重复长列的绑定");
    assert.ok(hot.bytes + hot.bound < (web ? 15000 : 30000), "包含绑定的长路径数组往返预算");

    if (web) {
      // 第一条查询已执行，暂扣其结果，先完成模板换代。两条查询须各自使用自己的绑定值。
      const replaceBoot = (value) =>
        f.db.prepare("UPDATE game_versions SET boot_files_json=?").bind(value).run();
      let newer;
      beforeReturn = async () => {
        await replaceBoot(JSON.stringify(reversed));
        newer = await get(cold.tag);
      };
      const older = await get();
      assert.equal(await older.res.text(), original);
      assert.equal(newer.res.status, 200);
      const expected = JSON.parse(original);
      for (const item of expected.items) item.bootFiles = reversed;
      assert.equal(await newer.res.text(), JSON.stringify(expected));
      const stable = await get(newer.tag);
      assert.equal(stable.res.status, 304);
      assert.equal(stable.bytes, hot.bytes, "迟到的旧页不能驱逐新模板");
      await replaceBoot(template);
      assert.equal(await (await get()).res.text(), original);
    }

    let tag = cold.tag;
    const expected = JSON.parse(original);
    for (const [index, statement] of [
      f.db
        .prepare("UPDATE game_versions SET boot_files_json=? WHERE id=?")
        .bind(JSON.stringify(reversed), id(1)),
      f.db
        .prepare(
          "UPDATE game_version_slices SET preload_files_json=? WHERE version_id=? AND ordinal=1",
        )
        .bind(JSON.stringify(reversed), id(2)),
      f.db
        .prepare("UPDATE game_version_slices SET title='对战' WHERE version_id=? AND ordinal=2")
        .bind(id(3)),
    ].entries()) {
      await statement.run();
      if (index === 0) expected.items[0].bootFiles = reversed;
      if (index === 1) expected.items[1].climaxSlices[1].preloadFiles = reversed;
      if (index === 2) expected.items[2].climaxSlices[2].title = "对战";
      const current = await measured(tag);
      if (web) assert.equal(encodes, count + index + 1, "每次只编码一张变更卡片");
      assert.equal(current.res.status, 200);
      assert.notEqual(current.tag, tag);
      assert.equal(await current.res.text(), JSON.stringify(expected));
      tag = current.tag;
    }
    await f.db
      .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
      .bind(id(1))
      .run();
    const next = await (await measured(tag)).res.json();
    if (web) assert.equal(encodes, count + 4, "下架移位后只编码补位卡片");
    assert.deepEqual(next.items.slice(0, count - 1), expected.items.slice(1));
    assert.deepEqual(next.items[count - 1].bootFiles, paths);
    assert.equal(next.nextAfter, id(count + 1));

    // 跨页改变重复分布，分别验证只有 boot、只有切片及完全不重复时的绑定和返回。
    const uniqueBoot = Array.from({ length: 20 }, (_, i) =>
      f.db
        .prepare("UPDATE game_versions SET boot_files_json=? WHERE id=?")
        .bind(JSON.stringify([...paths.slice(i), ...paths.slice(0, i)]), id(i + 2)),
    );
    const uniqueSlices = f.db.prepare("UPDATE game_version_slices SET title=version_id");
    const resetSlices = f.db
      .prepare("UPDATE game_version_slices SET title='挑战', preload_files_json=?")
      .bind(template);
    const single = async (statements) => {
      await f.db.batch(statements);
      const changed = await get();
      const body = await changed.res.text();
      assert.equal(changed.res.status, 200);
      const stable = await get(changed.tag);
      assert.equal(stable.res.status, 304);
      assert.equal(await (await get()).res.text(), body);
      return stable;
    };
    const bootOnly = await single([uniqueSlices]);
    const slicesOnly = await single([...uniqueBoot, resetSlices]);
    const neither = await single([uniqueSlices]);
    if (web) assert.equal(neither.binds, 1);
    assert.ok(neither.bound < bootOnly.bound && bootOnly.bound < slicesOnly.bound);
    assert.ok(slicesOnly.bound < hot.bound);
    assert.ok(neither.bytes > bootOnly.bytes && bootOnly.bytes > slicesOnly.bytes);
    if (web) {
      const unchanged = await (await get()).res.json();
      await f.db
        .prepare("UPDATE game_publications SET state='unlisted' WHERE id>?")
        .bind(id(11))
        .run();
      const last = await measured(neither.tag);
      assert.equal(encodes, count + 4, "只变游标不重新编码卡片");
      assert.equal(last.res.status, 200);
      assert.notEqual(last.tag, neither.tag);
      assert.deepEqual(await last.res.json(), { ...unchanged, nextAfter: null });
      // 仅增大输入原文，公开 JSON 与标签不变；超预算只保留模板。
      await f.db
        .prepare("UPDATE game_versions SET controls_json=? || controls_json")
        .bind(" ".repeat(14000))
        .run();
      const before = encodes;
      assert.equal((await measured(last.tag)).res.status, 304);
      assert.equal((await measured(last.tag)).res.status, 304);
      assert.equal(encodes, before + 2 * count);
    }
  } finally {
    await f.dispose();
  }
}

test("公开页按版本主键读单行，三切片不扫下个版本，探针和筛选仍生效", async (t) => {
  const f = await fixture({ identity: false });
  try {
    await seed(f.db);
    const worker = await hostWorker();
    const reads = [];
    const { db } = wrapDb(f.db, (sql, run) => {
      if (!run) return sql.includes("FROM game_publications p");
      return run().then((page) => {
        const sliceBytes = page.results.reduce(
          (n, row) => n + Buffer.byteLength(row.slices_json ?? ""),
          0,
        );
        reads.push({ rows: page.meta.rows_read, sliceBytes });
        return page;
      });
    });
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const get = async (query, etag) => {
      const url = `https://gamewars.test/v1/games/feed?limit=20${query}`;
      const headers = etag ? { "If-None-Match": etag } : {};
      const res = await worker.fetch(new Request(url, { headers }), env);
      assert.equal(reads.length, 1);
      return { res, ...reads.pop() };
    };
    const expected = [0, 1, 2].map((n) => ({
      id: `slice-${n}`,
      title: "挑战",
      loadoutTags: [],
      clipPath: "clip.mp4",
      durationMs: 12000,
      preloadFiles: ["1.bin"],
      preloadBytes: 1,
      presetPath: "preset.json",
    }));
    const check = async (res, first, count, more) => {
      assert.equal(res.status, 200);
      const page = await res.json();
      assert.deepEqual(
        page.items.map((item) => item.publicationId),
        Array.from({ length: count }, (_, i) => id(i + first)),
      );
      for (const item of page.items) {
        const base = `/v1/games/play/${item.publicationId}`;
        assert.equal(
          JSON.stringify(item.climaxSlices),
          JSON.stringify(
            expected.map((slice) => ({
              ...slice,
              clipUrl: `${base}/${slice.clipPath}`,
              presetUrl: `${base}/${slice.presetPath}`,
            })),
          ),
        );
        assert.equal(item.defaultSliceId, "slice-0");
      }
      assert.equal(page.nextAfter, more ? id(first + count - 1) : null);
    };
    const cold = await get("");
    const tag = cold.res.headers.get("etag");
    await check(cold.res, 1, 20, true);
    const hot = await get("", tag);
    assert.equal(hot.res.status, 304);
    assert.equal(await hot.res.text(), "");
    const cards = await get("&view=cards&orientation=landscape");
    await check(cards.res, 1, 20, true);
    t.diagnostic(`250 games, 3 slices: cold=${cold.rows}, hot=${hot.rows}, cards=${cards.rows}`);
    const objectBytes = 20 * Buffer.byteLength(JSON.stringify(expected));
    t.diagnostic(
      `20 games: D1 slices=${cold.sliceBytes} -> ${hot.sliceBytes} B + ${cold.sliceBytes / 20} B bind, object form=${objectBytes} B`,
    );
    assert.ok(cold.sliceBytes > 0 && cold.sliceBytes < objectBytes * 0.6);
    assert.equal(hot.sliceBytes, 0, "完整页中重复的短切片只需绑定一次");
    assert.equal(
      cards.sliceBytes,
      cold.sliceBytes + cold.sliceBytes / 20,
      "筛选卡片页保留探针，不套用模板",
    );

    // 让前四个版本分别因审批、游戏修订、发布状态和版本修订而不可见。
    await f.db.batch([
      f.db.prepare("UPDATE game_versions SET state='withdrawn' WHERE id=?").bind(id(1)),
      f.db.prepare("UPDATE games SET revision=2 WHERE id=?").bind(id(2)),
      f.db.prepare("UPDATE game_publications SET state='unlisted' WHERE id=?").bind(id(3)),
      f.db.prepare("UPDATE game_versions SET revision=2 WHERE id=?").bind(id(4)),
    ]);
    await check((await get("", tag)).res, 5, 20, true);
    await check((await get(`&after=${id(230)}`)).res, 231, 20, false);
    await check((await get(`&after=${id(231)}&q=作品`)).res, 232, 19, false);
    await check((await get("&orientation=portrait")).res, 1, 0, false);
    // 每个候选读发布、游戏、版本各一行；原生另读有界临时页，Web 最多展开一条探针。
    assert.ok(cold.rows <= 348, `cold=${cold.rows}`);
    assert.ok(hot.rows <= 168, `hot=${hot.rows}`);
    assert.ok(cards.rows <= 130, `cards=${cards.rows}`);
  } finally {
    await f.dispose();
  }
});
