import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import {
  ClaudeCodeAdapter,
  CodexAdapter,
  discoverSessions,
} from "../src/adapters/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(here, "fixtures");

describe("ClaudeCodeAdapter", () => {
  const adapter = new ClaudeCodeAdapter();

  it("parses reads, edits, bash failures, interrupts, and skips malformed/meta lines", async () => {
    const file = path.join(
      fixturesDir,
      "claude-code",
      "-Users-dev-my-app",
      "session-1.jsonl",
    );
    const session = await adapter.parseFile(file);
    assert.ok(session, "expected parsed session");
    assert.equal(session.agent, "claude-code");
    assert.equal(session.id, "cc-sess-001");
    assert.equal(session.workspacePath, "/Users/dev/my-app");
    assert.equal(session.malformedLines, 2);

    const reads = session.events.filter((e) => e.type === "read");
    assert.equal(reads.length, 3);
    assert.ok(reads.every((r) => r.chars > 0), "read events should capture tool_result chars");

    const edits = session.events.filter((e) => e.type === "edit");
    assert.equal(edits.length, 5);

    const cmdResults = session.events.filter((e) => e.type === "command_result");
    assert.equal(cmdResults.length, 2);
    assert.equal(cmdResults[0].failed, true);
    assert.equal(cmdResults[0].exitCode, 1);
    assert.equal(cmdResults[1].failed, false);

    const userMsgs = session.events.filter((e) => e.type === "user_message");
    // Meta line is skipped, leaving 4 real user messages (including interrupt).
    assert.equal(userMsgs.length, 4);
    assert.equal(userMsgs.some((m) => m.text.includes("meta prompt")), false);
    assert.equal(userMsgs.filter((m) => m.isInterrupt).length, 1);
  });
});

describe("CodexAdapter", () => {
  const adapter = new CodexAdapter();

  it("parses session_meta, shell reads, apply_patch variants, deduplicates prompts, and skips malformed lines", async () => {
    const file = path.join(
      fixturesDir,
      "codex",
      "2026",
      "12",
      "15",
      "rollout-2026-12-15-001.jsonl",
    );
    const session = await adapter.parseFile(file);
    assert.ok(session, "expected parsed session");
    assert.equal(session.agent, "codex");
    assert.equal(session.id, "codex-sess-001");
    assert.equal(session.workspacePath, "/Users/dev/my-app");
    assert.equal(session.malformedLines, 1);

    const reads = session.events.filter((e) => e.type === "read");
    assert.equal(reads.length, 2);
    assert.equal(reads[0].filePath, "src/billing/invoice.ts");
    // Second read used `workdir: /Users/dev/my-app/src/billing`
    assert.equal(reads[1].filePath, "/Users/dev/my-app/src/billing/invoice.ts");
    assert.ok(reads[0].chars > 0);
    assert.ok(reads[1].chars > 0);

    const edits = session.events.filter((e) => e.type === "edit");
    assert.equal(edits.length, 3);
    assert.ok(edits[0].oldText?.includes("a + b"));
    assert.ok(edits[0].newText?.includes("a - b"));

    const cmdResults = session.events.filter((e) => e.type === "command_result");
    assert.equal(cmdResults.length, 1);
    assert.equal(cmdResults[0].failed, true);
    assert.equal(cmdResults[0].exitCode, 1);

    const userMsgs = session.events.filter((e) => e.type === "user_message");
    // Deduplicated: "Refactor...", "wrong formula...", plus turn_aborted interrupt.
    assert.equal(userMsgs.length, 3);
    assert.equal(
      userMsgs.some((m) => m.text.includes("environment_context")),
      false,
    );
    assert.equal(userMsgs.filter((m) => m.isInterrupt).length, 1);
  });
});

describe("discoverSessions", () => {
  it("routes mixed Claude Code and Codex logs inside --log-dir to the right adapters", async () => {
    const result = await discoverSessions({ logDirs: [fixturesDir] });
    assert.equal(result.filesScanned, 4);
    assert.equal(result.sessions.length, 4);

    const byAgent = result.sessions.reduce<Record<string, number>>((acc, s) => {
      acc[s.session.agent] = (acc[s.session.agent] ?? 0) + 1;
      return acc;
    }, {});
    assert.deepEqual(byAgent, { "claude-code": 2, codex: 2 });
  });

  it("parses zstd-compressed Codex rollouts (.jsonl.zst) with raw exec custom_tool_call", async () => {
    const zstdCompress = (zlib as unknown as { zstdCompressSync?: (buf: Buffer) => Buffer })
      .zstdCompressSync;
    if (typeof zstdCompress !== "function") {
      return;
    }

    const tmpDir = path.join(here, ".tmp-zst-test");
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
      const jsonl = [
        JSON.stringify({
          timestamp: "2026-12-16T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-zst-1", cwd: "/Users/dev/zst-app" },
        }),
        JSON.stringify({
          timestamp: "2026-12-16T10:00:05.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "exec",
            call_id: "c1",
            input: "cat src/main.ts",
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-16T10:00:06.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "c1",
            output: [{ type: "text", text: "export const ok = true;\n" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-16T10:00:10.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "exec",
            call_id: "c2",
            input: "npm test",
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-16T10:00:12.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "c2",
            output: [{ type: "text", text: "Command exited with code 1\nFAIL" }],
          },
        }),
      ].join("\n") + "\n";

      const zstPath = path.join(tmpDir, "rollout-test.jsonl.zst");
      fs.writeFileSync(zstPath, zstdCompress(Buffer.from(jsonl, "utf8")));

      const result = await discoverSessions({ logDirs: [tmpDir] });
      assert.equal(result.sessions.length, 1);
      const sess = result.sessions[0].session;
      assert.equal(sess.agent, "codex");
      assert.equal(sess.id, "codex-zst-1");
      assert.equal(sess.workspacePath, "/Users/dev/zst-app");

      const reads = sess.events.filter((e) => e.type === "read");
      assert.equal(reads.length, 1);
      assert.equal(reads[0].filePath, "src/main.ts");
      assert.ok(reads[0].chars > 0);

      const cmds = sess.events.filter((e) => e.type === "command_result");
      assert.equal(cmds.length, 1);
      assert.equal(cmds[0].failed, true);
      assert.equal(cmds[0].exitCode, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
