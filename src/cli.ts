#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { discoverSessions } from "./adapters/index.js";
import { analyzeSessions } from "./analyzer/index.js";
import { shouldUseColor } from "./reporters/ansi.js";
import { renderJsonFileDetail, renderJsonSummary } from "./reporters/json.js";
import {
  renderFileDetailReport,
  renderSummaryReport,
} from "./reporters/terminal.js";
import type { FileFrictionReport, FrictionWeights } from "./types.js";

const MS_PER_DAY = 86_400_000;
const CASE_INSENSITIVE_FS =
  process.platform === "darwin" || process.platform === "win32";

function readVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function detectGitRoot(cwd: string): string {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) return out;
  } catch {
    // Not inside a git repository; fall back to cwd.
  }
  return cwd;
}

interface LoadedConfig {
  weights?: Partial<FrictionWeights>;
  ignore?: string[];
}

function loadConfig(
  configPath: string | undefined,
  repoRoot: string,
): LoadedConfig {
  const target = configPath
    ? path.resolve(configPath)
    : path.join(repoRoot, ".agent-friction.json");

  if (!fs.existsSync(target)) {
    if (configPath) {
      throw new Error(`Config file not found: ${configPath}`);
    }
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch (err) {
    throw new Error(
      `Failed to parse config file ${target}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config file ${target} must contain a JSON object.`);
  }

  const obj = parsed as Record<string, unknown>;
  const hasExplicitKeys = "weights" in obj || "ignore" in obj;
  const rawWeights = "weights" in obj ? obj.weights : hasExplicitKeys ? undefined : obj;
  if (
    rawWeights !== undefined &&
    (rawWeights === null || typeof rawWeights !== "object" || Array.isArray(rawWeights))
  ) {
    throw new Error(`Config file ${target} "weights" field must be a JSON object.`);
  }

  let ignore: string[] | undefined;
  if ("ignore" in obj && obj.ignore !== undefined) {
    if (!Array.isArray(obj.ignore) || !obj.ignore.every((v) => typeof v === "string")) {
      throw new Error(`Config file ${target} "ignore" field must be an array of strings.`);
    }
    ignore = obj.ignore;
  }

  return {
    weights: rawWeights as Partial<FrictionWeights> | undefined,
    ignore,
  };
}

function normalizeForMatch(p: string): string {
  const posix = p.split(path.sep).join("/").replace(/^\.\//, "");
  return CASE_INSENSITIVE_FS ? posix.toLowerCase() : posix;
}

function findMatchingFile(
  files: FileFrictionReport[],
  query: string,
  cwd: string,
): FileFrictionReport | undefined {
  const normQuery = normalizeForMatch(query);
  const absQuery = normalizeForMatch(path.resolve(cwd, query));

  // 1. Exact displayPath or absolutePath match.
  const exact = files.find(
    (f) =>
      normalizeForMatch(f.displayPath) === normQuery ||
      normalizeForMatch(f.absolutePath) === absQuery,
  );
  if (exact) return exact;

  // 2. Suffix match on path boundary (e.g. `auth.ts` or `src/auth.ts` under --all-repos).
  const suffixMatches = files.filter((f) => {
    const dp = normalizeForMatch(f.displayPath);
    return dp.endsWith(`/${normQuery}`);
  });
  if (suffixMatches.length === 1) {
    return suffixMatches[0];
  }
  return undefined;
}

function helpText(): string {
  return `agent-friction — rank which files confuse AI coding agents the most

Usage:
  agent-friction [options]

Options:
  --file <path>       Show a detailed breakdown for a single file
  --days <n>          Only include sessions from the last N days (default: 30, 0 = all)
  --all-repos         Scan across all projects instead of only the current git repo
  --log-dir <path>    Scan a custom directory of .jsonl logs (repeatable)
  --top <n>           Number of files to display in the table (default: 15)
  --suggest           Show concrete, rule-based hints for top files
  --include-deleted   Include files that no longer exist on disk
  --ignore <glob>     Exclude matching files (repeatable; bare names match anywhere)
  --json              Output machine-readable JSON
  --config <path>     Path to JSON config file with custom signal weights
  --no-color          Disable ANSI terminal colors
  -h, --help          Show this help message
  -v, --version       Show version number

Examples:
  npx agent-friction
  npx agent-friction --days 14 --suggest
  npx agent-friction --file src/auth/session.ts
  npx agent-friction --all-repos --json

Privacy:
  100% local. Reads ~/.claude/projects and ~/.codex/sessions (or --log-dir)
  using deterministic heuristics. No API keys, LLM calls, or network requests.
`;
}

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function runCli(
  argv: string[],
  cwd = process.cwd(),
): Promise<CliResult> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        file: { type: "string" },
        days: { type: "string" },
        top: { type: "string" },
        "log-dir": { type: "string", multiple: true },
        ignore: { type: "string", multiple: true },
        "all-repos": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        suggest: { type: "boolean", default: false },
        "include-deleted": { type: "boolean", default: false },
        config: { type: "string" },
        "no-color": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (err) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Error: ${err instanceof Error ? err.message : String(err)}\nRun "agent-friction --help" for usage.`,
    };
  }

  const values = parsed.values;

  if (values.help) {
    return { exitCode: 0, stdout: helpText(), stderr: "" };
  }
  if (values.version) {
    return { exitCode: 0, stdout: readVersion(), stderr: "" };
  }

  const daysRaw = values.days as string | undefined;
  let days = 30;
  if (daysRaw !== undefined) {
    const n = Number(daysRaw);
    if (!Number.isFinite(n) || n < 0) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Error: --days must be a non-negative number (got "${daysRaw}").`,
      };
    }
    days = n;
  }

  const topRaw = values.top as string | undefined;
  let top = 15;
  if (topRaw !== undefined) {
    const n = Number.parseInt(topRaw, 10);
    if (!Number.isFinite(n) || n <= 0) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Error: --top must be a positive integer (got "${topRaw}").`,
      };
    }
    top = n;
  }

  const allRepos = Boolean(values["all-repos"]);
  const asJson = Boolean(values.json);
  const suggest = Boolean(values.suggest);
  const includeDeleted = Boolean(values["include-deleted"]);
  const noColor = Boolean(values["no-color"]);
  const fileQuery = values.file as string | undefined;
  const logDirs = ((values["log-dir"] as string[] | undefined) ?? []).map((d) =>
    path.resolve(cwd, d),
  );

  for (const dir of logDirs) {
    if (!fs.existsSync(dir)) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Error: --log-dir does not exist: ${dir}`,
      };
    }
  }

  const repoRoot = allRepos ? undefined : detectGitRoot(cwd);

  let config: LoadedConfig;
  try {
    config = loadConfig(
      values.config as string | undefined,
      repoRoot ?? cwd,
    );
  } catch (err) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const ignore = [
    ...(config.ignore ?? []),
    ...((values.ignore as string[] | undefined) ?? []),
  ];

  const now = Date.now();
  // When scanning default home directories, pre-filter by mtime (with 1-day
  // slack) for speed. When scanning custom --log-dir paths, filter purely by
  // internal session timestamps (falling back to mtime) so copied fixtures work.
  const minMtimeMs =
    logDirs.length === 0 && days > 0 ? now - (days + 1) * MS_PER_DAY : undefined;

  const discovery = await discoverSessions({
    logDirs: logDirs.length > 0 ? logDirs : undefined,
    minMtimeMs,
  });

  const result = analyzeSessions(discovery.sessions, {
    repoRoot,
    allRepos,
    days,
    now,
    includeDeleted,
    includeSuggestions: suggest,
    ignore: ignore.length > 0 ? ignore : undefined,
    weights: config.weights,
  });

  const color = shouldUseColor(noColor || asJson);

  if (fileQuery) {
    const match = findMatchingFile(result.files, fileQuery, cwd);
    if (!match) {
      return {
        exitCode: 1,
        stdout: "",
        stderr:
          `Error: No friction records found for "${fileQuery}"` +
          (includeDeleted ? "." : " (if the file was deleted, try --include-deleted)."),
      };
    }
    const output = asJson
      ? renderJsonFileDetail(match, result)
      : renderFileDetailReport(match, result, { color, suggest });
    return { exitCode: 0, stdout: output, stderr: "" };
  }

  const output = asJson
    ? renderJsonSummary(result)
    : renderSummaryReport(result, { color, top, suggest });
  return { exitCode: 0, stdout: output, stderr: "" };
}

const isDirectExecution = (() => {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  runCli(process.argv.slice(2))
    .then((res) => {
      if (res.stdout) process.stdout.write(`${res.stdout}\n`);
      if (res.stderr) process.stderr.write(`${res.stderr}\n`);
      process.exitCode = res.exitCode;
    })
    .catch((err) => {
      process.stderr.write(
        `Unexpected error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}
