import type { CommandConfirmation } from "./agent-loop.js";
import type { AppConfig } from "../config.js";
import type { ExecInput } from "./sandbox/interface.js";
import type { ApplyPatchCommand, ApprovalPolicy } from "../../approvals.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.mjs";

import { getActionableSuggestion } from "./error-recovery.js";
import { exec, execApplyPatch } from "./exec.js";
import { isLoggingEnabled, log } from "./log.js";
import { ReviewDecision } from "./review.js";
import { FullAutoErrorMode } from "../auto-approval-mode.js";
import { SandboxType } from "./sandbox/interface.js";
import { TOOL_APPLY_PATCH, TOOL_SHELL } from "./tool-constants.js";
import { canAutoApprove } from "../../approvals.js";
import { formatCommandForDisplay } from "../../format-command.js";
import { access } from "fs/promises";

// ---------------------------------------------------------------------------
// Keys that must never become a session-wide or persisted "always approve"
// rule. (S4) These mutate files; confinement + sandbox reduce risk, but we
// don't auto-approve arbitrary future mutations.
const NON_ALWAYSABLE_KEYS = new Set<string>([
  TOOL_APPLY_PATCH,
  "edit_file",
  "write_file",
  "delete_file",
  "rm",
]);

// Session‑level cache of commands that the user has chosen to always approve.
//
// The values are derived via `deriveCommandKey()` which intentionally ignores
// volatile arguments (for example the patch text passed to `apply_patch`).
// Storing *generalised* keys means that once a user selects "always approve"
// for a given class of command we will genuinely stop prompting them for
// subsequent, equivalent invocations during the same CLI session.
// ---------------------------------------------------------------------------
const alwaysApprovedCommands = new Set<string>();

// Commands the user marked "always approve" in a *previous* CLI session,
// persisted via config.json (`alwaysApprovedCommands`). Kept separate from
// the in-memory set so tests using authorizeCommand() stay session-scoped.
const persistedApprovedCommands = new Set<string>();

/**
 * Seed the persisted "always approve" rules (loaded from config.json once
 * at startup). Safe to call multiple times; duplicates are ignored.
 */
export function loadPersistedApprovedCommands(commands: Array<string>): void {
  for (const key of commands) {
    const trimmed = key.trim();
    // S4: never load a persisted "always" for file-mutating tools, even if
    // an older config.json contains one. (apply_patch/edit_file/write_file/
    // delete_file/rm are NOT alwaysable; confinement + sandbox still apply.)
    if (trimmed && !NON_ALWAYSABLE_KEYS.has(trimmed)) {
      persistedApprovedCommands.add(trimmed);
    }
  }
}

/** All active always-approve keys (session + persisted). */
export function getAlwaysApprovedCommands(): Set<string> {
  return new Set([...alwaysApprovedCommands, ...persistedApprovedCommands]);
}

/**
 * Register a command name that should always be approved for the remainder
 * of the current CLI session.
 */
export function authorizeCommand(commandName: string): void {
  alwaysApprovedCommands.add(commandName.trim());
}

/**
 * Clear all authorized commands. Primarily used for testing.
 */
export function clearAuthorizedCommands(): void {
  alwaysApprovedCommands.clear();
}

// ---------------------------------------------------------------------------
// Helper: Given the argv-style representation of a command, return a stable
// string key that can be used for equality checks.
//
// The key space purposefully abstracts away parts of the command line that
// are expected to change between invocations while still retaining enough
// information to differentiate *meaningfully distinct* operations.  See the
// extensive inline documentation for details.
// ---------------------------------------------------------------------------

function deriveCommandKey(cmd: Array<string>): string {
  const [first, second, third] = cmd;

  if (!first) {
    return "";
  }

  if (
    first === TOOL_APPLY_PATCH ||
    (first === TOOL_SHELL && second === TOOL_APPLY_PATCH)
  ) {
    return TOOL_APPLY_PATCH;
  }

  if (first === "edit_file") {
    return "edit_file";
  }

  if (first === "bash" && second === "-lc" && third) {
    // If the command was invoked through `bash -lc "<script>"`, key on the
    // *full* script, NOT just the base program. Persisting only `git` (or
    // `npm`, `node`, …) would auto-approve every later invocation of that
    // program — including destructive ones. The approval must match the
    // exact command the user actually approved.
    return `bash -lc ${third}`;
  }

  // For every other command we use the program name (the first argv element).
  return first;
}

