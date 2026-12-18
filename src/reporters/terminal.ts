import path from "node:path";
import type {
  AnalysisResult,
  FileFrictionReport,
  SignalKey,
} from "../types.js";
import { createStyler, stripAnsi, type Styler } from "./ansi.js";
import {
  formatCompactNumber,
  formatDate,
  formatDateTime,
  padLeft,
  padRight,
  scoreBar,
  truncateEnd,
  truncateMiddle,
} from "./format.js";

export interface TerminalRenderOptions {
  color: boolean;
  top?: number;
  suggest?: boolean;
  maxDirectories?: number;
}

function colorizeScore(score: number, text: string, s: Styler): string {
  if (score >= 70) return s.red(s.bold(text));
  if (score >= 40) return s.yellow(text);
  if (score >= 15) return s.cyan(text);
  return s.green(text);
}

function colorizeReason(signal: SignalKey, label: string, s: Styler): string {
  switch (signal) {
    case "corrections":
      return s.red(label);
    case "retryLoops":
      return s.yellow(label);
    case "revertChurn":
      return s.magenta(label);
    case "repeatedReads":
      return s.cyan(label);
    case "tokenVolume":
      return s.gray(label);
  }
}

interface ColumnDef {
  header: string;
  align: "left" | "right";
}

function renderTable(
  columns: ColumnDef[],
  rows: string[][],
  s: Styler,
): string[] {
  const widths = columns.map((col, idx) => {
    let max = stripAnsi(col.header).length;
    for (const row of rows) {
      const len = stripAnsi(row[idx] ?? "").length;
      if (len > max) max = len;
    }
    return max;
  });

  const formatRow = (cells: string[], transform?: (c: string) => string): string =>
    cells
      .map((cell, idx) => {
        const padded =
          columns[idx].align === "right"
            ? padLeft(cell, widths[idx])
            : padRight(cell, widths[idx]);
        return transform ? transform(padded) : padded;
      })
      .join("  ");

  const lines: string[] = [];
  lines.push(formatRow(columns.map((c) => c.header), (h) => s.bold(h)));
  lines.push(s.gray(widths.map((w) => "─".repeat(w)).join("  ")));
  for (const row of rows) {
    lines.push(formatRow(row));
  }
  return lines;
}

