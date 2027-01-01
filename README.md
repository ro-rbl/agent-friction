# agent-friction

**Rank which files in your repo confuse AI coding agents the most.**

`agent-friction` reads your local **Claude Code** and **OpenAI Codex CLI** session logs and scores every file from 0–100 based on re-reads, retry loops, revert churn, user corrections, and token burn—zero config, zero API keys, 100% offline.

## Why agent-friction?

- **Find real agent hotspots** — Surfaces the exact files where agents waste tokens, loop on failing tests, or keep getting interrupted by you.
- **Deterministic & private** — Zero runtime dependencies, zero network calls, zero LLM usage. Transcripts never leave your machine.
- **Comparable 0–100 scores** — Uses a hyperbolic curve (`raw / (raw + 80) * 100`) so scores stay consistent across repos and time windows.
- **Actionable drill-down** — Pass `--suggest` for refactoring/docs hints or `--file <path>` to inspect exact signals and correction snippets.

## Quick Start

Requires Node.js (22.15+ for `.jsonl.zst` Codex logs). Run inside any git repository:

```bash
# Rank the top agent-hostile files (last 30 days)
npx agent-friction

# Include refactoring and documentation hints
npx agent-friction --suggest

# Inspect why a single file scored high
npx agent-friction --file src/auth/session.ts

# Scan all repos over 90 days as JSON
npx agent-friction --all-repos --days 90 --json
```

## Example Output

```text
agent-friction · my-app (last 30d)
Sessions: 14/28 matched (claude-code: 9, codex: 5) · Churn: 29 (11 retries, 10 reverts, 8 fixes) · Est. tokens: 184k

#  Score       File                      Re-read  Retry  Churn  Fixes  Tokens  Primary reason
─  ──────────  ────────────────────────  ───────  ─────  ─────  ─────  ──────  ────────────────────
1   78 █████░  src/billing/invoice.ts          4      3      5      3   42.1k  revert/undo churn
2   71 ████░░  src/auth/session.ts             6      2      3      2   31.4k  frequent corrections
3   56 ███░░░  src/api/webhooks.ts             2      3      2      1   18.7k  high retry loop
4   34 ██░░░░  src/db/migrations.ts            5      0      0      0   54.0k  repeated re-reads
```

Reads `~/.claude/projects/**/*.jsonl` and `~/.codex/sessions/**/*.jsonl` (plus `.jsonl.gz` and `.jsonl.zst`), safely skipping malformed lines.

<details>
<summary><strong>CLI options, scoring formula & config</strong></summary>

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--file <path>` | — | Detailed breakdown for one file (signals, sessions, correction snippets). |
| `--days <n>` | `30` | Lookback window in days (`0` = all time). |
| `--all-repos` | `false` | Scan across all projects instead of only the current repo. |
| `--log-dir <path>` | auto | Custom `.jsonl` directory (repeatable; skips default dirs). |
| `--top <n>` | `15` | Number of files to show. |
| `--suggest` | `false` | Print rule-based refactoring/docs hints. |
| `--include-deleted` | `false` | Include files deleted from disk. |
| `--ignore <glob>` | `[]` | Exclude matching files (repeatable). |
| `--config <path>` | `.agent-friction.json` | Custom ignore patterns and signal weights. |
| `--json` / `--no-color` | `false` | JSON output or plain text (also honors `NO_COLOR`). |

**Signals & default weights:** `repeatedReads` (`12`), `retryLoops` (`25`), `revertChurn` (`18`), `corrections` (`30`), and `tokenVolume` (`15`, log-scaled via `log10(1 + tokens / 1000)`). Override in `.agent-friction.json`:

```json
{
  "ignore": ["NEXT.md", "*.lock", "docs/**"],
  "weights": { "repeatedReads": 12, "retryLoops": 25, "revertChurn": 18, "corrections": 30, "tokenVolume": 15 }
}
```

</details>

<details>
<summary><strong>Development & adding an adapter</strong></summary>

```bash
npm install
npm run typecheck && npm run build && npm test
```

To add another agent, implement `AgentAdapter` (`src/adapters/types.ts`) in `src/adapters/<agent>.ts`, register it in `getDefaultAdapters()` (`src/adapters/index.ts`), and add a fixture test in `test/adapters.test.ts`.

</details>

## License

[MIT](LICENSE)
