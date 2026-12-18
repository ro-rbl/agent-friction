import os from "node:os";
import path from "node:path";
import type { AgentEvent, NormalizedSession, ReadEvent } from "../types.js";
import { isRecord, parseTimestamp, readJsonlFile } from "./fs-utils.js";
import {
  extractEmbeddedApplyPatch,
  extractSimpleShellReadPath,
  parseExitCodeFromText,
  patchEditsToEvents,
} from "./shell-utils.js";
import type { AgentAdapter } from "./types.js";

const READ_TOOL_NAMES = new Set(["read_file", "view_file", "open_file", "Read"]);
const EDIT_TOOL_NAMES = new Set(["edit_file", "write_file", "replace_in_file", "Edit", "Write"]);
const SHELL_TOOL_NAMES = new Set([
  "shell",
  "shell_command",
  "exec",
  "exec_command",
  "local_shell",
  "container.exec",
  "bash",
]);

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseArguments(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function formatShellCommand(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (Array.isArray(value)) {
    const parts = value.filter((v): v is string => typeof v === "string");
    if (parts.length === 0) return undefined;
    // Unwrap `["bash", "-lc", "..."]` or `["zsh", "-lc", "..."]`
    if (
      parts.length === 3 &&
      /^(?:\/bin\/|\/usr\/bin\/)?(?:ba|z|da)?sh$/.test(parts[0]) &&
      (parts[1] === "-lc" || parts[1] === "-c")
    ) {
      return parts[2];
    }
    return parts.join(" ");
  }
  return undefined;
}

function isInjectedContext(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith("<environment_context>") ||
    trimmed.startsWith("<user_instructions>") ||
    trimmed.startsWith("<INSTRUCTIONS>") ||
    trimmed.startsWith("# AGENTS.md instructions") ||
    trimmed.startsWith("<permissions instructions>")
  );
}

function parseCodexOutput(raw: unknown): { text: string; exitCode?: number } {
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const block of raw) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (isRecord(block) && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    const text = parts.join("\n");
    return { text, exitCode: parseExitCodeFromText(text) };
  }
  if (isRecord(raw)) {
    const text = typeof raw.output === "string" ? raw.output : "";
    const meta = isRecord(raw.metadata) ? raw.metadata : undefined;
    const exitCode =
      meta && typeof meta.exit_code === "number"
        ? meta.exit_code
        : typeof raw.exit_code === "number"
          ? raw.exit_code
          : parseExitCodeFromText(text);
    return { text, exitCode };
  }
  if (typeof raw !== "string") {
    return { text: "" };
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const text = typeof parsed.output === "string" ? parsed.output : raw;
        const meta = isRecord(parsed.metadata) ? parsed.metadata : undefined;
        const exitCode =
          meta && typeof meta.exit_code === "number"
            ? meta.exit_code
            : typeof parsed.exit_code === "number"
              ? parsed.exit_code
              : parseExitCodeFromText(text);
        return { text, exitCode };
      }
    } catch {
      // Fall through to plain text parsing.
    }
  }
  return { text: raw, exitCode: parseExitCodeFromText(raw) };
}

export class CodexAdapter implements AgentAdapter {
  readonly name = "codex";
  readonly displayName = "OpenAI Codex CLI";

  getDefaultLogDir(): string {
    return path.join(os.homedir(), ".codex", "sessions");
  }

  canParse(filePath: string, sampleRecords: Record<string, unknown>[]): boolean {
    for (const rec of sampleRecords) {
      if (
        rec.type === "session_meta" ||
        rec.type === "response_item" ||
        rec.type === "event_msg" ||
        rec.type === "turn_context"
      ) {
        return true;
      }
      // Legacy Codex rollout format
      if (
        rec.type === "function_call" ||
        rec.type === "function_call_output" ||
        rec.type === "local_shell_call" ||
        rec.type === "custom_tool_call"
      ) {
        return true;
      }
      if (
        typeof rec.id === "string" &&
        typeof rec.timestamp === "string" &&
        rec.record_type === undefined &&
        rec.message === undefined &&
        rec.type === undefined &&
        typeof rec.cwd === "string"
      ) {
        return true;
      }
    }
    return filePath.includes(`${path.sep}.codex${path.sep}sessions${path.sep}`);
  }