export function renderSummaryReport(
  result: AnalysisResult,
  options: TerminalRenderOptions,
): string {
  const s = createStyler(options.color);
  const top = options.top ?? 15;
  const maxDirs = options.maxDirectories ?? 5;
  const { summary, files, directories } = result;
  const out: string[] = [];

  const scopeLabel = summary.allRepos
    ? "all repos"
    : summary.repoRoot
      ? path.basename(summary.repoRoot)
      : "current workspace";
  const windowLabel = summary.days > 0 ? `last ${summary.days}d` : "all time";

  out.push(
    `${s.bold("agent-friction")} ${s.dim("·")} ${s.cyan(scopeLabel)} ${s.dim(`(${windowLabel})`)}`,
  );

  const agentSummary = Object.entries(summary.agents)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `${name}: ${count}`)
    .join(", ");

  const dateText =
    summary.dateRange.start && summary.dateRange.end
      ? `${formatDate(summary.dateRange.start)} → ${formatDate(summary.dateRange.end)}`
      : "n/a";

  out.push(
    s.dim(
      `Sessions: ${summary.sessionsMatched}/${summary.sessionsScanned} matched` +
        (agentSummary ? ` (${agentSummary})` : "") +
        ` · Range: ${dateText} · Churn: ${summary.totalChurn} (${summary.totalRetryLoops} retries, ${summary.totalRevertChurn} reverts, ${summary.totalCorrections} fixes) · Est. tokens: ${formatCompactNumber(summary.totalEstimatedTokens)}`,
    ),
  );

  const notes: string[] = [];
  if (summary.filesSkippedDeleted > 0) {
    notes.push(`${summary.filesSkippedDeleted} deleted file(s) hidden (pass --include-deleted)`);
  }
  if (summary.filesSkippedIgnored > 0) {
    notes.push(`${summary.filesSkippedIgnored} ignored file(s) excluded`);
  }
  if (summary.malformedLinesSkipped > 0) {
    notes.push(`${summary.malformedLinesSkipped} malformed JSONL line(s) skipped`);
  }
  if (notes.length > 0) {
    out.push(s.gray(notes.join(" · ")));
  }

  out.push("");

  if (summary.sessionsMatched === 0) {
    out.push(s.yellow("No matching coding-agent sessions found."));
    out.push(
      s.dim(
        "Try widening the window (--days 90), scanning all projects (--all-repos), or pointing to a log folder (--log-dir <path>).",
      ),
    );
    return out.join("\n");
  }

  if (files.length === 0) {
    out.push(s.yellow("Sessions were found, but no existing repository files had recorded friction."));
    if (summary.filesSkippedDeleted > 0) {
      out.push(s.dim("Pass --include-deleted to inspect files that no longer exist on disk."));
    }
    return out.join("\n");
  }

  const displayed = files.slice(0, top);
  const columns: ColumnDef[] = [
    { header: "#", align: "right" },
    { header: "Score", align: "left" },
    { header: "File", align: "left" },
    { header: "Re-read", align: "right" },
    { header: "Retry", align: "right" },
    { header: "Churn", align: "right" },
    { header: "Fixes", align: "right" },
    { header: "Tokens", align: "right" },
    { header: "Primary reason", align: "left" },
  ];

  const rows = displayed.map((file, idx) => {
    const scoreNum = padLeft(String(file.score), 3);
    const bar = scoreBar(file.score, 6);
    const scoreCell = colorizeScore(file.score, `${scoreNum} ${bar}`, s);
    const fileLabel = truncateMiddle(file.displayPath, 42) + (file.exists ? "" : " *");
    const fmtCount = (n: number): string => (n === 0 ? s.gray("0") : String(n));

    return [
      s.gray(String(idx + 1)),
      scoreCell,
      file.exists ? fileLabel : s.dim(fileLabel),
      fmtCount(file.signals.repeatedReads),
      fmtCount(file.signals.retryLoops),
      fmtCount(file.signals.revertChurn),
      fmtCount(file.signals.corrections),
      s.dim(formatCompactNumber(file.signals.estimatedTokens)),
      colorizeReason(file.primarySignal, file.primaryReason, s),
    ];
  });

  out.push(...renderTable(columns, rows, s));

  if (displayed.some((f) => !f.exists)) {
    out.push(s.gray("* file no longer exists on disk"));
  }
  if (files.length > displayed.length) {
    out.push(s.gray(`Showing top ${displayed.length} of ${files.length} files.`));
  }

  if (directories.length > 0) {
    out.push("");
    out.push(s.bold("Hotspot directories"));
    const dirCols: ColumnDef[] = [
      { header: "Directory", align: "left" },
      { header: "Files", align: "right" },
      { header: "Avg", align: "right" },
      { header: "Max", align: "right" },
      { header: "Churn", align: "right" },
      { header: "Top file", align: "left" },
    ];
    const dirRows = directories.slice(0, maxDirs).map((d) => [
      s.cyan(truncateMiddle(d.directory, 32)),
      String(d.fileCount),
      colorizeScore(d.avgScore, String(d.avgScore), s),
      colorizeScore(d.maxScore, String(d.maxScore), s),
      String(d.totalChurn),
      s.dim(truncateMiddle(d.topFile, 38)),
    ]);
    out.push(...renderTable(dirCols, dirRows, s));
  }

  if (options.suggest) {
    const suggestTargets = displayed
      .filter((f) => f.score > 0 && f.suggestions.length > 0)
      .slice(0, 5);
    if (suggestTargets.length > 0) {
      out.push("");
      out.push(s.bold("Suggestions"));
      for (const file of suggestTargets) {
        out.push(
          `  ${colorizeScore(file.score, `[${file.score}]`, s)} ${s.bold(file.displayPath)}`,
        );
        for (const hint of file.suggestions) {
          out.push(`    ${s.gray("•")} ${hint}`);
        }
      }
    }
  }

  return out.join("\n");
}

const SIGNAL_META: Array<{ key: SignalKey; label: string; count: (f: FileFrictionReport) => string }> = [
  { key: "repeatedReads", label: "Repeated re-reads", count: (f) => `${f.signals.repeatedReads} (${f.signals.totalReads} total)` },
  { key: "retryLoops", label: "Edit → fail → re-edit loops", count: (f) => String(f.signals.retryLoops) },
  { key: "revertChurn", label: "Revert / undo churn", count: (f) => String(f.signals.revertChurn) },
  { key: "corrections", label: "Human corrections / interrupts", count: (f) => String(f.signals.corrections) },
  { key: "tokenVolume", label: "Read/edit token volume (log)", count: (f) => `~${formatCompactNumber(f.signals.estimatedTokens)} (${formatCompactNumber(f.signals.chars)} chars)` },
];

