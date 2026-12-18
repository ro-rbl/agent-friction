import fs from "node:fs";
import type { NormalizedSession } from "../types.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexAdapter } from "./codex.js";
import { findJsonlFiles, peekJsonlRecords } from "./fs-utils.js";
import type { AgentAdapter } from "./types.js";

export type { AgentAdapter } from "./types.js";
export { ClaudeCodeAdapter } from "./claude-code.js";
export { CodexAdapter } from "./codex.js";

export function getDefaultAdapters(): AgentAdapter[] {
  return [new ClaudeCodeAdapter(), new CodexAdapter()];
}

export interface DiscoverOptions {
  /** Custom log directories; when supplied, default agent log dirs are skipped. */
  logDirs?: string[];
  /** Optional adapter list override (defaults to Claude Code + Codex). */
  adapters?: AgentAdapter[];
  /** Skip files whose mtime is older than this epoch-ms timestamp. */
  minMtimeMs?: number;
}

export interface DiscoveredSession {
  session: NormalizedSession;
  fileMtimeMs: number;
}

export interface DiscoveryResult {
  sessions: DiscoveredSession[];
  filesScanned: number;
}

/**
 * Discovers and parses local coding-agent session logs using the configured
 * adapters. Never transmits data or throws on unreadable/malformed logs.
 */
export async function discoverSessions(
  options: DiscoverOptions = {},
): Promise<DiscoveryResult> {
  const adapters = options.adapters ?? getDefaultAdapters();
  const seenFiles = new Set<string>();
  const sessions: DiscoveredSession[] = [];
  let filesScanned = 0;

  if (options.logDirs && options.logDirs.length > 0) {
    for (const dir of options.logDirs) {
      if (!fs.existsSync(dir)) {
        continue;
      }
      const files = await findJsonlFiles(dir, options.minMtimeMs);
      for (const file of files) {
        if (seenFiles.has(file.filePath)) continue;
        seenFiles.add(file.filePath);
        filesScanned += 1;

        const samples = await peekJsonlRecords(file.filePath);
        const adapter = adapters.find((a) => a.canParse(file.filePath, samples));
        if (!adapter) continue;

        const parsed = await adapter.parseFile(file.filePath);
        if (parsed) {
          sessions.push({ session: parsed, fileMtimeMs: file.mtimeMs });
        }
      }
    }
    return { sessions, filesScanned };
  }

  for (const adapter of adapters) {
    const defaultDir = adapter.getDefaultLogDir();
    if (!fs.existsSync(defaultDir)) {
      continue;
    }
    const files = await findJsonlFiles(defaultDir, options.minMtimeMs);
    for (const file of files) {
      if (seenFiles.has(file.filePath)) continue;
      seenFiles.add(file.filePath);
      filesScanned += 1;

      const parsed = await adapter.parseFile(file.filePath);
      if (parsed) {
        sessions.push({ session: parsed, fileMtimeMs: file.mtimeMs });
      }
    }
  }

  return { sessions, filesScanned };
}