  async parseFile(filePath: string): Promise<NormalizedSession | null> {
    const events: AgentEvent[] = [];
    const pendingReads = new Map<string, ReadEvent>();
    const pendingCommands = new Map<string, { command: string }>();

    let sessionId = path.basename(filePath).replace(/\.jsonl(?:\.(?:zst|gz))?$/, "");
    let workspacePath: string | undefined;
    let startedAt: number | undefined;
    let endedAt: number | undefined;
    let lastUserText: string | undefined;
    let lastUserTs: number | undefined;

    const trackTime = (ts?: number): void => {
      if (ts === undefined) return;
      if (startedAt === undefined || ts < startedAt) startedAt = ts;
      if (endedAt === undefined || ts > endedAt) endedAt = ts;
    };

    const pushUserMessage = (text: string, ts?: number, isInterrupt = false): void => {
      const trimmed = text.trim();
      if (!trimmed && !isInterrupt) return;
      if (!isInterrupt && isInjectedContext(trimmed)) return;
      // Codex often writes the same user prompt as both `event_msg` and `response_item`.
      if (
        !isInterrupt &&
        lastUserText === trimmed &&
        (lastUserTs === ts ||
          (lastUserTs !== undefined && ts !== undefined && Math.abs(ts - lastUserTs) < 2000))
      ) {
        return;
      }
      lastUserText = trimmed;
      lastUserTs = ts;
      events.push({
        type: "user_message",
        timestamp: ts,
        text: trimmed || "[turn aborted]",
        isInterrupt,
      });
    };

    const handleToolCall = (
      name: string,
      argsRaw: unknown,
      callId: string | undefined,
      ts: number | undefined,
    ): void => {
      if (name === "apply_patch") {
        let patchText: string | undefined;
        if (typeof argsRaw === "string") {
          const trimmed = argsRaw.trim();
          if (trimmed.startsWith("*** Begin Patch")) {
            patchText = trimmed;
          } else {
            const parsed = parseArguments(argsRaw);
            patchText = asString(parsed.input) ?? asString(parsed.patch) ?? asString(parsed.command);
          }
        } else if (isRecord(argsRaw)) {
          patchText = asString(argsRaw.input) ?? asString(argsRaw.patch);
        }
        if (patchText) {
          events.push(...patchEditsToEvents(patchText, ts));
        }
        return;
      }

      const args = parseArguments(argsRaw);

      if (READ_TOOL_NAMES.has(name)) {
        const target = asString(args.file_path) ?? asString(args.path);
        if (!target) return;
        const readEvt: ReadEvent = {
          type: "read",
          timestamp: ts,
          filePath: target,
          chars: 0,
        };
        events.push(readEvt);
        if (callId) {
          pendingReads.set(callId, readEvt);
        }
        return;
      }

      if (EDIT_TOOL_NAMES.has(name)) {
        const target = asString(args.file_path) ?? asString(args.path);
        if (!target) return;
        const oldText =
          typeof args.old_string === "string"
            ? args.old_string
            : typeof args.old_text === "string"
              ? args.old_text
              : undefined;
        const newText =
          typeof args.new_string === "string"
            ? args.new_string
            : typeof args.new_text === "string"
              ? args.new_text
              : typeof args.content === "string"
                ? args.content
                : undefined;
        events.push({
          type: "edit",
          timestamp: ts,
          filePath: target,
          oldText,
          newText,
          chars: (oldText?.length ?? 0) + (newText?.length ?? 0),
        });
        return;
      }

      if (SHELL_TOOL_NAMES.has(name)) {
        let command = formatShellCommand(args.command ?? args.cmd);
        if (!command && typeof argsRaw === "string" && argsRaw.trim()) {
          const trimmedRaw = argsRaw.trim();
          if (!trimmedRaw.startsWith("{")) {
            command = trimmedRaw;
          }
        }
        if (!command) return;

        const embeddedPatch = extractEmbeddedApplyPatch(command);
        if (embeddedPatch) {
          events.push(...patchEditsToEvents(embeddedPatch, ts));
          return;
        }

        const simpleRead = extractSimpleShellReadPath(command);
        if (simpleRead) {
          const workdir = asString(args.workdir);
          const resolvedRead =
            workdir && !path.isAbsolute(simpleRead)
              ? path.resolve(workdir, simpleRead)
              : simpleRead;
          const readEvt: ReadEvent = {
            type: "read",
            timestamp: ts,
            filePath: resolvedRead,
            chars: 0,
          };
          events.push(readEvt);
          if (callId) {
            pendingReads.set(callId, readEvt);
          }
          return;
        }

        events.push({
          type: "command",
          timestamp: ts,
          toolUseId: callId,
          command,
        });
        if (callId) {
          pendingCommands.set(callId, { command });
        }
      }
    };

    const handleToolOutput = (
      callId: string | undefined,
      outputRaw: unknown,
      ts: number | undefined,
    ): void => {
      if (!callId) return;
      const { text, exitCode } = parseCodexOutput(outputRaw);
      if (pendingReads.has(callId)) {
        const readEvt = pendingReads.get(callId)!;
        readEvt.chars = text.length;
        pendingReads.delete(callId);
      } else if (pendingCommands.has(callId)) {
        const cmd = pendingCommands.get(callId)!;
        const failed = exitCode !== undefined && exitCode !== 0;
        events.push({
          type: "command_result",
          timestamp: ts,
          toolUseId: callId,
          command: cmd.command,
          exitCode,
          failed,
          outputChars: text.length,
        });
        pendingCommands.delete(callId);
      }
    };

    const { malformedLines } = await readJsonlFile(filePath, (rec) => {
      const ts = parseTimestamp(rec.timestamp);
      trackTime(ts);

      // Modern Codex envelope: session_meta
      if (rec.type === "session_meta" && isRecord(rec.payload)) {
        const id = asString(rec.payload.id);
        if (id) sessionId = id;
        const cwd = asString(rec.payload.cwd);
        if (cwd) workspacePath = cwd;
        trackTime(parseTimestamp(rec.payload.timestamp));
        return;
      }

      // Modern Codex envelope: turn_context
      if (rec.type === "turn_context" && isRecord(rec.payload)) {
        const cwd = asString(rec.payload.cwd);
        if (!workspacePath && cwd) workspacePath = cwd;
        return;
      }

      // Modern Codex envelope: event_msg
      if (rec.type === "event_msg" && isRecord(rec.payload)) {
        const evType = rec.payload.type;
        if (evType === "user_message") {
          const text = asString(rec.payload.message) ?? asString(rec.payload.text) ?? "";
          pushUserMessage(text, ts, false);
        } else if (evType === "turn_aborted" || evType === "agent_interrupted") {
          pushUserMessage("[turn aborted]", ts, true);
        }
        return;
      }

      // Legacy metadata header line (no `type`)
      if (rec.type === undefined && typeof rec.id === "string") {
        sessionId = rec.id;
        const cwd = asString(rec.cwd);
        if (cwd) workspacePath = cwd;
        return;
      }

      // Unwrap modern `response_item` or handle legacy top-level item directly.
      const item =
        rec.type === "response_item" && isRecord(rec.payload) ? rec.payload : rec;

      const itemType = item.type;

      if (itemType === "message" && item.role === "user") {
        const content = item.content;
        if (typeof content === "string") {
          pushUserMessage(content, ts);
        } else if (Array.isArray(content)) {
          const parts: string[] = [];
          for (const block of content) {
            if (
              isRecord(block) &&
              (block.type === "input_text" || block.type === "text") &&
              typeof block.text === "string"
            ) {
              parts.push(block.text);
            }
          }
          if (parts.length > 0) {
            pushUserMessage(parts.join("\n"), ts);
          }
        }
        return;
      }

      if (itemType === "function_call") {
        const name = asString(item.name);
        if (!name) return;
        const callId = asString(item.call_id) ?? asString(item.id);
        handleToolCall(name, item.arguments, callId, ts);
        return;
      }

      if (itemType === "custom_tool_call") {
        const name = asString(item.name);
        if (!name) return;
        const callId = asString(item.call_id) ?? asString(item.id);
        handleToolCall(name, item.input, callId, ts);
        return;
      }

      if (itemType === "local_shell_call" && isRecord(item.action)) {
        const callId = asString(item.call_id) ?? asString(item.id);
        handleToolCall("shell", { command: item.action.command }, callId, ts);
        return;
      }

      if (
        itemType === "function_call_output" ||
        itemType === "custom_tool_call_output" ||
        itemType === "local_shell_call_output"
      ) {
        const callId = asString(item.call_id) ?? asString(item.id);
        handleToolOutput(callId, item.output, ts);
      }
    });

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
