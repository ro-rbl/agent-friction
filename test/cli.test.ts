import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = path.join(here, ".tmp-cli-test");
const repoDir = path.join(tmpRoot, "repo");
const logDir = path.join(tmpRoot, "logs");

describe("CLI", () => {
  before(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    // Minimal .git layout (no subprocess needed) so `git rev-parse --show-toplevel`
    // stops at `repoDir` instead of walking up to a parent repository.
    fs.mkdirSync(path.join(repoDir, ".git", "objects"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".git", "refs"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    // Create one existing file; leave `src/removed.ts` missing on disk.
    fs.writeFileSync(
      path.join(repoDir, "src", "app.ts"),
      "export const version = 1;\n".repeat(450),
      "utf8",
    );

    // Custom weights config file.
    fs.writeFileSync(
      path.join(tmpRoot, "weights.json"),
      JSON.stringify({ weights: { repeatedReads: 50, retryLoops: 5 } }),
      "utf8",
    );

    const nowIso = new Date().toISOString();
    const lines = [
      JSON.stringify({
        type: "assistant",
        sessionId: "live-1",
        cwd: repoDir,
        timestamp: nowIso,
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "r1", name: "Read", input: { file_path: path.join(repoDir, "src", "app.ts") } },
            { type: "tool_use", id: "r2", name: "Read", input: { file_path: path.join(repoDir, "src", "app.ts") } },
            { type: "tool_use", id: "r3", name: "Read", input: { file_path: path.join(repoDir, "src", "removed.ts") } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "live-1",
        cwd: repoDir,
        timestamp: nowIso,
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "r1", content: "x".repeat(400) },
            { type: "tool_result", tool_use_id: "r2", content: "x".repeat(400) },
            { type: "tool_result", tool_use_id: "r3", content: "y".repeat(200) },
          ],
        },
      }),
      "not-json-line",
    ];
    fs.writeFileSync(path.join(logDir, "session.jsonl"), lines.join("\n") + "\n", "utf8");
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("prints help and version", async () => {
    const help = await runCli(["--help"], repoDir);
    assert.equal(help.exitCode, 0);
    assert.ok(help.stdout.includes("Usage:"));

    const ver = await runCli(["--version"], repoDir);
    assert.equal(ver.exitCode, 0);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);
  });

  it("hides deleted files by default and includes them with --include-deleted", async () => {
    const resDefault = await runCli(["--log-dir", logDir, "--json"], repoDir);
    assert.equal(resDefault.exitCode, 0);
    const parsedDefault = JSON.parse(resDefault.stdout) as {
      files: Array<{ displayPath: string }>;
      summary: { filesSkippedDeleted: number; malformedLinesSkipped: number };
    };
    assert.deepEqual(
      parsedDefault.files.map((f) => f.displayPath),
      ["src/app.ts"],
    );
    assert.equal(parsedDefault.summary.filesSkippedDeleted, 1);
    assert.equal(parsedDefault.summary.malformedLinesSkipped, 1);

    const resAll = await runCli(
      ["--log-dir", logDir, "--include-deleted", "--json"],
      repoDir,
    );
    assert.equal(resAll.exitCode, 0);
    const parsedAll = JSON.parse(resAll.stdout) as {
      files: Array<{ displayPath: string; exists: boolean }>;
    };
    assert.equal(parsedAll.files.length, 2);
    assert.equal(
      parsedAll.files.find((f) => f.displayPath === "src/removed.ts")?.exists,
      false,
    );
  });

  it("supports --file, --suggest, and --config", async () => {
    const res = await runCli(
      [
        "--log-dir",
        logDir,
        "--file",
        "src/app.ts",
        "--suggest",
        "--config",
        path.join(tmpRoot, "weights.json"),
        "--no-color",
      ],
      repoDir,
    );
    assert.equal(res.exitCode, 0);
    assert.ok(res.stdout.includes("src/app.ts"));
    assert.ok(res.stdout.includes("Split large file (451 lines)"));
    assert.ok(res.stdout.includes("50"));
  });

  it("supports repeatable --ignore flags", async () => {
    const res = await runCli(
      ["--log-dir", logDir, "--include-deleted", "--ignore", "removed.ts", "--json"],
      repoDir,
    );
    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.stdout) as {
      files: Array<{ displayPath: string }>;
      summary: { filesSkippedIgnored: number };
    };
    assert.deepEqual(
      parsed.files.map((f) => f.displayPath),
      ["src/app.ts"],
    );
    assert.equal(parsed.summary.filesSkippedIgnored, 1);
  });

  it("returns exit code 1 on unknown flags or missing --file", async () => {
    const badFlag = await runCli(["--does-not-exist"], repoDir);
    assert.equal(badFlag.exitCode, 1);

    const missingFile = await runCli(
      ["--log-dir", logDir, "--file", "src/nope.ts"],
      repoDir,
    );
    assert.equal(missingFile.exitCode, 1);
  });
});
