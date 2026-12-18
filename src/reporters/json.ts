import type { AnalysisResult, FileFrictionReport } from "../types.js";

export function renderJsonSummary(result: AnalysisResult): string {
  return JSON.stringify(result, null, 2);
}

export function renderJsonFileDetail(
  file: FileFrictionReport,
  result: AnalysisResult,
): string {
  return JSON.stringify(
    {
      summary: result.summary,
      weights: result.weights,
      file,
    },
    null,
    2,
  );
}
