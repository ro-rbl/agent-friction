import type { EditEvent, LineRange } from "../types.js";

export interface ParsedPatchEdit {
  filePath: string;
  oldText: string;
  newText: string;
  lineRanges: LineRange[];
  chars: number;
}

/**
 * Parses an `apply_patch` unified-like patch string (used by OpenAI Codex CLI)
 * into per-file edit descriptors.
 */
export function parseApplyPatch(patchText: string): ParsedPatchEdit[] {
  const lines = patchText.split(/\r?\n/);
  const edits: ParsedPatchEdit[] = [];

  let currentFile: string | null = null;
  let oldLines: string[] = [];
  let newLines: string[] = [];
  let hunkCount = 0;

  const flush = (): void => {
    if (!currentFile) {
      return;
    }
    const oldText = oldLines.join("\n");
    const newText = newLines.join("\n");
    edits.push({
      filePath: currentFile.trim(),
      oldText,
      newText,
      lineRanges: [],
      chars: Math.max(1, oldText.length + newText.length),
    });
    currentFile = null;
    oldLines = [];
    newLines = [];
    hunkCount = 0;
  };

  for (const line of lines) {
    const updateMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/.exec(line);
    if (updateMatch) {
      flush();
      currentFile = updateMatch[1].trim();
      continue;
    }
    if (line.startsWith("*** End Patch")) {
      flush();
      continue;
    }
    if (line.startsWith("*** Move to:")) {
      const moved = line.slice("*** Move to:".length).trim();
      if (moved) {
        currentFile = moved;
      }
      continue;
    }
    if (!currentFile) {
      continue;
    }
    if (line.startsWith("@@")) {
      hunkCount += 1;
      continue;
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      oldLines.push(line.slice(1));
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      newLines.push(line.slice(1));
    } else if (hunkCount === 0 && line.startsWith(" ")) {
      // Context-only line before explicit hunk marker; ignore for diff body.
    }
  }

  flush();
  return edits;
}

export function patchEditsToEvents(
  patchText: string,
  timestamp?: number,
): EditEvent[] {
  return parseApplyPatch(patchText).map((edit) => ({
    type: "edit",
    timestamp,
    filePath: edit.filePath,
    oldText: edit.oldText || undefined,
    newText: edit.newText || undefined,
    lineRanges: edit.lineRanges.length > 0 ? edit.lineRanges : undefined,
    chars: edit.chars,
  }));
}

/**
 * Extracts an embedded `apply_patch` payload from a shell heredoc command,
 * e.g. `apply_patch <<'PATCH'\n*** Begin Patch\n...\nPATCH`.
 */
export function extractEmbeddedApplyPatch(command: string): string | null {
  const startIdx = command.indexOf("*** Begin Patch");
  if (startIdx === -1) {
    return null;
  }
  const endIdx = command.indexOf("*** End Patch", startIdx);
  if (endIdx === -1) {
    return command.slice(startIdx);
  }
  return command.slice(startIdx, endIdx + "*** End Patch".length);
}

/**
 * Conservatively detects a simple single-file read shell command such as
 * `cat src/foo.ts`, `sed -n '1,120p' src/foo.ts`, `head -n 50 src/foo.ts`,
 * `tail -n 40 src/foo.ts`, or `nl -ba src/foo.ts`.
 * Returns the file path if unambiguous, otherwise null.
 */
export function extractSimpleShellReadPath(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\n")) {
    return null;
  }
  // Skip pipelines, redirects, chaining, and command substitution.
  if (/[|><;&`$()]/.test(trimmed)) {
    return null;
  }

  const tokens = tokenizeSimpleShell(trimmed);
  if (tokens.length < 2) {
    return null;
  }

  const bin = tokens[0];
  if (bin !== "cat" && bin !== "sed" && bin !== "head" && bin !== "tail" && bin !== "nl") {
    return null;
  }

  const positionals: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === "--") {
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    if (tok.startsWith("-")) {
      // Flags that take a following argument.
      if (
        (bin === "head" || bin === "tail") &&
        (tok === "-n" || tok === "-c")
      ) {
        i += 1;
      } else if (bin === "sed" && (tok === "-e" || tok === "-f")) {
        i += 1;
      } else if (bin === "nl" && (tok === "-b" || tok === "-w" || tok === "-s")) {
        i += 1;
      }
      continue;
    }
    positionals.push(tok);
  }

  let candidate: string | undefined;
  if (bin === "sed") {
    // First positional is typically the sed script like '1,120p' unless -e was used.
    const usedExprFlag = tokens.includes("-e") || tokens.includes("-f");
    candidate = usedExprFlag ? positionals[0] : positionals[1];
  } else {
    if (positionals.length !== 1) {
      return null;
    }
    candidate = positionals[0];
  }

  if (!candidate || candidate.startsWith("-") || candidate === "/dev/null") {
    return null;
  }
  if (candidate.includes("*") || candidate.includes("?")) {
    return null;
  }
  return candidate;
}

function tokenizeSimpleShell(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[i + 1];
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Extracts a numeric exit code from common command-result text representations.
 */
export function parseExitCodeFromText(text: string): number | undefined {
  const patterns = [
    /Process exited with code\s+(-?\d+)/i,
    /Exit code:\s*(-?\d+)/i,
    /exit status\s+(-?\d+)/i,
    /exited with status\s+(-?\d+)/i,
    /Command exited with code\s+(-?\d+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) {
      const code = Number.parseInt(m[1], 10);
      if (Number.isFinite(code)) {
        return code;
      }
    }
  }
  return undefined;
}
