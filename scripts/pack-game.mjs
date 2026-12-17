import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_TOTAL_BYTES = 1_073_741_824; // 1 GiB
const MAX_BLOB_BYTES = 33_554_432; // 32 MiB
const MAX_PRELOAD_BYTES = 26_214_400; // 25 MiB
const MAX_FILE_COUNT = 512;
const MIN_DURATION_MS = 10_000;
const MAX_DURATION_MS = 15_000;

export function inspectMp4BufferDurationMs(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) {
    throw new Error("INVALID_MP4_BUFFER");
  }
  const bytes = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (bytes.length < 32) throw new Error("INVALID_CLIP_MP4: too small");

  function readBox(offset, end) {
    if (offset + 8 > end) throw new Error("INVALID_CLIP_MP4: truncated header");
    const size32 = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    let headerLen = 8;
    let boxSize = size32;
    if (size32 === 1) {
      if (offset + 16 > end) throw new Error("INVALID_CLIP_MP4: truncated largesize");
      boxSize = Number(bytes.readBigUInt64BE(offset + 8));
      headerLen = 16;
    } else if (size32 === 0) {
      boxSize = end - offset;
    }
    if (boxSize < headerLen || offset + boxSize > end) {
      throw new Error("INVALID_CLIP_MP4: invalid box bounds");
    }
    return { headerLen, type, boxSize };
  }

  let offset = 0;
  let seenFtyp = false;
  let topCount = 0;
  while (offset < bytes.length) {
    if (++topCount > 64) throw new Error("INVALID_CLIP_MP4: too many boxes");
    const box = readBox(offset, bytes.length);
    if (offset === 0) {
      if (box.type !== "ftyp" || box.boxSize < 16) {
        throw new Error("INVALID_CLIP_MP4: missing leading ftyp");
      }
      seenFtyp = true;
    }
    if (box.type === "moov") {
      if (!seenFtyp) throw new Error("INVALID_CLIP_MP4: moov before ftyp");
      let childOff = offset + box.headerLen;
      const moovEnd = offset + box.boxSize;
      let children = 0;
      while (childOff < moovEnd) {
        if (++children > 64) throw new Error("INVALID_CLIP_MP4: too many moov children");
        const child = readBox(childOff, moovEnd);
        if (child.type === "mvhd") {
          const payloadOff = childOff + child.headerLen;
          const payloadLen = child.boxSize - child.headerLen;
          if (payloadLen < 20) throw new Error("INVALID_CLIP_MP4: truncated mvhd");
          const ver = bytes[payloadOff];
          let timescale = 0;
          let duration = 0;
          if (ver === 0) {
            timescale = bytes.readUInt32BE(payloadOff + 12);
            duration = bytes.readUInt32BE(payloadOff + 16);
          } else if (ver === 1) {
            if (payloadLen < 32) throw new Error("INVALID_CLIP_MP4: truncated mvhd v1");
            timescale = bytes.readUInt32BE(payloadOff + 20);
            duration = Number(bytes.readBigUInt64BE(payloadOff + 24));
          } else {
            throw new Error("INVALID_CLIP_MP4: unsupported mvhd version");
          }
          if (timescale <= 0 || duration <= 0) throw new Error("INVALID_CLIP_MP4: zero duration");
          const ms = Math.round((duration * 1000) / timescale);
          if (ms < MIN_DURATION_MS || ms > MAX_DURATION_MS) {
            throw new Error(`CLIP_DURATION_OUT_OF_RANGE: ${ms}ms (expected 10000..15000ms)`);
          }
          return ms;
        }
        childOff += child.boxSize;
      }
      throw new Error("INVALID_CLIP_MP4: missing mvhd");
    }
    offset += box.boxSize;
  }
  throw new Error("INVALID_CLIP_MP4: missing moov");
}

async function collectFiles(rootDir, relPrefix = "") {
  const entries = (await readdir(path.join(rootDir, relPrefix), { withFileTypes: true })).sort(
    (a, b) => a.name.localeCompare(b.name),
  );
  const collected = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (relPath === "gamewars.game.json") continue;
    if (entry.isSymbolicLink()) throw new Error(`SYMLINK_NOT_ALLOWED: ${relPath}`);
    if (entry.isDirectory()) {
      collected.push(...(await collectFiles(rootDir, relPath)));
    } else if (entry.isFile()) {
      collected.push(relPath);
    }
  }
  return collected;
}

