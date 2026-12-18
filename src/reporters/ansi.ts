export interface Styler {
  enabled: boolean;
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  yellow(s: string): string;
  green(s: string): string;
  cyan(s: string): string;
  magenta(s: string): string;
  gray(s: string): string;
}

const ANSI_RE = /\x1B\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export function shouldUseColor(noColorFlag = false): boolean {
  if (noColorFlag) return false;
  if ("NO_COLOR" in process.env && process.env.NO_COLOR !== "") return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  if (process.env.TERM === "dumb") return false;
  return Boolean(process.stdout.isTTY);
}

export function createStyler(enabled: boolean): Styler {
  const wrap = (open: string, close: string) => (s: string) =>
    enabled ? `\x1B[${open}m${s}\x1B[${close}m` : s;

  return {
    enabled,
    bold: wrap("1", "22"),
    dim: wrap("2", "22"),
    red: wrap("31", "39"),
    yellow: wrap("33", "39"),
    green: wrap("32", "39"),
    cyan: wrap("36", "39"),
    magenta: wrap("35", "39"),
    gray: wrap("90", "39"),
  };
}