export function renderFileDetailReport(
  file: FileFrictionReport,
  result: AnalysisResult,
  options: { color: boolean; suggest?: boolean },
): string {
  const s = createStyler(options.color);
  const out: string[] = [];

  const statusBadge = file.exists ? "" : ` ${s.red("[deleted]")}`;
  out.push(`${s.bold(file.displayPath)}${statusBadge}`);
  out.push(
    `Score: ${colorizeScore(file.score, `${file.score}/100 ${scoreBar(file.score, 10)}`, s)} ${s.dim(`(raw ${file.rawScore})`)} · Primary: ${colorizeReason(file.primarySignal, file.primaryReason, s)}`,
  );

  const metaParts = [
    `Sessions: ${file.sessionCount}`,
    `Agents: ${file.agents.join(", ") || "none"}`,
    `Reads: ${file.signals.totalReads}`,
    `Edits: ${file.signals.totalEdits}`,
  ];
  if (file.lineCount !== undefined) {
    metaParts.push(`Lines: ${file.lineCount}`);
  }
  if (file.firstSeen || file.lastSeen) {
    metaParts.push(`Seen: ${formatDate(file.firstSeen)} → ${formatDate(file.lastSeen)}`);
  }
  out.push(s.dim(metaParts.join(" · ")));
  out.push("");

  out.push(s.bold("Signal breakdown"));
  const sigCols: ColumnDef[] = [
    { header: "Signal", align: "left" },
    { header: "Value", align: "right" },
    { header: "Weight", align: "right" },
    { header: "Points", align: "right" },
    { header: "Share", align: "right" },
  ];
  const sigRows = SIGNAL_META.map((m) => {
    const pts = file.contributions[m.key];
    const share = file.rawScore > 0 ? Math.round((pts / file.rawScore) * 100) : 0;
    return [
      m.label,
      m.count(file),
      s.dim(String(result.weights[m.key])),
      pts > 0 ? String(pts) : s.gray("0"),
      share > 0 ? `${share}%` : s.gray("0%"),
    ];
  });
  out.push(...renderTable(sigCols, sigRows, s));

  out.push("");
  out.push(s.bold("Matching sessions"));
  const sessCols: ColumnDef[] = [
    { header: "Timestamp", align: "left" },
    { header: "Agent", align: "left" },
    { header: "Session", align: "left" },
    { header: "Read", align: "right" },
    { header: "Edit", align: "right" },
    { header: "Retry", align: "right" },
    { header: "Churn", align: "right" },
    { header: "Fixes", align: "right" },
    { header: "Tokens", align: "right" },
  ];
  const sessRows = file.sessions.map((sess) => [
    s.dim(formatDateTime(sess.timestamp)),
    s.cyan(sess.agent),
    truncateEnd(sess.sessionId, 20),
    `${sess.signals.totalReads}${sess.signals.repeatedReads > 0 ? `(+${sess.signals.repeatedReads})` : ""}`,
    String(sess.signals.totalEdits),
    String(sess.signals.retryLoops),
    String(sess.signals.revertChurn),
    String(sess.signals.corrections),
    s.dim(formatCompactNumber(sess.signals.estimatedTokens)),
  ]);
  out.push(...renderTable(sessCols, sessRows, s));

  const snippetLines: string[] = [];
  for (const sess of file.sessions) {
    for (const snippet of sess.correctionSnippets) {
      snippetLines.push(`  ${s.gray("•")} ${s.dim(truncateEnd(sess.sessionId, 16))}: "${snippet}"`);
    }
  }
  if (snippetLines.length > 0) {
    out.push("");
    out.push(s.bold("Captured corrections / interruptions"));
    out.push(...snippetLines);
  }

  if (options.suggest && file.suggestions.length > 0) {
    out.push("");
    out.push(s.bold("Suggestions"));
    for (const hint of file.suggestions) {
      out.push(`  ${s.gray("•")} ${hint}`);
    }
  }

  return out.join("\n");
}
