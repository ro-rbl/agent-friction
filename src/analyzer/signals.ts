import type { AgentEvent, EditEvent, FileSignals, LineRange } from "../types.js";

const CORRECTION_TIME_WINDOW_MS = 15 * 60 * 1000;
const CORRECTION_EVENT_WINDOW = 20;

const BENIGN_NO_PREFIX = /^\s*no\s+(?:problem|worries|issue|issues|thanks|thank you|rush|hurry)\b/i;

const CORRECTION_PREFIX_RE =
  /^\s*(?:no\b|nope\b|nah\b|wait\b|stop\b|hold on\b|actually\b|undo\b|revert\b|wrong\b|don'?t\b|do not\b|not what i\b|that'?s not\b|that'?s wrong\b|put it back\b|go back\b|roll ?back\b|never ?mind\b|cancel\b|scratch that\b)/i;

const CORRECTION_ANYWHERE_RE =
  /\b(?:undo that|undo this|undo it|revert that|revert this|revert it|roll ?back|put it back|you broke|still broken|still failing|wrong file|wrong place|don'?t touch|do not touch|don'?t edit|do not edit|don'?t change|do not change|stop doing|not like that|instead of that|why did you change|please revert|please undo)\b/i;

const READ_ONLY_COMMAND_PREFIX =
  /^\s*(?:ls|pwd|which|whereis|command\s+-v|rg|grep|egrep|fgrep|fd|find|cat|head|tail|sed\s+-n|wc|stat|file|git\s+(?:status|log|diff|show|branch|rev-parse)|echo|printf)\b/;

const VERIFY_COMMAND_RE =
  /\b(?:test|pytest|vitest|jest|mocha|ava|tap|rspec|go\s+test|cargo\s+test|cargo\s+check|cargo\s+clippy|npm\s+(?:run\s+)?(?:test|build|lint|typecheck|check)|pnpm\s+(?:run\s+)?(?:test|build|lint|typecheck|check)|yarn\s+(?:test|build|lint|typecheck|check)|bun\s+test|tsc|eslint|biome|ruff|mypy|flake8|pyright|swift\s+(?:test|build)|xcodebuild|gradle|mvn|make|cmake)\b/i;

export function isCorrectionMessage(text: string, isInterrupt?: boolean): boolean {
  if (isInterrupt) {
    return true;
  }
  const trimmed = text.trim();
  if (!trimmed || BENIGN_NO_PREFIX.test(trimmed)) {
    return false;
  }
  return CORRECTION_PREFIX_RE.test(trimmed) || CORRECTION_ANYWHERE_RE.test(trimmed);
}

export function isReadOnlyCommand(command?: string): boolean {
  if (!command) return false;
  return READ_ONLY_COMMAND_PREFIX.test(command.trim());
}

export function isVerifyCommand(command?: string): boolean {
  if (!command) return false;
  return VERIFY_COMMAND_RE.test(command);
}

interface EditHistoryEntry {
  oldNorm: string;
  newNorm: string;
  newLines: Set<string>;
  lineRanges: LineRange[];
}

interface FileSessionState {
  signals: FileSignals;
  firstSeen?: number;
  lastSeen?: number;
  editHistory: EditHistoryEntry[];
  correctionSnippets: string[];
}

export interface SessionSignalExtraction {
  files: Map<string, FileSessionState>;
}

function emptySignals(): FileSignals {
  return {
    totalReads: 0,
    totalEdits: 0,
    repeatedReads: 0,
    retryLoops: 0,
    revertChurn: 0,
    corrections: 0,
    chars: 0,
    estimatedTokens: 0,
  };
}

function normalizeBlock(text?: string): string {
  if (!text) return "";
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function extractSignificantLines(text?: string): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    // Ignore trivial braces/punctuation so closing lines don't cause false overlap.
    if (trimmed.length >= 4 && /[A-Za-z0-9]/.test(trimmed)) {
      out.add(trimmed);
    }
  }
  return out;
}

function rangesOverlap(a: LineRange[], b: LineRange[]): boolean {
  for (const ra of a) {
    for (const rb of b) {
      if (ra.start <= rb.end && rb.start <= ra.end) {
        return true;
      }
    }
  }
  return false;
}

function measureEditChurn(edit: EditEvent, history: EditHistoryEntry[]): number {
  if (history.length === 0) {
    return 0;
  }

  const oldNorm = normalizeBlock(edit.oldText);
  const newNorm = normalizeBlock(edit.newText);
  const oldLines = extractSignificantLines(edit.oldText);
  const curRanges = edit.lineRanges ?? [];

  // 1. Direct revert/undo: new content restores an earlier replaced snippet.
  if (newNorm.length >= 4) {
    for (const prev of history) {
      if (prev.oldNorm.length >= 4 && prev.oldNorm === newNorm && oldNorm !== newNorm) {
        return 2;
      }
    }
  }

  // 2. Repeated line/region edit: rewriting lines that a previous edit wrote.
  if (oldLines.size > 0) {
    for (const prev of history) {
      for (const line of oldLines) {
        if (prev.newLines.has(line)) {
          return 1;
        }
      }
    }
  }

  if (curRanges.length > 0) {
    for (const prev of history) {
      if (prev.lineRanges.length > 0 && rangesOverlap(curRanges, prev.lineRanges)) {
        return 1;
      }
    }
  }

  return 0;
}

function truncateSnippet(text: string, maxLen = 88): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

/**
 * Extracts per-file friction signals from a single normalized session's events.
 * `resolveFileKey` maps a raw file path to a canonical key (or null to skip).
 */
export function extractSessionSignals(
  events: AgentEvent[],
  resolveFileKey: (rawPath: string) => string | null,
): SessionSignalExtraction {
  const files = new Map<string, FileSessionState>();
  const editedSinceLastVerify = new Set<string>();
  const failedAfterEdit = new Set<string>();
  const recentlyEdited = new Map<string, { eventIndex: number; timestamp?: number }>();

  const getState = (key: string, ts?: number): FileSessionState => {
    let state = files.get(key);
    if (!state) {
      state = {
        signals: emptySignals(),
        firstSeen: ts,
        lastSeen: ts,
        editHistory: [],
        correctionSnippets: [],
      };
      files.set(key, state);
    } else if (ts !== undefined) {
      if (state.firstSeen === undefined || ts < state.firstSeen) state.firstSeen = ts;
      if (state.lastSeen === undefined || ts > state.lastSeen) state.lastSeen = ts;
    }
    return state;
  };

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];

    if (ev.type === "read") {
      const key = resolveFileKey(ev.filePath);
      if (!key) continue;
      const state = getState(key, ev.timestamp);
      state.signals.totalReads += 1;
      if (state.signals.totalReads > 1) {
        state.signals.repeatedReads += 1;
      }
      state.signals.chars += Math.max(0, ev.chars);
      continue;
    }

    if (ev.type === "edit") {
      const key = resolveFileKey(ev.filePath);
      if (!key) continue;
      const state = getState(key, ev.timestamp);
      state.signals.totalEdits += 1;
      state.signals.chars += Math.max(0, ev.chars);

      if (failedAfterEdit.has(key)) {
        state.signals.retryLoops += 1;
        failedAfterEdit.delete(key);
      }

      const churn = measureEditChurn(ev, state.editHistory);
      if (churn > 0) {
        state.signals.revertChurn += churn;
      }

      state.editHistory.push({
        oldNorm: normalizeBlock(ev.oldText),
        newNorm: normalizeBlock(ev.newText),
        newLines: extractSignificantLines(ev.newText),
        lineRanges: ev.lineRanges ?? [],
      });

      editedSinceLastVerify.add(key);
      recentlyEdited.set(key, { eventIndex: i, timestamp: ev.timestamp });
      continue;
    }

    if (ev.type === "command_result") {
      if (isReadOnlyCommand(ev.command)) {
        continue;
      }
      if (ev.failed) {
        for (const key of editedSinceLastVerify) {
          failedAfterEdit.add(key);
        }
      } else if (isVerifyCommand(ev.command)) {
        editedSinceLastVerify.clear();
        failedAfterEdit.clear();
      }
      continue;
    }

    if (ev.type === "command" && ev.failed !== undefined) {
      if (isReadOnlyCommand(ev.command)) {
        continue;
      }
      if (ev.failed) {
        for (const key of editedSinceLastVerify) {
          failedAfterEdit.add(key);
        }
      } else if (isVerifyCommand(ev.command)) {
        editedSinceLastVerify.clear();
        failedAfterEdit.clear();
      }
      continue;
    }

    if (ev.type === "user_message") {
      if (isCorrectionMessage(ev.text, ev.isInterrupt)) {
        const snippet = truncateSnippet(ev.text);
        const candidates = Array.from(recentlyEdited.entries()).filter(
          ([, info]) => {
            const withinEvents = i - info.eventIndex <= CORRECTION_EVENT_WINDOW;
            const withinTime =
              info.timestamp !== undefined && ev.timestamp !== undefined
                ? ev.timestamp - info.timestamp <= CORRECTION_TIME_WINDOW_MS &&
                  ev.timestamp >= info.timestamp
                : false;
            return withinEvents || withinTime;
          },
        );

        // For an explicit interrupt (Ctrl-C / turn_aborted), prefer files
        // edited since the last passing verification command so an earlier
        // already-verified file isn't blamed when interrupting a new edit.
        let targets = candidates;
        if (ev.isInterrupt) {
          const unverified = candidates.filter(([key]) =>
            editedSinceLastVerify.has(key),
          );
          if (unverified.length > 0) {
            targets = unverified;
          }
        }

        for (const [key] of targets) {
          const state = files.get(key);
          if (state) {
            state.signals.corrections += 1;
            if (state.correctionSnippets.length < 3) {
              state.correctionSnippets.push(snippet);
            }
          }
        }
      }
      // Once the human speaks, start a fresh attribution window for future edits.
      recentlyEdited.clear();
    }
  }

  for (const state of files.values()) {
    state.signals.estimatedTokens = Math.ceil(state.signals.chars / 4);
  }

  return { files };
}
