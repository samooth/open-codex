import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const MAX_LEN = 4000;

// Patterns that must never land on disk in a log file.
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._\-+=/]+/gi, "Bearer ***redacted***"],
  [
    /(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|secret|password|authorization|token)\s*[:=]\s*["']?[^\s"',;]+/gi,
    "$1=***redacted***",
  ],
  [
    /\b(sk|pk|rk|xai|gsk|ghp|gho|ghs|ghr|hf|sk-ant|sk-or)-[A-Za-z0-9_-]{8,}/gi,
    "***redacted***",
  ],
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "***redacted-private-key***",
  ],
];

export function redactForLog(input: string): string {
  let out = input;
  for (const [re, repl] of SECRET_PATTERNS) {
    out = out.replace(re, repl);
  }
  if (out.length > MAX_LEN) {
    out = out.slice(0, MAX_LEN) + `…[truncated ${out.length - MAX_LEN} chars]`;
  }
  return out;
}

function errorLogPath(): string {
  if (process.env["OPEN_CODEX_ERROR_LOG"]) {
    return process.env["OPEN_CODEX_ERROR_LOG"];
  }
  const isWin = process.platform === "win32";
  const isMac = process.platform === "darwin";
  const dir =
    isMac || isWin
      ? path.join(os.tmpdir(), "open-codex")
      : path.join(os.homedir(), ".local", "open-codex");
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    /* ignore */
  }
  return path.join(dir, "opencodex.error.log");
}

/**
 * Append a redacted, truncated record of a failed tool call. Never throws,
 * never writes to the project working directory, never logs secrets.
 */
export function logToolError(record: {
  kind: "argument-parsing" | "execution";
  name?: string;
  provider?: string;
  model?: string;
  rawArguments?: string;
  error?: string;
  exitCode?: unknown;
  output?: string;
}): void {
  try {
    const lines = [
      `[${new Date().toISOString()}] Provider: ${record.provider ?? "unknown"}, Model: ${record.model ?? "unknown"}`,
      `Tool ${record.kind === "argument-parsing" ? "Argument Parsing Failed" : "Execution Failed"}: ${record.name}`,
    ];
    if (record.rawArguments !== undefined) {
      lines.push(`Arguments: ${redactForLog(String(record.rawArguments))}`);
    }
    if (record.error !== undefined) {
      lines.push(`Error: ${redactForLog(String(record.error))}`);
    }
    if (record.exitCode !== undefined) {
      lines.push(`Exit Code: ${String(record.exitCode)}`);
    }
    if (record.output !== undefined) {
      lines.push(`Output: ${redactForLog(String(record.output))}`);
    }
    lines.push("", "");
    const file = errorLogPath();
    fs.appendFileSync(file, lines.join("\n"), { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* ignore */
    }
  } catch {
    /* ignore logging errors */
  }
}

function errorChain(error: unknown): string {
  if (error instanceof Error) {
    const parts = [error.stack || `${error.name}: ${error.message}`];
    const anyErr = error as any;
    if (anyErr.code) parts.push(`Code: ${String(anyErr.code)}`);
    if (anyErr.status) parts.push(`Status: ${String(anyErr.status)}`);
    if (anyErr.cause) parts.push(`Cause: ${errorChain(anyErr.cause)}`);
    return parts.join("\n");
  }
  try {
    return typeof error === "object" ? JSON.stringify(error) : String(error);
  } catch {
    return String(error);
  }
}

/**
 * Append an unhandled rejection / uncaught exception (redacted) to the error
 * log even when DEBUG logging is disabled, so the user-facing "check the
 * logs" message always has something to check.
 */
export function logUnexpectedError(source: string, error: unknown): void {
  try {
    const file = errorLogPath();
    const body = redactForLog(errorChain(error));
    fs.appendFileSync(
      file,
      `[${new Date().toISOString()}] ${source}\n${body}\n\n`,
      { mode: 0o600 },
    );
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* ignore */
    }
  } catch {
    /* ignore logging errors */
  }
}
