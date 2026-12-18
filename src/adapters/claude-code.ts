import os from "node:os";
import path from "node:path";
import type { AgentEvent, NormalizedSession, ReadEvent } from "../types.js";
import { isRecord, parseTimestamp, readJsonlFile } from "./fs-utils.js";
import {
  extractSimpleShellReadPath,
  parseExitCodeFromText,
} from "./shell-utils.js";
import type { AgentAdapter } from "./types.js";

const READ_TOOL_NAMES = new Set(["Read", "read_file", "View", "view_file"]);
const EDIT_TOOL_NAMES = new Set([
  "Edit",
  "MultiEdit",
  "Write",
  "Replace",
  "NotebookEdit",
  "edit_file",
  "write_file",
]);
const SHELL_TOOL_NAMES = new Set(["Bash", "bash", "run_command", "shell"]);

const SKIPPABLE_RECORD_TYPE_RE =
  /"type"\s*:\s*"(?:api-request|api-request-blob|api-request-shape|data-flow-records|progress|file-history-snapshot|file-history-delta|queue-operation|attachment|atis-latch|last-prompt|custom-title|agent-name|relocated|cost-state|mode|tools-used)"/;

function shouldSkipClaudeLine(trimmed: string): boolean {
  // Only inspect the head of the line where `"type"` sits so we avoid scanning
  // multi-megabyte blobs, and still parse any line that mentions user/assistant.
  const head = trimmed.slice(0, 600);
  if (!SKIPPABLE_RECORD_TYPE_RE.test(head)) {
    return false;
  }
  return !/"type"\s*:\s*"(?:user|assistant)"/.test(head);
}

