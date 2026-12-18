import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DiscoveredSession } from "../adapters/index.js";
import type {
  AnalysisResult,
  AnalysisSummary,
  AnalyzeOptions,
  DirectoryHotspot,
  FileFrictionReport,
  FileSignals,
  SessionFileDetail,
} from "../types.js";
import { computeFrictionScore, resolveWeights } from "./scoring.js";
import { extractSessionSignals } from "./signals.js";
import { buildSuggestions } from "./suggestions.js";

export { DEFAULT_WEIGHTS, NORMALIZATION_K, computeFrictionScore, resolveWeights } from "./scoring.js";
export { extractSessionSignals, isCorrectionMessage } from "./signals.js";
export { buildSuggestions } from "./suggestions.js";

const MS_PER_DAY = 86_400_000;
const CASE_INSENSITIVE_FS =
  process.platform === "darwin" || process.platform === "win32";

function canonicalizePath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function comparablePath(inputPath: string): string {
  const normalized = path.normalize(inputPath).replace(/[\\/]+$/, "") || path.sep;
  return CASE_INSENSITIVE_FS ? normalized.toLowerCase() : normalized;
}

function isSameOrInside(child: string, parent: string): boolean {
  const c = comparablePath(child);
  const p = comparablePath(parent);
  if (c === p) return true;
  const sep = p.endsWith(path.sep) ? "" : path.sep;
  return c.startsWith(`${p}${sep}`);
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function compileIgnorePattern(rawPattern: string): {
  regex: RegExp;
  basenameOnly: boolean;
} | null {
  const normalized = rawPattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized) return null;
  const anchored = normalized.startsWith("/");
  const pattern = anchored ? normalized.slice(1) : normalized;
  const basenameOnly = !anchored && !pattern.includes("/");

  let re = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }

  return {
    regex: new RegExp(`^${re}$`, CASE_INSENSITIVE_FS ? "i" : ""),
    basenameOnly,
  };
}

function createIgnoreMatcher(patterns?: string[]): (displayPath: string) => boolean {
  if (!patterns || patterns.length === 0) {
    return () => false;
  }
  const compiled = patterns
    .map(compileIgnorePattern)
    .filter((p): p is { regex: RegExp; basenameOnly: boolean } => p !== null);
  if (compiled.length === 0) {
    return () => false;
  }
  return (displayPath: string) => {
    const base = path.posix.basename(displayPath);
    for (const { regex, basenameOnly } of compiled) {
      if (regex.test(basenameOnly ? base : displayPath)) {
        return true;
      }
    }
    return false;
  };
}

function shortenHome(p: string): string {
  const home = os.homedir();
  if (isSameOrInside(p, home)) {
    const rel = toPosixPath(path.relative(home, p));
    return rel ? `~/${rel}` : "~";
  }
  return toPosixPath(p);
}

function countLinesSafe(filePath: string): number | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
      return undefined;
    }
    const content = fs.readFileSync(filePath, "utf8");
    if (content.length === 0) return 0;
    return content.split(/\r?\n/).length;
  } catch {
    return undefined;
  }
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

interface AggregateFile {
  key: string;
  absolutePath: string;
  displayPath: string;
  signals: FileSignals;
  agents: Set<string>;
  firstSeen?: number;
  lastSeen?: number;
  sessions: SessionFileDetail[];
}

