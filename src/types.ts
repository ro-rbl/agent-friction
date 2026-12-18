export interface LineRange {
  start: number;
  end: number;
}

export interface ReadEvent {
  type: "read";
  timestamp?: number;
  filePath: string;
  startLine?: number;
  endLine?: number;
  chars: number;
}

export interface EditEvent {
  type: "edit";
  timestamp?: number;
  filePath: string;
  oldText?: string;
  newText?: string;
  lineRanges?: LineRange[];
  chars: number;
}

export interface CommandEvent {
  type: "command";
  timestamp?: number;
  toolUseId?: string;
  command: string;
  exitCode?: number;
  failed?: boolean;
  outputChars?: number;
}

export interface CommandResultEvent {
  type: "command_result";
  timestamp?: number;
  toolUseId?: string;
  command?: string;
  exitCode?: number;
  failed: boolean;
  outputChars: number;
}

export interface UserMessageEvent {
  type: "user_message";
  timestamp?: number;
  text: string;
  isInterrupt?: boolean;
}

export type AgentEvent =
  | ReadEvent
  | EditEvent
  | CommandEvent
  | CommandResultEvent
  | UserMessageEvent;

export interface NormalizedSession {
  id: string;
  agent: string;
  sourceFile: string;
  workspacePath?: string;
  startedAt?: number;
  endedAt?: number;
  events: AgentEvent[];
  malformedLines: number;
}

export interface FrictionWeights {
  repeatedReads: number;
  retryLoops: number;
  revertChurn: number;
  corrections: number;
  tokenVolume: number;
}

export type SignalKey = keyof FrictionWeights;

export interface FileSignals {
  totalReads: number;
  totalEdits: number;
  repeatedReads: number;
  retryLoops: number;
  revertChurn: number;
  corrections: number;
  chars: number;
  estimatedTokens: number;
}

export interface SignalBreakdown {
  repeatedReads: number;
  retryLoops: number;
  revertChurn: number;
  corrections: number;
  tokenVolume: number;
}

export interface SessionFileDetail {
  sessionId: string;
  agent: string;
  sourceFile: string;
  workspacePath?: string;
  timestamp?: number;
  signals: FileSignals;
  correctionSnippets: string[];
}

export interface FileFrictionReport {
  displayPath: string;
  absolutePath: string;
  directory: string;
  exists: boolean;
  lineCount?: number;
  score: number;
  rawScore: number;
  primaryReason: string;
  primarySignal: SignalKey;
  signals: FileSignals;
  contributions: SignalBreakdown;
  sessionCount: number;
  agents: string[];
  firstSeen?: number;
  lastSeen?: number;
  sessions: SessionFileDetail[];
  suggestions: string[];
}

export interface DirectoryHotspot {
  directory: string;
  fileCount: number;
  totalRawScore: number;
  avgScore: number;
  maxScore: number;
  totalChurn: number;
  topFile: string;
}

export interface AnalysisSummary {
  sessionsScanned: number;
  sessionsMatched: number;
  filesAnalyzed: number;
  filesSkippedDeleted: number;
  filesSkippedIgnored: number;
  malformedLinesSkipped: number;
  totalReads: number;
  totalEdits: number;
  totalRetryLoops: number;
  totalRevertChurn: number;
  totalCorrections: number;
  totalChurn: number;
  totalEstimatedTokens: number;
  dateRange: {
    start?: number;
    end?: number;
  };
  agents: Record<string, number>;
  repoRoot?: string;
  allRepos: boolean;
  days: number;
}

export interface AnalysisResult {
  summary: AnalysisSummary;
  weights: FrictionWeights;
  files: FileFrictionReport[];
  directories: DirectoryHotspot[];
}

export interface AnalyzeOptions {
  repoRoot?: string;
  allRepos?: boolean;
  days?: number;
  now?: number;
  includeDeleted?: boolean;
  includeSuggestions?: boolean;
  ignore?: string[];
  weights?: Partial<FrictionWeights>;
}