const INTERRUPT_PATTERNS = [
  /\[Request interrupted by user/i,
  /^\[interrupted\]$/i,
];

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (isRecord(block) && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

function isInternalCommandWrapper(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith("<command-name>") ||
    trimmed.startsWith("<local-command-stdout>") ||
    trimmed.startsWith("<local-command-caveat>") ||
    trimmed.startsWith("<system-reminder>")
  );
}

function isInterruptText(text: string): boolean {
  const trimmed = text.trim();
  return INTERRUPT_PATTERNS.some((re) => re.test(trimmed));
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly name = "claude-code";
  readonly displayName = "Claude Code";

  getDefaultLogDir(): string {
    return path.join(os.homedir(), ".claude", "projects");
  }

  canParse(filePath: string, sampleRecords: Record<string, unknown>[]): boolean {
    for (const rec of sampleRecords) {
      // Codex envelope records always carry `payload` with `session_meta` / `response_item` / `event_msg`.
      if (
        rec.type === "session_meta" ||
        rec.type === "response_item" ||
        rec.type === "event_msg" ||
        rec.type === "turn_context"
      ) {
        return false;
      }
      if (
        (rec.type === "user" || rec.type === "assistant" || rec.type === "system") &&
        (isRecord(rec.message) || typeof rec.sessionId === "string" || typeof rec.uuid === "string")
      ) {
        return true;
      }
      if (rec.type === "summary" && typeof rec.leafUuid === "string") {
        return true;
      }
    }
    return filePath.includes(`${path.sep}.claude${path.sep}projects${path.sep}`);
  }

  async parseFile(filePath: string): Promise<NormalizedSession | null> {
    const events: AgentEvent[] = [];
    const pendingReads = new Map<string, ReadEvent>();
    const pendingCommands = new Map<string, { command: string }>();

    let sessionId = path.basename(filePath, ".jsonl");
    let workspacePath: string | undefined;
    let startedAt: number | undefined;
    let endedAt: number | undefined;

    const trackTime = (ts?: number): void => {
      if (ts === undefined) return;
      if (startedAt === undefined || ts < startedAt) startedAt = ts;
      if (endedAt === undefined || ts > endedAt) endedAt = ts;
    };

    const { malformedLines } = await readJsonlFile(filePath, (rec) => {
      const ts = parseTimestamp(rec.timestamp);
      trackTime(ts);

      if (typeof rec.sessionId === "string" && rec.sessionId.trim()) {
        sessionId = rec.sessionId.trim();
      }
      if (!workspacePath && typeof rec.cwd === "string" && rec.cwd.trim()) {
        workspacePath = rec.cwd.trim();
      }

      if (rec.isMeta === true || rec.isSidechain === true) {
        return;
      }

      const recType = rec.type;
      const message = isRecord(rec.message) ? rec.message : undefined;
      if (!message) {
        return;
      }

      const content = message.content;

      if (recType === "assistant" && Array.isArray(content)) {
        for (const block of content) {
          if (!isRecord(block) || block.type !== "tool_use") {
            continue;
          }
          const toolName = asString(block.name);
          const toolId = asString(block.id);
          const input = isRecord(block.input) ? block.input : {};
          if (!toolName) continue;

          if (READ_TOOL_NAMES.has(toolName)) {
            const target = asString(input.file_path) ?? asString(input.path);
            if (!target) continue;
            const offset = asNumber(input.offset);
            const limit = asNumber(input.limit);
            const readEvent: ReadEvent = {
              type: "read",
              timestamp: ts,
              filePath: target,
              startLine: offset,
              endLine:
                offset !== undefined && limit !== undefined ? offset + limit - 1 : undefined,
              chars: 0,
            };
            events.push(readEvent);
            if (toolId) {
              pendingReads.set(toolId, readEvent);
            }
          } else if (EDIT_TOOL_NAMES.has(toolName)) {
            const target =
              asString(input.file_path) ??
              asString(input.path) ??
              asString(input.notebook_path);
            if (!target) continue;

            if (toolName === "MultiEdit" && Array.isArray(input.edits)) {
              for (const sub of input.edits) {
                if (!isRecord(sub)) continue;
                const oldText = typeof sub.old_string === "string" ? sub.old_string : undefined;
                const newText = typeof sub.new_string === "string" ? sub.new_string : undefined;
                events.push({
                  type: "edit",
                  timestamp: ts,
                  filePath: target,
                  oldText,
                  newText,
                  chars: (oldText?.length ?? 0) + (newText?.length ?? 0),
                });
              }
            } else {
              const oldText =
                typeof input.old_string === "string"
                  ? input.old_string
                  : typeof input.old_str === "string"
                    ? input.old_str
                    : undefined;
              const newText =
                typeof input.new_string === "string"
                  ? input.new_string
                  : typeof input.new_str === "string"
                    ? input.new_str
                    : typeof input.content === "string"
                      ? input.content
                      : typeof input.new_source === "string"
                        ? input.new_source
                        : undefined;
              events.push({
                type: "edit",
                timestamp: ts,
                filePath: target,
                oldText,
                newText,
                chars: (oldText?.length ?? 0) + (newText?.length ?? 0),
              });
            }
          } else if (SHELL_TOOL_NAMES.has(toolName)) {
            const command = asString(input.command) ?? asString(input.cmd);
            if (!command) continue;

            const simpleRead = extractSimpleShellReadPath(command);
            if (simpleRead) {
              const readEvent: ReadEvent = {
                type: "read",
                timestamp: ts,
                filePath: simpleRead,
                chars: 0,
              };
              events.push(readEvent);
              if (toolId) {
                pendingReads.set(toolId, readEvent);
              }
            } else {
              events.push({
                type: "command",
                timestamp: ts,
                toolUseId: toolId,
                command,
              });
              if (toolId) {
                pendingCommands.set(toolId, { command });
              }
            }
          }
        }
      } else if (recType === "user") {
        if (typeof content === "string") {
          const text = content.trim();
          if (text && !isInternalCommandWrapper(text)) {
            events.push({
              type: "user_message",
              timestamp: ts,
              text,
              isInterrupt: isInterruptText(text),
            });
          }
        } else if (Array.isArray(content)) {
          const textParts: string[] = [];
          for (const block of content) {
            if (!isRecord(block)) continue;
            if (block.type === "tool_result") {
              const toolUseId = asString(block.tool_use_id);
              const resultText = extractToolResultText(block.content);
              if (toolUseId && pendingReads.has(toolUseId)) {
                const readEvt = pendingReads.get(toolUseId)!;
                readEvt.chars = resultText.length;
                pendingReads.delete(toolUseId);
              } else if (toolUseId && pendingCommands.has(toolUseId)) {
                const cmd = pendingCommands.get(toolUseId)!;
                const exitCode = parseExitCodeFromText(resultText);
                const failed =
                  block.is_error === true || (exitCode !== undefined && exitCode !== 0);
                events.push({
                  type: "command_result",
                  timestamp: ts,
                  toolUseId,
                  command: cmd.command,
                  exitCode,
                  failed,
                  outputChars: resultText.length,
                });
                pendingCommands.delete(toolUseId);
              }
            } else if (block.type === "text" && typeof block.text === "string") {
              const trimmed = block.text.trim();
              if (trimmed && !isInternalCommandWrapper(trimmed)) {
                textParts.push(trimmed);
              }
            }
          }
          if (textParts.length > 0) {
            const combined = textParts.join("\n");
            events.push({
              type: "user_message",
              timestamp: ts,
              text: combined,
              isInterrupt: isInterruptText(combined),
            });
          }
        }
      }
    }, { shouldSkipLine: shouldSkipClaudeLine });

    if (events.length === 0 && !workspacePath && malformedLines === 0) {
      return null;
    }

    return {
      id: sessionId,
      agent: this.name,
      sourceFile: filePath,
      workspacePath,
      startedAt,
      endedAt,
      events,
      malformedLines,
    };
  }
}
