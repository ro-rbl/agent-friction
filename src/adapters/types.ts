import type { NormalizedSession } from "../types.js";

export interface AgentAdapter {
  /** Short unique identifier, e.g. "claude-code", "codex". */
  readonly name: string;
  /** Human-readable display label, e.g. "Claude Code". */
  readonly displayName: string;
  /** Default directory on the local machine where this agent stores JSONL logs. */
  getDefaultLogDir(): string;
  /**
   * Returns true if the given file and sample parsed JSONL objects match this
   * agent's log format.
   */
  canParse(filePath: string, sampleRecords: Record<string, unknown>[]): boolean;
  /**
   * Parses a single JSONL log file into a NormalizedSession.
   * Must skip malformed lines safely without throwing.
   */
  parseFile(filePath: string): Promise<NormalizedSession | null>;
}
