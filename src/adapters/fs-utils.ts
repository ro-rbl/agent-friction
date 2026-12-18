import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import type { Readable } from "node:stream";
import zlib from "node:zlib";

export interface DiscoveredFile {
  filePath: string;
  mtimeMs: number;
}

const createZstdDecompress = (
  zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream }
).createZstdDecompress;

export function isSupportedLogFile(fileName: string): boolean {
  if (fileName.endsWith(".jsonl") || fileName.endsWith(".jsonl.gz")) {
    return true;
  }
  if (fileName.endsWith(".jsonl.zst")) {
    return typeof createZstdDecompress === "function";
  }
  return false;
}

function openLogLineStream(filePath: string): {
  input: Readable;
  close: () => void;
} {
  const fileStream = fs.createReadStream(filePath);
  fileStream.on("error", () => {});

  if (filePath.endsWith(".jsonl.zst") && typeof createZstdDecompress === "function") {
    const zstd = createZstdDecompress();
    zstd.on("error", () => {});
    fileStream.pipe(zstd);
    const readable = zstd as unknown as Readable;
    readable.setEncoding("utf8");
    return {
      input: readable,
      close: () => {
        fileStream.destroy();
        readable.destroy();
      },
    };
  }

  if (filePath.endsWith(".jsonl.gz")) {
    const gunzip = zlib.createGunzip();
    gunzip.on("error", () => {});
    fileStream.pipe(gunzip);
    gunzip.setEncoding("utf8");
    return {
      input: gunzip,
      close: () => {
        fileStream.destroy();
        gunzip.destroy();
      },
    };
  }

  fileStream.setEncoding("utf8");
  return {
    input: fileStream,
    close: () => {
      fileStream.destroy();
    },
  };
}

/**
 * Recursively collects `.jsonl` files under `rootDir`.
 * Unreadable directories or missing roots are silently skipped so a single
 * permission issue never crashes discovery.
 */
export async function findJsonlFiles(
  rootDir: string,
  minMtimeMs?: number,
): Promise<DiscoveredFile[]> {
  const results: DiscoveredFile[] = [];

  async function walk(dir: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Avoid traversing huge dependency or git internals if a user points
        // --log-dir at a broad directory.
        if (entry.name === "node_modules" || entry.name === ".git") {
          continue;
        }
        await walk(fullPath);
      } else if (entry.isFile() && isSupportedLogFile(entry.name)) {
        if (minMtimeMs !== undefined) {
          try {
            const stat = await fsp.stat(fullPath);
            if (stat.mtimeMs < minMtimeMs) {
              continue;
            }
            results.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
          } catch {
            continue;
          }
        } else {
          try {
            const stat = await fsp.stat(fullPath);
            results.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
          } catch {
            results.push({ filePath: fullPath, mtimeMs: 0 });
          }
        }
      }
    }
  }

  await walk(rootDir);
  results.sort((a, b) => a.filePath.localeCompare(b.filePath));
  return results;
}

export interface JsonlReadResult {
  malformedLines: number;
}

/**
 * Streams a JSONL file line by line, invoking `onRecord` for every valid JSON
 * object line. Blank lines are ignored; malformed or non-object lines increment
 * `malformedLines` without throwing.
 */
export async function readJsonlFile(
  filePath: string,
  onRecord: (record: Record<string, unknown>, lineNumber: number) => void,
  options?: { shouldSkipLine?: (trimmedLine: string) => boolean },
): Promise<JsonlReadResult> {
  let malformedLines = 0;
  let lineNumber = 0;
  const shouldSkipLine = options?.shouldSkipLine;

  let handle: { input: Readable; close: () => void };
  try {
    handle = openLogLineStream(filePath);
  } catch {
    return { malformedLines: 0 };
  }

  const rl = readline.createInterface({
    input: handle.input,
    crlfDelay: Infinity,
  });

  try {
    for await (const rawLine of rl) {
      lineNumber += 1;
      const trimmed = rawLine.trim();
      if (!trimmed) {
        continue;
      }
      if (
        shouldSkipLine &&
        trimmed.startsWith("{") &&
        trimmed.endsWith("}") &&
        shouldSkipLine(trimmed)
      ) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          onRecord(parsed as Record<string, unknown>, lineNumber);
        } else {
          malformedLines += 1;
        }
      } catch {
        malformedLines += 1;
      }
    }
  } catch {
    // Stream error (e.g. file vanished mid-read or unreadable).
  } finally {
    rl.close();
    handle.close();
  }

  return { malformedLines };
}

/**
 * Peeks up to `maxValid` valid JSON object lines (scanning at most `maxScan`
 * lines) to identify which adapter owns a file.
 */
export async function peekJsonlRecords(
  filePath: string,
  maxValid = 15,
  maxScan = 60,
): Promise<Record<string, unknown>[]> {
  const samples: Record<string, unknown>[] = [];
  let scanned = 0;

  let handle: { input: Readable; close: () => void };
  try {
    handle = openLogLineStream(filePath);
  } catch {
    return samples;
  }

  const rl = readline.createInterface({
    input: handle.input,
    crlfDelay: Infinity,
  });

  try {
    for await (const rawLine of rl) {
      scanned += 1;
      const trimmed = rawLine.trim();
      if (trimmed) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            samples.push(parsed as Record<string, unknown>);
          }
        } catch {
          // Skip malformed lines while peeking.
        }
      }
      if (samples.length >= maxValid || scanned >= maxScan) {
        break;
      }
    }
  } catch {
    // Ignore unreadable files.
  } finally {
    rl.close();
    handle.close();
  }

  return samples;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Heuristic: values under 1e12 are Unix seconds.
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) {
      return ms;
    }
  }
  return undefined;
}