type HandleExecCommandResult = {
  outputText: string;
  metadata: Record<string, unknown>;
  additionalItems?: Array<ChatCompletionMessageParam>;
};

export async function handleExecCommand(
  args: ExecInput,
  config: AppConfig,
  policy: ApprovalPolicy,
  getCommandConfirmation: (
    command: Array<string>,
    applyPatch: ApplyPatchCommand | undefined,
  ) => Promise<CommandConfirmation>,
  abortSignal?: AbortSignal,
  onOutput?: (chunk: string) => void,
  isFocused?: boolean,
): Promise<HandleExecCommandResult> {
  let { cmd: command } = args;

  // Fallback: If the model provides an empty command array, default to 'ls .'
  if (command.length === 0) {
    command = ["ls", "."];
    args.cmd = command;
  }

  if (config.dryRun) {
    return {
      outputText: `[Dry Run] Would execute: ${formatCommandForDisplay(command)}`,
      metadata: { exit_code: 0, duration_seconds: 0, dry_run: true },
    };
  }

  const key = deriveCommandKey(command);

  // 1) If the user has already said "always approve" (this session or a
  //    persisted rule), skip *prompting*, but NOT sandboxing and NOT
  //    apply-patch handling. S4 hardening: an "always" key never implies
  //    `applyPatch: undefined`, never forces `runInSandbox: false`, and
  //    `apply_patch` still re-derives + confines its patch.
  if (alwaysApprovedCommands.has(key) || persistedApprovedCommands.has(key)) {
    const safety = canAutoApprove(command, policy, [process.cwd()]);
    if (safety.type === "reject") {
      return {
        outputText: "aborted",
        metadata: { error: "command rejected", reason: safety.reason },
      };
    }
    const applyPatch = safety.applyPatch;
    const runInSandbox =
      safety.type === "auto-approve" ? safety.runInSandbox : false;
    return execCommand(
      args,
      applyPatch,
      runInSandbox,
      abortSignal,
      onOutput,
      isFocused,
    ).then((summary) => convertSummaryToResult(summary, args));
  }

  // 2) Otherwise fall back to the normal policy
  // `canAutoApprove` now requires the list of writable roots that the command
  // is allowed to modify.  For the CLI we conservatively pass the current
  // working directory so that edits are constrained to the project root.  If
  // the caller wishes to broaden or restrict the set it can be made
  // configurable in the future.
  const safety = canAutoApprove(command, policy, [process.cwd()]);

  let runInSandbox: boolean;
  let safetyApplyPatchOverride: ApplyPatchCommand | undefined | null;
  switch (safety.type) {
    case "ask-user": {
      const { rejected, applyPatch } = await askUserPermission(
        args,
        safety.applyPatch,
        getCommandConfirmation,
      );
      if (rejected != null) {
        return rejected;
      }
      // Honor a caller-returned (e.g. hunk-filtered) patch, if provided.
      if (applyPatch !== undefined) {
        safetyApplyPatchOverride = applyPatch;
      }

      runInSandbox = false;
      break;
    }
    case "auto-approve": {
      runInSandbox = safety.runInSandbox;
      break;
    }
    case "reject": {
      return {
        outputText: "aborted",
        metadata: {
          error: "command rejected",
          reason: "Command rejected by auto-approval system.",
        },
      };
    }
  }

  const applyPatch =
    safetyApplyPatchOverride !== undefined
      ? (safetyApplyPatchOverride ?? undefined)
      : safety.applyPatch;

  if (abortSignal?.aborted) {
    return {
      outputText: "aborted",
      metadata: { error: "interrupted" },
    };
  }

  const summary = await execCommand(
    args,
    applyPatch,
    runInSandbox,
    abortSignal,
    onOutput,
    isFocused,
  );
  // If the operation was aborted in the meantime, propagate the cancellation
  // upward by returning an empty (no‑op) result so that the agent loop will
  // exit cleanly without emitting spurious output.
  if (abortSignal?.aborted) {
    return {
      outputText: "aborted",
      metadata: { error: "interrupted" },
    };
  }
  if (
    summary.exitCode !== 0 &&
    runInSandbox &&
    // Default: If the user has configured to ignore and continue,
    // skip re-running the command.
    //
    // Otherwise, if they selected "ask-user", then we should ask the user
    // for permission to re-run the command outside of the sandbox.
    config.fullAutoErrorMode &&
    config.fullAutoErrorMode === FullAutoErrorMode.ASK_USER
  ) {
    const { rejected } = await askUserPermission(
      args,
      safety.applyPatch,
      getCommandConfirmation,
    );
    if (rejected != null) {
      return rejected;
    } else {
      if (abortSignal?.aborted) {
        return {
          outputText: "aborted",
          metadata: { error: "interrupted" },
        };
      }
      // The user has approved the command, so we will run it outside of the
      // sandbox.
      const summary = await execCommand(
        args,
        applyPatch,
        false,
        abortSignal,
        onOutput,
        isFocused,
      );
      return convertSummaryToResult(summary, args);
    }
  } else {
    return convertSummaryToResult(summary, args);
  }
}

