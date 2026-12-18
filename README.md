# agent-friction

Find out which files in your repository confuse AI coding agents the most — 100% locally, with zero config and zero API keys.

`agent-friction` reads your existing local session transcripts from **Claude Code** and **OpenAI Codex CLI**, extracts deterministic friction heuristics, and ranks your most agent-hostile files and directories.

## Quick start

```bash
# Run inside any git repository
npx agent-friction

# Include concrete refactoring/docs hints
npx agent-friction --suggest

# Inspect why a single file scored high
npx agent-friction --file src/auth/session.ts

# Scan all projects over the last 90 days as JSON
npx agent-friction --all-repos --days 90 --json
```

## Example output

```text
agent-friction · my-app (last 30d)
Sessions: 14/28 matched (claude-code: 9, codex: 5) · Range: 2026-11-20 → 2026-12-17 · Churn: 29 (11 retries, 10 reverts, 8 fixes) · Est. tokens: 184k
2 deleted file(s) hidden (pass --include-deleted) · 1 malformed JSONL line(s) skipped

#  Score       File                      Re-read  Retry  Churn  Fixes  Tokens  Primary reason
─  ──────────  ────────────────────────  ───────  ─────  ─────  ─────  ──────  ────────────────────
1   78 █████░  src/billing/invoice.ts          4      3      5      3   42.1k  revert/undo churn
2   71 ████░░  src/auth/session.ts             6      2      3      2   31.4k  frequent corrections
3   56 ███░░░  src/api/webhooks.ts             2      3      2      1   18.7k  high retry loop
4   34 ██░░░░  src/db/migrations.ts            5      0      0      0   54.0k  repeated re-reads

Hotspot directories
Directory    Files  Avg  Max  Churn  Top file
───────────  ─────  ───  ───  ─────  ──────────────────────
src/billing      3   54   78     11  src/billing/invoice.ts
src/auth         4   42   71      8  src/auth/session.ts
src/api          5   29   56      6  src/api/webhooks.ts
```

## CLI options

| Flag | Description | Default |
| --- | --- | --- |
| `--file <path>` | Detailed breakdown for one file (signals, matching sessions, timestamps, correction snippets) | — |
| `--days <n>` | Only include sessions from the last `n` days (`0` = all time) | `30` |
| `--all-repos` | Scan across all projects instead of only the current git repository | `false` |
| `--log-dir <path>` | Scan a custom directory of `.jsonl` logs (repeatable; skips default dirs) | auto-discover |
| `--top <n>` | Number of files to display in the summary table | `15` |
| `--suggest` | Print rule-based hints for top files (e.g., split large file, add targeted test command, document invariants) | `false` |
| `--include-deleted` | Include files that no longer exist on disk | `false` |
| `--ignore <glob>` | Exclude matching files (repeatable; bare names like `NEXT.md` or `*.md` match anywhere, paths with `/` match full relative path) | `[]` |
| `--json` | Emit machine-readable JSON for CI and scripts | `false` |
| `--config <path>` | Load custom signal weights from a JSON file | `.agent-friction.json` if present |
| `--no-color` | Disable ANSI colors (also honors `NO_COLOR`) | auto (TTY) |

### Supported log locations

- **Claude Code:** `~/.claude/projects/**/*.jsonl`
- **OpenAI Codex CLI:** `~/.codex/sessions/**/*.jsonl` (plus `.jsonl.zst` compressed rollouts on Node 22.15+, and `.jsonl.gz`)

Malformed or truncated JSONL lines are skipped safely without crashing.

## How the Friction Score is calculated

For each file, `agent-friction` aggregates five deterministic signals per session:

| Signal | What it measures | Default weight |
| --- | --- | ---: |
| `repeatedReads` | Extra reads of the same file within a single session (`reads - 1`) | `12` |
| `retryLoops` | `edit → failing command/test → re-edit` cycles touching the file | `25` |
| `revertChurn` | Editing lines written earlier in the same session (`+1`) or restoring an earlier snippet (`+2`) | `18` |
| `corrections` | Human interrupts or correction messages (`"no"`, `"wait"`, `"undo"`, `"revert"`, `"wrong"`, `"don't"`, etc.) shortly after an edit (ignoring benign phrases like `"no problem"`) | `30` |
| `tokenVolume` | Log-scaled estimated tokens (`ceil(chars / 4)`) spent reading/editing: `log10(1 + tokens / 1000)` | `15` |

The raw weighted sum is mapped to a bounded **0–100** score using a hyperbolic curve:

```text
raw   = repeatedReads * w1 + retryLoops * w2 + revertChurn * w3
        + corrections * w4 + log10(1 + estimatedTokens / 1000) * w5
score = round((raw / (raw + 80)) * 100)
```

A raw score of `80` maps to `50`. Unlike min-max normalization, this keeps scores comparable across time windows and repositories so a single harmless read never scores `100` in a quiet repo. The **Primary reason** label names whichever signal contributed the most points.

To override weights or ignore patterns, add `.agent-friction.json` in your repo root (or pass `--config`):

```json
{
  "ignore": ["NEXT.md", "*.lock", "docs/**"],
  "weights": {
    "repeatedReads": 12,
    "retryLoops": 25,
    "revertChurn": 18,
    "corrections": 30,
    "tokenVolume": 15
  }
}
```

## Privacy guarantee

- **100% local:** reads files strictly from your local disk.
- **Zero network requests:** zero runtime dependencies, no telemetry, no analytics, no updates check.
- **No API keys or LLM calls:** every signal is computed with fast, deterministic heuristics. Transcript data never leaves your machine.

## Add a new agent adapter

1. Create `src/adapters/<your-agent>.ts` implementing the `AgentAdapter` interface from `src/adapters/types.ts`:

```ts
import os from "node:os";
import path from "node:path";
import type { AgentAdapter } from "./types.js";
import type { NormalizedSession } from "../types.js";
import { readJsonlFile } from "./fs-utils.js";

export class MyAgentAdapter implements AgentAdapter {
  readonly name = "my-agent";
  readonly displayName = "My Agent";

  getDefaultLogDir(): string {
    return path.join(os.homedir(), ".my-agent", "sessions");
  }

  canParse(filePath: string, sampleRecords: Record<string, unknown>[]): boolean {
    return sampleRecords.some((r) => r.source === "my-agent") || filePath.includes(".my-agent");
  }

  async parseFile(filePath: string): Promise<NormalizedSession | null> {
    const events = [];
    const { malformedLines } = await readJsonlFile(filePath, (rec) => {
      // Translate records into read, edit, command_result, and user_message events.
    });
    return { id: path.basename(filePath, ".jsonl"), agent: this.name, sourceFile: filePath, events, malformedLines };
  }
}
```

2. Register `new MyAgentAdapter()` in `getDefaultAdapters()` inside `src/adapters/index.ts`.
3. Add a synthetic `.jsonl` fixture under `test/fixtures/` and tests in `test/adapters.test.ts`.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

MIT
