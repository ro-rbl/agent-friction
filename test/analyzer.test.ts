import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverSessions } from "../src/adapters/index.js";
import {
  analyzeSessions,
  computeFrictionScore,
  DEFAULT_WEIGHTS,
  isCorrectionMessage,
} from "../src/analyzer/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(here, "fixtures");
const FIXED_NOW = Date.parse("2026-12-17T00:00:00.000Z");

describe("isCorrectionMessage", () => {
  it("detects explicit corrections and interrupts while ignoring benign phrases", () => {
    assert.equal(isCorrectionMessage("no, stop doing that"), true);
    assert.equal(isCorrectionMessage("Wait, undo that change"), true);
    assert.equal(isCorrectionMessage("Actually that's wrong, revert it"), true);
    assert.equal(isCorrectionMessage("Please revert the config"), true);
    assert.equal(isCorrectionMessage("[Request interrupted by user]", true), true);

    assert.equal(isCorrectionMessage("no problem, looks great!"), false);
    assert.equal(isCorrectionMessage("no worries, thanks"), false);
    assert.equal(isCorrectionMessage("I know another approach for later"), false);
    assert.equal(isCorrectionMessage("Great, now update the README"), false);
  });
});

describe("analyzeSessions", () => {
  it("computes all friction signals across Claude Code and Codex for a target repo", async () => {
    const discovery = await discoverSessions({ logDirs: [fixturesDir] });
    const result = analyzeSessions(discovery.sessions, {
      repoRoot: "/Users/dev/my-app",
      days: 30,
      now: FIXED_NOW,
      includeDeleted: true,
      includeSuggestions: true,
    });

    // session-old (Sept 2026) and rollout-other-repo are excluded.
    assert.equal(result.summary.sessionsScanned, 4);
    assert.equal(result.summary.sessionsMatched, 2);
    assert.equal(result.summary.malformedLinesSkipped, 3);

    const byPath = new Map(result.files.map((f) => [f.displayPath, f]));

    const sessionFile = byPath.get("src/auth/session.ts");
    assert.ok(sessionFile, "expected src/auth/session.ts");
    assert.equal(sessionFile.signals.totalReads, 3);
    assert.equal(sessionFile.signals.repeatedReads, 2);
    assert.equal(sessionFile.signals.totalEdits, 3);
    assert.equal(sessionFile.signals.retryLoops, 1);
    // Edit 2 rewrites line written by Edit 1 (+1); Edit 3 restores original TTL=3600 (+2).
    assert.equal(sessionFile.signals.revertChurn, 3);
    assert.equal(sessionFile.signals.corrections, 1);
    assert.ok(sessionFile.signals.estimatedTokens > 0);
    assert.ok(sessionFile.score > 0 && sessionFile.score <= 100);
    assert.ok(sessionFile.suggestions.length > 0);

    const invoiceFile = byPath.get("src/billing/invoice.ts");
    assert.ok(invoiceFile, "expected src/billing/invoice.ts");
    assert.equal(invoiceFile.signals.totalReads, 2);
    assert.equal(invoiceFile.signals.repeatedReads, 1);
    assert.equal(invoiceFile.signals.retryLoops, 1);
    assert.equal(invoiceFile.signals.revertChurn, 3);
    // "wrong formula, undo that" + turn_aborted interrupt = 2 corrections.
    assert.equal(invoiceFile.signals.corrections, 2);
    assert.equal(invoiceFile.primaryReason, "frequent corrections");

    const deletedFile = byPath.get("src/auth/deleted.ts");
    assert.ok(deletedFile, "expected src/auth/deleted.ts");
    assert.equal(deletedFile.exists, false);
    assert.equal(deletedFile.signals.corrections, 1);

    const formatFile = byPath.get("src/utils/format.ts");
    assert.ok(formatFile, "expected src/utils/format.ts");
    // "no problem, looks great!" must NOT trigger a correction.
    assert.equal(formatFile.signals.corrections, 0);

    // Hotspot directories rollup includes src/auth and src/billing.
    const dirs = result.directories.map((d) => d.directory);
    assert.ok(dirs.includes("src/auth"));
    assert.ok(dirs.includes("src/billing"));
  });

  it("excludes deleted files by default", async () => {
    const discovery = await discoverSessions({ logDirs: [fixturesDir] });
    const result = analyzeSessions(discovery.sessions, {
      repoRoot: "/Users/dev/my-app",
      days: 30,
      now: FIXED_NOW,
      includeDeleted: false,
    });

    assert.equal(result.files.length, 0);
    assert.equal(result.summary.filesSkippedDeleted, 4);
  });

  it("respects --all-repos and --days", async () => {
    const discovery = await discoverSessions({ logDirs: [fixturesDir] });
    const allRecent = analyzeSessions(discovery.sessions, {
      allRepos: true,
      days: 30,
      now: FIXED_NOW,
      includeDeleted: true,
    });
    assert.equal(allRecent.summary.sessionsMatched, 3);
    assert.ok(
      allRecent.files.some((f) => f.displayPath === "other-service/src/worker.ts"),
    );

    const allTime = analyzeSessions(discovery.sessions, {
      allRepos: true,
      days: 0,
      now: FIXED_NOW,
      includeDeleted: true,
    });
    assert.equal(allTime.summary.sessionsMatched, 4);
    assert.ok(allTime.files.some((f) => f.displayPath === "my-app/src/legacy.ts"));
  });

  it("supports custom signal weights and normalizes monotonically to 0-100", () => {
    const baseSignals = {
      totalReads: 6,
      totalEdits: 1,
      repeatedReads: 5,
      retryLoops: 1,
      revertChurn: 0,
      corrections: 0,
      chars: 4000,
      estimatedTokens: 1000,
    };

    const defaultScore = computeFrictionScore(baseSignals, DEFAULT_WEIGHTS);
    const retryHeavy = computeFrictionScore(baseSignals, {
      ...DEFAULT_WEIGHTS,
      repeatedReads: 1,
      retryLoops: 100,
    });

    assert.equal(defaultScore.primaryReason, "repeated re-reads");
    assert.equal(retryHeavy.primaryReason, "high retry loop");
    assert.ok(defaultScore.score >= 0 && defaultScore.score <= 100);
    assert.ok(retryHeavy.score >= 0 && retryHeavy.score <= 100);
  });

  it("excludes files matching ignore globs (basename and path patterns)", async () => {
    const discovery = await discoverSessions({ logDirs: [fixturesDir] });
    const result = analyzeSessions(discovery.sessions, {
      repoRoot: "/Users/dev/my-app",
      days: 30,
      now: FIXED_NOW,
      includeDeleted: true,
      ignore: ["format.ts", "src/auth/*"],
    });

    assert.deepEqual(
      result.files.map((f) => f.displayPath),
      ["src/billing/invoice.ts"],
    );
    assert.equal(result.summary.filesSkippedIgnored, 3);
  });
});