function convertSummaryToResult(
  summary: ExecCommandSummary,
  args?: ExecInput,
): HandleExecCommandResult {
  const { stdout, stderr, exitCode, durationMs, workdir, backups, fuzz } =
    summary;
  let outputText = stdout || stderr;

  if (exitCode !== 0 && args) {
    const suggestion = getActionableSuggestion(
      args.cmd,
      exitCode,
      stdout,
      stderr,
    );
    if (suggestion) {
      outputText += `\n\n${suggestion}`;
    }
  }

  return {
    outputText,
    metadata: {
      exit_code: exitCode,
      duration_seconds: Math.round(durationMs / 100) / 10,
      working_directory: workdir,
      ...(backups ? { backups } : {}),
      ...(typeof fuzz === "number" ? { fuzz } : {}),
    },
  };
}

type ExecCommandSummary = {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  workdir: string;
  backups?: Record<string, string | null>;
  fuzz?: number;
};

async function execCommand(
  execInput: ExecInput,
  applyPatchCommand: ApplyPatchCommand | undefined,
  runInSandbox: boolean,
  abortSignal?: AbortSignal,
  onOutput?: (chunk: string) => void,
  isFocused?: boolean,
): Promise<ExecCommandSummary> {
  let { workdir } = execInput;
  if (!workdir) {
    workdir = process.cwd();
  } else {
    try {
      await access(workdir);
    } catch (e) {
      log(`EXEC workdir=${workdir} not found, use process.cwd() instead`);
      workdir = process.cwd();
    }
  }
  if (isLoggingEnabled()) {
    if (applyPatchCommand != null) {
      log("EXEC running apply_patch command");
    } else {
      const { cmd, timeoutInMillis } = execInput;
      // Seconds are a bit easier to read in log messages and most timeouts
      // are specified as multiples of 1000, anyway.
      const timeout =
        timeoutInMillis != null
          ? Math.round(timeoutInMillis / 1000).toString()
          : "undefined";
      log(
        `EXEC running \`${formatCommandForDisplay(
          cmd,
        )}\` in workdir=${workdir} with timeout=${timeout}s`,
      );
    }
  }

  // Note execApplyPatch() and exec() are coded defensively and should not
  // throw. Any internal errors should be mapped to a non-zero value for the
  // exitCode field.
  const start = Date.now();
  const execResult =
    applyPatchCommand != null
      ? execApplyPatch(
          applyPatchCommand.patch,
          applyPatchCommand.excludedHunks,
          execInput.workdir,
        )
      : await exec(
          execInput,
          await getSandbox(runInSandbox),
          abortSignal,
          onOutput,
          isFocused,
        );
  const duration = Date.now() - start;
  const { stdout, stderr, exitCode } = execResult;

  if (isLoggingEnabled()) {
    log(
      `EXEC exit=${exitCode} time=${duration}ms:\n\tSTDOUT: ${stdout}\n\tSTDERR: ${stderr}`,
    );
  }

  return {
    stdout,
    stderr,
    exitCode,
    durationMs: duration,
    workdir: workdir ?? process.cwd(),
    ...(execResult.backups ? { backups: execResult.backups } : {}),
    ...(typeof execResult.fuzz === "number" ? { fuzz: execResult.fuzz } : {}),
  };
}

