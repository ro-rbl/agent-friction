import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverSessions } from "../src/adapters/index.js";
import { analyzeSessions } from "../src/analyzer/index.js";
import { stripAnsi } from "../src/reporters/ansi.js";
import { renderJsonSummary } from "../src/reporters/json.js";
import {
  renderFileDetailReport,
  renderSummaryReport,
} from "../src/reporters/terminal.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(here, "fixtures");
const FIXED_NOW = Date.parse("2026-12-17T00:00:00.000Z");

describe("reporters", () => {
  it("renders summary table, hotspot directories, suggestions, and file detail", async () => {
    const discovery = await discoverSessions({ logDirs: [fixturesDir] });
    const result = analyzeSessions(discovery.sessions, {
      repoRoot: "/Users/dev/my-app",
      days: 30,
      now: FIXED_NOW,
      includeDeleted: true,
      includeSuggestions: true,
    });

    const colored = renderSummaryReport(result, { color: true, suggest: true });
    assert.ok(colored.includes("\x1B["), "expected ANSI escape codes when color=true");

    const plain = stripAnsi(colored);
    assert.ok(plain.includes("agent-friction"));
    assert.ok(plain.includes("src/auth/session.ts"));
    assert.ok(plain.includes("src/billing/invoice.ts"));
    assert.ok(plain.includes("Hotspot directories"));
    assert.ok(plain.includes("Suggestions"));
    assert.ok(plain.includes("minimal friction"));
    assert.ok(plain.includes("malformed JSONL line(s) skipped"));
    const suggestionsSection = plain.slice(plain.indexOf("Suggestions"));
    assert.equal(suggestionsSection.includes("src/utils/format.ts"), false);

    const detail = renderFileDetailReport(result.files[0], result, {
      color: false,
      suggest: true,
    });
    assert.ok(detail.includes("Signal breakdown"));
    assert.ok(detail.includes("Matching sessions"));
    assert.ok(detail.includes("Captured corrections / interruptions"));

    const json = JSON.parse(renderJsonSummary(result)) as {
      summary: { sessionsMatched: number };
      files: unknown[];
      directories: unknown[];
    };
    assert.equal(json.summary.sessionsMatched, 2);
    assert.equal(json.files.length, 4);
    assert.ok(json.directories.length >= 2);
  });

  it("renders a helpful empty state when no sessions match", () => {
    const empty = analyzeSessions([], { repoRoot: "/Users/dev/empty", days: 30 });
    const out = renderSummaryReport(empty, { color: false });
    assert.ok(out.includes("No matching coding-agent sessions found."));
  });
});