export async function packGameDirectory(sourceDir, outDir) {
  const resolvedSource = path.resolve(sourceDir);
  const manifestRaw = await readFile(path.join(resolvedSource, "gamewars.game.json"), "utf8");
  const manifest = JSON.parse(manifestRaw);
  if (manifest.schemaVersion !== 1) throw new Error("UNSUPPORTED_GAME_SCHEMA_VERSION");
  if (
    !Array.isArray(manifest.climaxSlices) ||
    manifest.climaxSlices.length < 1 ||
    manifest.climaxSlices.length > 3
  ) {
    throw new Error("CLIMAX_SLICES_REQUIRED: expected 1..3 climaxSlices");
  }

  const relPaths = await collectFiles(resolvedSource);
  if (relPaths.length < 1 || relPaths.length > MAX_FILE_COUNT) {
    throw new Error(`INVALID_FILE_COUNT: ${relPaths.length}`);
  }

  const files = [];
  const fileByPath = new Map();
  let totalBytes = 0;

  for (const relPath of relPaths) {
    const absPath = path.join(resolvedSource, relPath);
    const info = await stat(absPath);
    if (info.size < 1 || info.size > MAX_BLOB_BYTES) {
      throw new Error(`FILE_SIZE_OUT_OF_RANGE: ${relPath} (${info.size})`);
    }
    totalBytes += info.size;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error(`GAME_TOTAL_SIZE_EXCEEDED: ${totalBytes}`);
    }
    const bytes = await readFile(absPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    let durationMs = null;
    if (relPath.toLowerCase().endsWith(".mp4")) {
      durationMs = inspectMp4BufferDurationMs(bytes);
    }
    const entry = { path: relPath, sha256, size: info.size, durationMs, absPath };
    files.push(entry);
    fileByPath.set(relPath, entry);
  }

  const requirePath = (p, label) => {
    const found = fileByPath.get(p);
    if (!found) throw new Error(`MISSING_REFERENCED_FILE (${label}): ${p}`);
    return found;
  };

  requirePath(manifest.entry, "entry");
  const bootFiles = manifest.bootFiles || [];
  for (const b of bootFiles) requirePath(b, "bootFiles");
  if (manifest.overviewClip) {
    const oc = requirePath(manifest.overviewClip.clipPath, "overviewClip");
    manifest.overviewClip.durationMs = oc.durationMs;
  }

  const sliceSummaries = [];
  for (const slice of manifest.climaxSlices) {
    const clip = requirePath(slice.clipPath, `slice:${slice.id}:clipPath`);
    const preset = requirePath(slice.presetPath, `slice:${slice.id}:presetPath`);
    slice.durationMs = clip.durationMs;
    const unique = new Set([
      manifest.entry,
      ...bootFiles,
      preset.path,
      ...(slice.preloadFiles || []),
    ]);
    let preloadBytes = 0;
    for (const p of unique) preloadBytes += requirePath(p, `slice:${slice.id}:preload`).size;
    if (preloadBytes > MAX_PRELOAD_BYTES) {
      throw new Error(`SLICE_PRELOAD_BUDGET_EXCEEDED: ${slice.id} (${preloadBytes})`);
    }
    sliceSummaries.push({ id: slice.id, preloadBytes, durationMs: clip.durationMs });
  }

  const bundlePayload = {
    manifest,
    totalBytes,
    fileCount: files.length,
    files: files.map(({ path: p, sha256, size }) => ({ path: p, sha256, size })),
    sliceSummaries,
  };

  if (outDir) {
    const resolvedOut = path.resolve(outDir);
    const blobsDir = path.join(resolvedOut, "blobs");
    await mkdir(blobsDir, { recursive: true });
    for (const f of files) {
      await copyFile(f.absPath, path.join(blobsDir, f.sha256));
    }
    await writeFile(
      path.join(resolvedOut, "gamewars-bundle.json"),
      `${JSON.stringify(bundlePayload, null, 2)}\n`,
    );
  }

  return bundlePayload;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sourceDir, outDir] = process.argv.slice(2);
  if (!sourceDir) {
    console.error("Usage: pnpm pack:game <game-directory> [output-directory]");
    process.exit(1);
  }
  const summary = await packGameDirectory(sourceDir, outDir);
  console.log(
    JSON.stringify({
      slug: summary.manifest.slug,
      fileCount: summary.fileCount,
      totalBytes: summary.totalBytes,
      slices: summary.sliceSummaries,
    }),
  );
}