export function analyzeSessions(
  discovered: DiscoveredSession[],
  options: AnalyzeOptions = {},
): AnalysisResult {
  const days = options.days ?? 30;
  const now = options.now ?? Date.now();
  const cutoff = days > 0 ? now - days * MS_PER_DAY : 0;
  const allRepos = Boolean(options.allRepos);
  const includeDeleted = Boolean(options.includeDeleted);
  const includeSuggestions = Boolean(options.includeSuggestions);
  const isIgnored = createIgnoreMatcher(options.ignore);
  const weights = resolveWeights(options.weights);

  const canonicalRepoRoot =
    !allRepos && options.repoRoot ? canonicalizePath(options.repoRoot) : undefined;

  const aggregates = new Map<string, AggregateFile>();
  const agentCounts: Record<string, number> = {};

  let sessionsMatched = 0;
  let malformedLinesSkipped = 0;
  let dateStart: number | undefined;
  let dateEnd: number | undefined;

  for (const { session, fileMtimeMs } of discovered) {
    malformedLinesSkipped += session.malformedLines;

    const sessionTimestamp = session.endedAt ?? session.startedAt ?? fileMtimeMs;
    if (cutoff > 0 && sessionTimestamp > 0 && sessionTimestamp < cutoff) {
      continue;
    }

    const canonicalWorkspace = session.workspacePath
      ? canonicalizePath(session.workspacePath)
      : undefined;

    if (canonicalRepoRoot) {
      if (canonicalWorkspace) {
        const matches =
          isSameOrInside(canonicalWorkspace, canonicalRepoRoot) ||
          isSameOrInside(canonicalRepoRoot, canonicalWorkspace);
        if (!matches) {
          continue;
        }
      } else {
        // Without a workspace path, only keep the session if at least one event
        // references an absolute path inside the repo root (checked below).
        const hasMatchingFile = session.events.some(
          (ev) =>
            (ev.type === "read" || ev.type === "edit") &&
            path.isAbsolute(ev.filePath) &&
            isSameOrInside(canonicalizePath(ev.filePath), canonicalRepoRoot),
        );
        if (!hasMatchingFile) {
          continue;
        }
      }
    }

    sessionsMatched += 1;
    agentCounts[session.agent] = (agentCounts[session.agent] ?? 0) + 1;

    const sStart = session.startedAt ?? sessionTimestamp;
    const sEnd = session.endedAt ?? sessionTimestamp;
    if (sStart > 0 && (dateStart === undefined || sStart < dateStart)) {
      dateStart = sStart;
    }
    if (sEnd > 0 && (dateEnd === undefined || sEnd > dateEnd)) {
      dateEnd = sEnd;
    }

    const resolveFileKey = (rawPath: string): string | null => {
      const trimmed = rawPath.trim();
      if (!trimmed) return null;

      let abs: string;
      if (path.isAbsolute(trimmed)) {
        abs = canonicalizePath(trimmed);
      } else if (canonicalWorkspace) {
        abs = canonicalizePath(path.resolve(canonicalWorkspace, trimmed));
      } else if (canonicalRepoRoot) {
        abs = canonicalizePath(path.resolve(canonicalRepoRoot, trimmed));
      } else {
        return null;
      }

      if (canonicalRepoRoot && !isSameOrInside(abs, canonicalRepoRoot)) {
        return null;
      }

      // Skip the repo root directory itself if an event references `.`.
      if (canonicalRepoRoot && comparablePath(abs) === comparablePath(canonicalRepoRoot)) {
        return null;
      }

      return comparablePath(abs) + "\0" + abs;
    };

    const extracted = extractSessionSignals(session.events, resolveFileKey);

    for (const [compoundKey, state] of extracted.files.entries()) {
      const splitIdx = compoundKey.indexOf("\0");
      const mapKey = compoundKey.slice(0, splitIdx);
      const absPath = compoundKey.slice(splitIdx + 1);

      let displayPath: string;
      if (canonicalRepoRoot) {
        displayPath = toPosixPath(path.relative(canonicalRepoRoot, absPath));
      } else if (canonicalWorkspace && isSameOrInside(absPath, canonicalWorkspace)) {
        const repoName = path.basename(canonicalWorkspace);
        const rel = toPosixPath(path.relative(canonicalWorkspace, absPath));
        displayPath = rel ? `${repoName}/${rel}` : repoName;
      } else {
        displayPath = shortenHome(absPath);
      }

      let agg = aggregates.get(mapKey);
      if (!agg) {
        agg = {
          key: mapKey,
          absolutePath: absPath,
          displayPath,
          signals: emptySignals(),
          agents: new Set<string>(),
          firstSeen: state.firstSeen,
          lastSeen: state.lastSeen,
          sessions: [],
        };
        aggregates.set(mapKey, agg);
      }

      agg.signals.totalReads += state.signals.totalReads;
      agg.signals.totalEdits += state.signals.totalEdits;
      agg.signals.repeatedReads += state.signals.repeatedReads;
      agg.signals.retryLoops += state.signals.retryLoops;
      agg.signals.revertChurn += state.signals.revertChurn;
      agg.signals.corrections += state.signals.corrections;
      agg.signals.chars += state.signals.chars;
      agg.agents.add(session.agent);

      if (state.firstSeen !== undefined) {
        if (agg.firstSeen === undefined || state.firstSeen < agg.firstSeen) {
          agg.firstSeen = state.firstSeen;
        }
      }
      if (state.lastSeen !== undefined) {
        if (agg.lastSeen === undefined || state.lastSeen > agg.lastSeen) {
          agg.lastSeen = state.lastSeen;
        }
      }

      agg.sessions.push({
        sessionId: session.id,
        agent: session.agent,
        sourceFile: session.sourceFile,
        workspacePath: session.workspacePath,
        timestamp: state.lastSeen ?? state.firstSeen ?? sessionTimestamp,
        signals: state.signals,
        correctionSnippets: state.correctionSnippets,
      });
    }
  }

  let filesSkippedDeleted = 0;
  let filesSkippedIgnored = 0;
  const files: FileFrictionReport[] = [];

  for (const agg of aggregates.values()) {
    const exists = fs.existsSync(agg.absolutePath);
    if (!exists && !includeDeleted) {
      filesSkippedDeleted += 1;
      continue;
    }
    if (isIgnored(agg.displayPath)) {
      filesSkippedIgnored += 1;
      continue;
    }

    agg.signals.estimatedTokens = Math.ceil(agg.signals.chars / 4);
    const outcome = computeFrictionScore(agg.signals, weights);
    const directory = path.posix.dirname(agg.displayPath);
    const lineCount =
      exists && includeSuggestions ? countLinesSafe(agg.absolutePath) : undefined;

    agg.sessions.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));

    const suggestions = includeSuggestions
      ? buildSuggestions({
          displayPath: agg.displayPath,
          signals: agg.signals,
          lineCount,
        })
      : [];

    files.push({
      displayPath: agg.displayPath,
      absolutePath: agg.absolutePath,
      directory,
      exists,
      lineCount,
      score: outcome.score,
      rawScore: outcome.rawScore,
      primaryReason: outcome.primaryReason,
      primarySignal: outcome.primarySignal,
      signals: agg.signals,
      contributions: outcome.contributions,
      sessionCount: agg.sessions.length,
      agents: Array.from(agg.agents).sort(),
      firstSeen: agg.firstSeen,
      lastSeen: agg.lastSeen,
      sessions: agg.sessions,
      suggestions,
    });
  }

  files.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.rawScore !== a.rawScore) return b.rawScore - a.rawScore;
    return a.displayPath.localeCompare(b.displayPath);
  });

  // Directory rollup
  const dirMap = new Map<
    string,
    {
      fileCount: number;
      totalRawScore: number;
      scoreSum: number;
      maxScore: number;
      totalChurn: number;
      topFile: string;
      topFileScore: number;
    }
  >();

  let totalReads = 0;
  let totalEdits = 0;
  let totalRetryLoops = 0;
  let totalRevertChurn = 0;
  let totalCorrections = 0;
  let totalEstimatedTokens = 0;

  for (const file of files) {
    totalReads += file.signals.totalReads;
    totalEdits += file.signals.totalEdits;
    totalRetryLoops += file.signals.retryLoops;
    totalRevertChurn += file.signals.revertChurn;
    totalCorrections += file.signals.corrections;
    totalEstimatedTokens += file.signals.estimatedTokens;

    const fileChurn =
      file.signals.retryLoops + file.signals.revertChurn + file.signals.corrections;
    let entry = dirMap.get(file.directory);
    if (!entry) {
      entry = {
        fileCount: 0,
        totalRawScore: 0,
        scoreSum: 0,
        maxScore: 0,
        totalChurn: 0,
        topFile: file.displayPath,
        topFileScore: file.rawScore,
      };
      dirMap.set(file.directory, entry);
    }
    entry.fileCount += 1;
    entry.totalRawScore += file.rawScore;
    entry.scoreSum += file.score;
    if (file.score > entry.maxScore) entry.maxScore = file.score;
    entry.totalChurn += fileChurn;
    if (file.rawScore > entry.topFileScore) {
      entry.topFileScore = file.rawScore;
      entry.topFile = file.displayPath;
    }
  }

  const directories: DirectoryHotspot[] = Array.from(dirMap.entries())
    .map(([directory, d]) => ({
      directory,
      fileCount: d.fileCount,
      totalRawScore: Math.round(d.totalRawScore * 100) / 100,
      avgScore: Math.round(d.scoreSum / d.fileCount),
      maxScore: d.maxScore,
      totalChurn: d.totalChurn,
      topFile: d.topFile,
    }))
    .sort((a, b) => {
      if (b.totalRawScore !== a.totalRawScore) return b.totalRawScore - a.totalRawScore;
      return a.directory.localeCompare(b.directory);
    });

  const summary: AnalysisSummary = {
    sessionsScanned: discovered.length,
    sessionsMatched,
    filesAnalyzed: files.length,
    filesSkippedDeleted,
    filesSkippedIgnored,
    malformedLinesSkipped,
    totalReads,
    totalEdits,
    totalRetryLoops,
    totalRevertChurn,
    totalCorrections,
    totalChurn: totalRetryLoops + totalRevertChurn + totalCorrections,
    totalEstimatedTokens,
    dateRange: {
      start: dateStart,
      end: dateEnd,
    },
    agents: agentCounts,
    repoRoot: canonicalRepoRoot,
    allRepos,
    days,
  };

  return {
    summary,
    weights,
    files,
    directories,
  };
}
