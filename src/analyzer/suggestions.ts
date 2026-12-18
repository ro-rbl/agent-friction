import type { FileSignals } from "../types.js";

export interface SuggestionInput {
  displayPath: string;
  signals: FileSignals;
  lineCount?: number;
}

/**
 * Generates concrete, rule-based hints for a high-friction file.
 */
export function buildSuggestions(input: SuggestionInput): string[] {
  const { signals, lineCount } = input;
  const hints: string[] = [];

  if (lineCount !== undefined && lineCount >= 400) {
    hints.push(
      `Split large file (${lineCount} lines) into smaller, single-responsibility modules`,
    );
  } else if (signals.repeatedReads >= 3) {
    hints.push(
      "Add a short top-of-file section map or split into focused modules to cut repeated re-reads",
    );
  }

  if (signals.retryLoops >= 2) {
    hints.push(
      "Add a fast, targeted test/typecheck command for this file and document it in AGENTS.md",
    );
  }

  if (signals.revertChurn >= 2) {
    hints.push(
      "Document tricky invariants, edge cases, and contracts inline (or enforce them with stricter types)",
    );
  }

  if (signals.corrections >= 2) {
    hints.push(
      "Record explicit conventions and 'do not change' guardrails for this area in AGENTS.md",
    );
  } else if (signals.corrections === 1 && hints.length === 0) {
    hints.push(
      "Add a brief comment noting expected behavior or human-corrected assumptions",
    );
  }

  if (signals.estimatedTokens >= 15_000) {
    hints.push(
      "Move large fixtures, generated tables, or prose out of this file to reduce context bloat",
    );
  }

  if (hints.length === 0) {
    hints.push(
      "Add a concise header comment summarizing this file's responsibility and main callers",
    );
  }

  return hints;
}
