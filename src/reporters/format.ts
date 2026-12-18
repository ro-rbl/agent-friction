import { stripAnsi } from "./ansi.js";

export function formatDate(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return "n/a";
  return new Date(ms).toISOString().slice(0, 10);
}

export function formatDateTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return "n/a";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z";
}

export function formatCompactNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function truncateMiddle(text: string, maxWidth: number): string {
  if (text.length <= maxWidth) return text;
  if (maxWidth <= 3) return text.slice(0, maxWidth);
  const keep = maxWidth - 1;
  const front = Math.ceil(keep * 0.4);
  const back = Math.floor(keep * 0.6);
  return `${text.slice(0, front)}…${text.slice(text.length - back)}`;
}

export function truncateEnd(text: string, maxWidth: number): string {
  if (text.length <= maxWidth) return text;
  if (maxWidth <= 1) return text.slice(0, maxWidth);
  return `${text.slice(0, maxWidth - 1)}…`;
}

export function padRight(text: string, width: number): string {
  const visible = stripAnsi(text).length;
  return visible >= width ? text : `${text}${" ".repeat(width - visible)}`;
}

export function padLeft(text: string, width: number): string {
  const visible = stripAnsi(text).length;
  return visible >= width ? text : `${" ".repeat(width - visible)}${text}`;
}

export function scoreBar(score: number, width = 8): string {
  const clamped = Math.max(0, Math.min(100, score));
  const filled = Math.round((clamped / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}