const isInLinux = async (): Promise<boolean> => {
  try {
    await access("/proc/1/cgroup");
    return true;
  } catch {
    return false;
  }
};

async function getSandbox(runInSandbox: boolean): Promise<SandboxType> {
  if (runInSandbox) {
    if (process.platform === "darwin") {
      return SandboxType.MACOS_SEATBELT;
    } else if (await isInLinux()) {
      // S2: real Linux sandbox. Prefer bubblewrap; `unshare` fallback;
      // `execWithLinuxSandbox` warns + degrades honestly if neither exists
      // (it never silently pretends a sandbox is active).
      return SandboxType.LINUX_LANDLOCK;
    } else if (process.platform === "win32") {
      // P1: no native Windows sandbox. But if WSL2 + bubblewrap are
      // available, delegate to `execWithLinuxSandbox` inside WSL. Honest
      // fallback + warning otherwise (never silently pretends sandboxing).
      const { isWslBwrapAvailable } =
        await import("./sandbox/linux-sandbox.js");
      if (await isWslBwrapAvailable()) {
        return SandboxType.LINUX_LANDLOCK;
      }
      log(
        "WARNING: Sandbox was requested on Windows but no WSL2 + bubblewrap " +
          "(`wsl.exe ... bwrap`) was found. Continuing WITHOUT sandbox. " +
          "Use WSL2 + bubblewrap or run inside Docker.",
      );
      return SandboxType.NONE;
    }
    // For other platforms, still throw an error as before
    throw new Error("Sandbox was mandated, but no sandbox is available!");
  } else {
    return SandboxType.NONE;
  }
}

/**
 * If return value is non-null, then the command was rejected by the user.
 */
async function askUserPermission(
  args: ExecInput,
  applyPatchCommand: ApplyPatchCommand | undefined,
  getCommandConfirmation: (
    command: Array<string>,
    applyPatch: ApplyPatchCommand | undefined,
  ) => Promise<CommandConfirmation>,
): Promise<{
  /** Non-null if execution should be rejected. */
  rejected: HandleExecCommandResult | null;
  /** Caller-returned applyPatch (e.g. hunk-filtered), if any. */
  applyPatch?: ApplyPatchCommand | undefined;
}> {
  const confirmation = await getCommandConfirmation(
    args.cmd,
    applyPatchCommand,
  );
  const { review: decision, customDenyMessage } = confirmation;

  if (decision === ReviewDecision.ALWAYS) {
    // S4 hardening: `apply_patch`, `edit_file`, `write_file`, `delete_file`
    // are NOT eligible for a persistent/session-wide "always". They keep
    // being confirmed; confinement + sandbox already limit blast radius, but
    // we don't auto-approve arbitrary future file mutations.
    const key = deriveCommandKey(args.cmd);
    if (!NON_ALWAYSABLE_KEYS.has(key)) {
      // Persist this command so we won't ask again during this session…
      alwaysApprovedCommands.add(key);
      // …and (best-effort) across future sessions via config.json.
      try {
        const { loadConfig, saveConfig } = await import("../config.js");
        const cfg = loadConfig();
        const existing = new Set(cfg.alwaysApprovedCommands ?? []);
        if (!existing.has(key)) {
          existing.add(key);
          saveConfig({ ...cfg, alwaysApprovedCommands: [...existing] });
        }
      } catch {
        // Persistence is best-effort; the in-memory rule above still applies.
      }
    }
  }

  // A caller may return a modified applyPatch (e.g. filtered hunks). Only
  // honor it for affirmative decisions; absent field => keep original.
  const applyPatchOverride =
    confirmation.applyPatch === undefined ? undefined : confirmation.applyPatch;

  // Any decision other than an affirmative (YES / ALWAYS) aborts execution.
  if (decision !== ReviewDecision.YES && decision !== ReviewDecision.ALWAYS) {
    const note =
      decision === ReviewDecision.NO_CONTINUE
        ? customDenyMessage?.trim() || "No, don't do that — keep going though."
        : "No, don't do that — stop for now.";
    return {
      rejected: {
        outputText: "aborted",
        metadata: { aborted: true, decision, note },
      },
    };
  }
  return {
    rejected: null,
    ...(applyPatchOverride !== undefined
      ? { applyPatch: applyPatchOverride }
      : {}),
  };
}
