import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";

export function runTestProcess(args, { logPath, ...options }) {
  const fd = openSync(logPath, "wx");
  try {
    const result = spawnSync(process.execPath, args, {
      ...options,
      stdio: ["ignore", fd, fd],
    });
    return {
      error: result.error,
      signal: result.signal,
      exitCode: result.error ? 1 : (result.status ?? 1),
    };
  } finally {
    closeSync(fd);
  }
}
