import type {
  FileSignals,
  FrictionWeights,
  SignalBreakdown,
  SignalKey,
} from "../types.js";

export const DEFAULT_WEIGHTS: FrictionWeights = {
  repeatedReads: 12,
  retryLoops: 25,
  revertChurn: 18,
  corrections: 30,
  tokenVolume: 15,
};

/**
 * Half-saturation constant for hyperbolic 0–100 normalization:
 *   score = round((raw / (raw + NORMALIZATION_K)) * 100)
 *
 * A raw score equal to NORMALIZATION_K maps to 50. Unlike max-relative
 * normalization, a hyperbolic curve keeps scores comparable across runs and
 * prevents a single benign read from scoring 100 in a quiet repository.
 */
export const NORMALIZATION_K = 80;

export const REASON_LABELS: Record<SignalKey, string> = {
  repeatedReads: "repeated re-reads",
  retryLoops: "high retry loop",
  revertChurn: "revert/undo churn",
  corrections: "frequent corrections",
  tokenVolume: "heavy token load",
};

const TIE_BREAK_ORDER: SignalKey[] = [
  "corrections",
  "retryLoops",
  "revertChurn",
  "repeatedReads",
  "tokenVolume",
];

export function resolveWeights(
  overrides?: Partial<FrictionWeights>,
): FrictionWeights {
  if (!overrides) {
    return { ...DEFAULT_WEIGHTS };
  }
  const resolved: FrictionWeights = { ...DEFAULT_WEIGHTS };
  for (const key of TIE_BREAK_ORDER) {
    const val = overrides[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      resolved[key] = val;
    }
  }
  return resolved;
}

export interface ScoreOutcome {
  score: number;
  rawScore: number;
  contributions: SignalBreakdown;
  primarySignal: SignalKey;
  primaryReason: string;
}

export function computeFrictionScore(
  signals: FileSignals,
  weights: FrictionWeights,
): ScoreOutcome {
  const tokenFactor = Math.log10(1 + signals.estimatedTokens / 1000);
  const contributions: SignalBreakdown = {
    repeatedReads: round2(signals.repeatedReads * weights.repeatedReads),
    retryLoops: round2(signals.retryLoops * weights.retryLoops),
    revertChurn: round2(signals.revertChurn * weights.revertChurn),
    corrections: round2(signals.corrections * weights.corrections),
    tokenVolume: round2(tokenFactor * weights.tokenVolume),
  };

  const rawScore = round2(
    contributions.repeatedReads +
      contributions.retryLoops +
      contributions.revertChurn +
      contributions.corrections +
      contributions.tokenVolume,
  );

  const score =
    rawScore <= 0
      ? 0
      : Math.min(100, Math.round((rawScore / (rawScore + NORMALIZATION_K)) * 100));

  let primarySignal: SignalKey = "tokenVolume";
  let bestVal = -1;
  for (const key of TIE_BREAK_ORDER) {
    if (contributions[key] > bestVal) {
      bestVal = contributions[key];
      primarySignal = key;
    }
  }

  return {
    score,
    rawScore,
    contributions,
    primarySignal,
    primaryReason: score === 0 ? "minimal friction" : REASON_LABELS[primarySignal],
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
