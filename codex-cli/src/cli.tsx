#!/usr/bin/env node
import "dotenv/config";

// Hack to suppress deprecation warnings (punycode)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(process as any).noDeprecation = true;

import type { AppRollout } from "./app";
import type { ApprovalPolicy } from "./approvals";
import type { CommandConfirmation } from "./utils/agent/agent-loop";
import type { AppConfig } from "./utils/config";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions/completions.mjs";

import App from "./app";
import { runSinglePass } from "./cli-singlepass";
import { AgentLoop } from "./utils/agent/agent-loop";
import { authorizeCommand } from "./utils/agent/handle-exec-command";
import { initLogger, log, isLoggingEnabled } from "./utils/agent/log";
import { logUnexpectedError, redactForLog } from "./utils/agent/tool-error-log";
import { PluginManager } from "./utils/agent/plugin-manager";
import { ReviewDecision } from "./utils/agent/review";
import { SkillManager } from "./utils/agent/skill-manager";
import { approximateTokensUsed } from "./utils/approximate-tokens-used";
import { AutoApprovalMode } from "./utils/auto-approval-mode";
import { checkForUpdates } from "./utils/check-updates";
import { loadConfig, INSTRUCTIONS_FILEPATH } from "./utils/config";
import { createInputItem } from "./utils/input-utils";
import {
  parseToolCallOutput,
  parseToolCallChatCompletion,
} from "./utils/parsers";
import { recipes } from "./utils/recipes";
import { CLI_VERSION, setSessionId } from "./utils/session";
import {
  loadRollouts,
  loadRollout,
  flushRollout,
} from "./utils/storage/save-rollout";
import { onExit, setInkRenderer } from "./utils/terminal";
import { spawnSync } from "child_process";
import fs from "fs";
import { render } from "ink";
import meow from "meow";
import path from "path";
import React from "react";
import { Readable } from "stream";

// Call this early so `tail -F "$TMPDIR/open-codex/codex-cli-latest.log"` works
// immediately. This must be run with DEBUG=1 for logging to work.
initLogger();

function formatUnexpectedError(reason: unknown): string {
  const detail =
    reason instanceof Error
      ? `${reason.message}${(reason as any).code ? ` (${String((reason as any).code)})` : ""}`
      : String(reason);
  return redactForLog(detail).replace(/\s+/g, " ").slice(0, 300);
}

function reportUnexpectedError(source: string, reason: unknown): void {
  logUnexpectedError(source, reason);
  if (isLoggingEnabled()) {
    log(`[codex] ${source}: ${reason}`);
  }
  // eslint-disable-next-line no-console
  console.error(
    `\n⚠️  An unexpected error occurred: ${formatUnexpectedError(reason)}\n   Details: ~/.local/open-codex/opencodex.error.log (run with DEBUG=1 for full logs)`,
  );
}

process.on("unhandledRejection", (reason) => {
  reportUnexpectedError("Unhandled Rejection", reason);
});

process.on("uncaughtException", (error) => {
  reportUnexpectedError("Uncaught Exception", error);
});

// Increase MaxListeners limit on process.stdout to prevent warnings when many
// components use the useTerminalSize hook (e.g. during history restore).
process.stdout.setMaxListeners(100);

// TODO: migrate to new versions of quiet mode
//
//     -q, --quiet    Non-interactive quiet mode that only prints final message
//     -j, --json     Non-interactive JSON output mode that prints JSON messages

const cli = meow(
  `
  Usage
    $ opencodex [options] <prompt>
    $ opencodex completion <bash|zsh|fish>
    $ opencodex serve --port 4096 [--host 127.0.0.1] [--token <secret>]

  Options
    -h, --help                 Show usage and exit
    -v, --version              Print the version and exit
    -p, --provider <provider>  Provider to use for completions (default: openai, options: openai, gemini, google, openrouter, ollama, xai, deepseek, hf, llama.cpp, openrouter, ...)
    -m, --model <model>        Model to use for completions
    -i, --image <path>         Path(s) to image files to include as input
    --view <rollout>           Inspect a previously saved rollout instead of starting a session
    -q, --quiet                Non-interactive mode that only prints the assistant's final output
    -r, --recipe <name>        Apply a predefined prompt template (recipe) to the input
    -c, --config               Open the instructions file in your editor
    -a, --approval-mode <mode> Override the approval policy: 'suggest', 'auto-edit', or 'full-auto'

    --auto-edit                Automatically approve file edits; still prompt for commands
    --full-auto                Automatically approve edits and commands when executed in the sandbox

    --no-project-doc           Do not automatically include the repository's 'codex.md'
    --project-doc <file>       Include an additional markdown file at <file> as context
    --full-stdout              Do not truncate stdout/stderr from command outputs
    --allow <command>          Pre-authorize a specific command (e.g., 'ls', 'pytest') for the session
    --dry-run                  Preview changes without applying them
    --think                    Enable "Deep Thinking" mode (adds extra identity and protocol prefix to system prompt)
    --context-size <tokens>    Manually set the context window size in tokens
    --temperature <number>     Set the sampling temperature (0.0 to 2.0)
    --top-p <number>           Set the top-p sampling threshold
    --top-k <number>           Set the top-k sampling threshold (Ollama)
    --max-tokens <number>      Set the maximum tokens to generate
    --seed <number>            Set the random seed
    --stop <string>            Set a stop sequence (can be repeated)
    --presence-penalty <num>   Set the presence penalty
    --frequency-penalty <num>  Set the frequency penalty
    --repeat-penalty <num>     Set the repeat penalty (Ollama)

  Dangerous options
    --dangerously-auto-approve-everything
                               Skip all confirmation prompts and execute commands without
                               sandboxing. Intended solely for ephemeral local testing.

  Experimental options
    -f, --full-context         Launch in "full-context" mode which loads the entire repository
                               into context and applies a batch of edits in one go. Incompatible
                               with all other flags, except for --model.

  Serve options (used with 'serve')
    --port <number>            Port for the HTTP+SSE server (default: 4096)
    --host <string>            Host/interface to bind (default: 127.0.0.1)
    --token <secret>           Optional Bearer token for authentication
    --workspace-root <dir>     Root directory sessions/files are confined to
                               (default: current working directory)

  Examples
    $ codex "Write and run a python program that prints ASCII art"
    $ codex -q "fix build issues"
    $ codex completion bash
    $ codex serve --port 4096 --host 127.0.0.1 --token secret
`,
  {
    importMeta: import.meta,
    autoHelp: true,
    flags: {
      // misc
      help: { type: "boolean", aliases: ["h"] },
      version: { type: "boolean", aliases: ["v"] },
      view: { type: "string" },
      model: { type: "string", aliases: ["m"] },
      provider: { type: "string", aliases: ["p"] },
      image: { type: "string", isMultiple: true, aliases: ["i"] },
      quiet: {
        type: "boolean",
        aliases: ["q"],
        description: "Non-interactive quiet mode",
      },
      recipe: {
        type: "string",
        aliases: ["r"],
        description: "Apply a predefined prompt template (recipe)",
      },
      json: {
        type: "boolean",
        aliases: ["j"],
        description: "Output as JSON in quiet mode",
      },
      config: {
        type: "boolean",
        aliases: ["c"],
        description: "Open the instructions file in your editor",
      },
      dangerouslyAutoApproveEverything: {
        type: "boolean",
        description:
          "Automatically approve all commands without prompting. This is EXTREMELY DANGEROUS and should only be used in trusted environments.",
      },
      autoEdit: {
        type: "boolean",
        description: "Automatically approve edits; prompt for commands.",
      },
      fullAuto: {
        type: "boolean",
        description:
          "Automatically run commands in a sandbox; only prompt for failures.",
      },
      approvalMode: {
        type: "string",
        aliases: ["a"],
        description:
          "Determine the approval mode for Codex (default: suggest) Values: suggest, auto-edit, full-auto",
      },
      noProjectDoc: {
        type: "boolean",
        description: "Disable automatic inclusion of project‑level codex.md",
      },
      projectDoc: {
        type: "string",
        description: "Path to a markdown file to include as project doc",
      },
      fullStdout: {
        type: "boolean",
        description:
          "Disable truncation of command stdout/stderr messages (show everything)",
        aliases: ["no-truncate"],
      },
      allow: {
        type: "string",
        isMultiple: true,
        description: "Pre-authorize a specific command for the session",
      },
      dryRun: {
        type: "boolean",
        description: "Preview changes without applying them",
      },
      think: {
        type: "boolean",
        description: "Enable deep thinking mode",
      },
      contextSize: {
        type: "number",
        description: "Manually set the context window size in tokens",
      },
      temperature: {
        type: "number",
        description: "Set the sampling temperature (0.0 to 2.0)",
      },
      topP: {
        type: "number",
        description: "Set the top-p (nucleus) sampling threshold",
      },
      topK: {
        type: "number",
        description: "Set the top-k sampling threshold (Ollama specific)",
      },
      maxTokens: {
        type: "number",
        description: "Set the maximum number of tokens to generate",
      },
      seed: {
        type: "number",
        description: "Set the random seed for deterministic results",
      },
      stop: {
        type: "string",
        isMultiple: true,
        description: "Set one or more stop sequences",
      },
      presencePenalty: {
        type: "number",
        description: "Set the presence penalty (-2.0 to 2.0)",
      },
      frequencyPenalty: {
        type: "number",
        description: "Set the frequency penalty (-2.0 to 2.0)",
      },
      repeatPenalty: {
        type: "number",
        description: "Set the repeat penalty (Ollama specific)",
      },
      allowAlwaysPatch: {
        type: "boolean",
        description:
          "Allow the 'always approve' option for the apply_patch command",
      },

      // Experimental mode where whole directory is loaded in context and model is requested
      // to make code edits in a single pass.
      fullContext: {
        type: "boolean",
        aliases: ["f"],
        description: `Run in full-context editing approach. The model is given the whole code
          directory as context and performs changes in one go without acting.`,
      },
      port: {
        type: "number",
        description: "Port for serve mode (default: 4096)",
      },
      host: {
        type: "string",
        description: "Host for serve mode (default: 127.0.0.1)",
      },
      token: {
        type: "string",
        description: "Bearer token for serve mode authentication",
      },
      workspaceRoot: {
        type: "string",
        description:
          "Root directory sessions/files are confined to in serve mode (default: cwd)",
      },
    },
  },
);

if (cli.flags.version) {
  // eslint-disable-next-line no-console
  console.log(CLI_VERSION);
  process.exit(0);
}

// Handle 'completion' subcommand before any prompting or API calls
if (cli.input[0] === "completion") {
  const shell = cli.input[1] || "bash";
  const scripts: Record<string, string> = {
    bash: `# bash completion for codex
_codex_completion() {
  local cur
  cur="\${COMP_WORDS[COMP_CWORD]}"
  COMPREPLY=( $(compgen -o default -o filenames -- "\${cur}") )
}
complete -F _codex_completion codex`,
    zsh: `# zsh completion for codex
#compdef codex

_codex() {
  _arguments '*:filename:_files'
}
_codex`,
    fish: `# fish completion for codex
complete -c codex -a '(_fish_complete_path)' -d 'file path'`,
  };
  const script = scripts[shell];
  if (!script) {
    // eslint-disable-next-line no-console
    console.error(`Unsupported shell: ${shell}`);
    process.exit(1);
  }
  // eslint-disable-next-line no-console
  console.log(script);
  process.exit(0);
}
// Show help if requested
if (cli.flags.help) {
  cli.showHelp();
}

// Handle config flag: open instructions file in editor and exit
if (cli.flags.config) {
  // Ensure configuration and instructions file exist
  try {
    loadConfig();
  } catch {
    // ignore errors
  }
  const filePath = INSTRUCTIONS_FILEPATH;
  const editor =
    process.env["EDITOR"] || (process.platform === "win32" ? "notepad" : "vi");
  spawnSync(editor, [filePath], { stdio: "inherit" });
  process.exit(0);
}

// ---------------------------------------------------------------------------
// API key handling
// ---------------------------------------------------------------------------
const fullContextMode = Boolean(cli.flags.fullContext);
const provider = cli.flags.provider;

let config = loadConfig(undefined, undefined, {
  cwd: process.cwd(),
  skipMemory: true,
  isFullContext: fullContextMode,
  provider: provider,
});

const model = cli.flags.model;
const imagePaths = cli.flags.image as Array<string> | undefined;
const allowedCommands = (cli.flags.allow as Array<string>) || [];

for (const cmdName of allowedCommands) {
  authorizeCommand(cmdName);
}

config = {
  ...config,
  model: model ?? config.model,
  provider: provider ?? config.provider,
  dryRun: Boolean(cli.flags.dryRun),
  allowAlwaysPatch: Boolean(cli.flags.allowAlwaysPatch),
  enableDeepThinking:
    cli.flags.think !== undefined
      ? Boolean(cli.flags.think)
      : config.enableDeepThinking,
  contextSize: cli.flags.contextSize ?? config.contextSize,
  temperature: cli.flags.temperature ?? config.temperature,
  topP: cli.flags.topP ?? config.topP,
  topK: cli.flags.topK ?? config.topK,
  maxTokens: cli.flags.maxTokens ?? config.maxTokens,
  seed: cli.flags.seed ?? config.seed,
  stop: (cli.flags.stop as Array<string>) ?? config.stop,
  presencePenalty: cli.flags.presencePenalty ?? config.presencePenalty,
  frequencyPenalty: cli.flags.frequencyPenalty ?? config.frequencyPenalty,
  repeatPenalty: cli.flags.repeatPenalty ?? config.repeatPenalty,
};

/**
 * Reads data from stdin, resolving the promise when the stream ends.
 *
 * @returns A promise that resolves to the content read from stdin, or an empty
 *          string if stdin is a TTY.
 */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    return "";
  }

  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");

    const onData = (chunk: string) => {
      data += chunk;
    };

    const onEnd = () => {
      process.stdin.removeListener("data", onData);
      resolve(data.trim());
    };

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);

    // Safety timeout for non-closed pipes
    setTimeout(onEnd, 1000);
  });
}

// Handle 'serve' subcommand: run an HTTP + SSE server instead of the TUI.
if (cli.input[0] === "serve") {
  const { runServeMode } = await import("./utils/serve.js");
  await runServeMode({
    config,
    port: (cli.flags.port as number | undefined) ?? 4096,
    host: (cli.flags.host as string | undefined) ?? "127.0.0.1",
    token: cli.flags.token as string | undefined,
    workspaceRoot: cli.flags.workspaceRoot as string | undefined,
    // S1: explicitly opt out of the secure default (local-only, no token).
    insecureLocal:
      Boolean(cli.flags["serve-insecure-local"]) ||
      Boolean(cli.flags["serveInsecureLocal"]),
  });
  onExit();
  process.exit(0);
}

let prompt = cli.input.join(cli.input.length > 1 ? "\n\n" : " ");

// In non-interactive mode, also check stdin for additional prompt content (e.g. IDE selection)
if (
  !process.stdin.isTTY &&
  !cli.flags.view &&
  !cli.flags.version &&
  !cli.flags.help &&
  cli.input[0] !== "completion"
) {
  const stdinPrompt = await readStdin();
  if (stdinPrompt) {
    // If we have both, separate them with double newlines
    prompt = prompt ? `${prompt}\n\n${stdinPrompt}` : stdinPrompt;
  }
}

if (cli.flags.recipe) {
  const recipeName = cli.flags.recipe.toLowerCase();
  const recipe = recipes.find(
    (r) =>
      r.name.toLowerCase() === recipeName ||
      r.name.toLowerCase().includes(recipeName),
  );
  if (recipe) {
    prompt = `Recipe: ${recipe.name}\n${recipe.prompt}\n\nUser Input: ${prompt}`;
  } else {
    // eslint-disable-next-line no-console
    console.error(`\n❌ Recipe "${cli.flags.recipe}" not found.`);
    // eslint-disable-next-line no-console
    console.log("\nAvailable recipes:");
    recipes.forEach((r) => console.log(`  - ${r.name}: ${r.description}`));
    process.exit(1);
  }
}

// Check for updates after loading config
// This is important because we write state file in the config dir
checkForUpdates().catch();

let rollout: AppRollout | undefined;

if (cli.flags.view) {
  const viewPath = cli.flags.view;
  const absolutePath = path.isAbsolute(viewPath)
    ? viewPath
    : path.join(process.cwd(), viewPath);
  try {
    const content = fs.readFileSync(absolutePath, "utf-8");
    rollout = JSON.parse(content) as AppRollout;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("Error reading rollout file:", error);
    process.exit(1);
  }
}

// If we are running in --fullcontext mode, do that and exit.
if (fullContextMode) {
  await runSinglePass({
    originalPrompt: prompt,
    config,
    rootPath: process.cwd(),
  });
  onExit();
  process.exit(0);
}

// If we are running in --quiet mode, do that and exit.
//
// Automatically enable quiet mode if standard input is not a TTY and a prompt
// is provided. This allows OpenCodex to be used in non-interactive
// environments like IDE build systems (e.g., Sublime Text) or shell pipes.
const quietMode =
  Boolean(cli.flags.quiet) || (!process.stdin.isTTY && Boolean(prompt));
const fullStdout = Boolean(cli.flags.fullStdout);

if (
  !process.stdin.isTTY &&
  !prompt &&
  !cli.flags.view &&
  !cli.flags.version &&
  !cli.flags.help &&
  cli.input[0] !== "completion"
) {
  // eslint-disable-next-line no-console
  console.error(
    "Error: Standard input is not a TTY and no prompt was provided.",
  );
  // eslint-disable-next-line no-console
  console.error(
    "Interactive mode requires a TTY. If you want to run in non-interactive mode, please provide a prompt.",
  );
  process.exit(1);
}

if (quietMode) {
  process.env["CODEX_QUIET_MODE"] = "1";
  if (!prompt || prompt.trim() === "") {
    // eslint-disable-next-line no-console
    console.error(
      'Quiet mode requires a prompt string, e.g.,: codex -q "Fix bug #123 in the foobar project"',
    );
    process.exit(1);
  }

  // Determine approval policy for quiet mode based on flags
  const quietApprovalPolicy: ApprovalPolicy =
    cli.flags.fullAuto ||
    cli.flags.dangerouslyAutoApproveEverything ||
    cli.flags.approvalMode === "full-auto"
      ? AutoApprovalMode.FULL_AUTO
      : cli.flags.autoEdit || cli.flags.approvalMode === "auto-edit"
        ? AutoApprovalMode.AUTO_EDIT
        : config.approvalMode || AutoApprovalMode.SUGGEST;

  await runQuietMode({
    prompt: prompt as string,
    imagePaths: imagePaths || [],
    approvalPolicy: quietApprovalPolicy,
    config,
    jsonMode: Boolean(cli.flags.json),
  });
  await flushRollout();
  onExit();
  process.exit(0);
}

// Default to the "suggest" policy.
// Determine the approval policy to use in interactive mode.
//
// Priority (highest → lowest):
// 1. --fullAuto – run everything automatically in a sandbox.
// 2. --dangerouslyAutoApproveEverything – run everything **without** a sandbox
//    or prompts.  This is intended for completely trusted environments.  Since
//    it is more dangerous than --fullAuto we deliberately give it lower
//    priority so a user specifying both flags still gets the safer behaviour.
// 3. --autoEdit – automatically approve edits, but prompt for commands.
// 4. config.approvalMode - use the approvalMode setting from ~/.open-codex/config.json.
// 5. Default – suggest mode (prompt for everything).

const approvalPolicy: ApprovalPolicy =
  cli.flags.fullAuto ||
  cli.flags.dangerouslyAutoApproveEverything ||
  cli.flags.approvalMode === "full-auto"
    ? AutoApprovalMode.FULL_AUTO
    : cli.flags.autoEdit || cli.flags.approvalMode === "auto-edit"
      ? AutoApprovalMode.AUTO_EDIT
      : config.approvalMode || AutoApprovalMode.SUGGEST;

if (process.stdin.isTTY) {
  process.stdout.write("Loading OpenCodex... \r");
}

const instance = render(
  <App
    prompt={prompt}
    config={config}
    rollout={rollout}
    imagePaths={imagePaths}
    approvalPolicy={approvalPolicy}
    fullStdout={fullStdout}
    onShutdown={(model, items) => {
      const stats = approximateTokensUsed(model, items);
      if (stats) {
        const { total, cost } = stats;
        const costString = cost.toLocaleString(undefined, {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 4,
        });
        // eslint-disable-next-line no-console
        console.log(`\n--- Session Stats ---`);
        // eslint-disable-next-line no-console
        console.log(`Tokens: ${total}`);
        // eslint-disable-next-line no-console
        console.log(`Cost:   ${costString}`);
        // eslint-disable-next-line no-console
        console.log(`---------------------`);
      }
    }}
  />,
  {
    patchConsole: process.env["DEBUG"] ? false : true,
    // Prevents "Raw mode is not supported" errors in non-TTY environments like IDE panels.
    // We only enable stdin if it's a real TTY.
    stdin: process.stdin.isTTY
      ? process.stdin
      : (new Readable({
          read() {},
        }) as any),
  },
);
setInkRenderer(instance);

function formatChatCompletionMessageParamForQuietMode(
  item: ChatCompletionMessageParam,
  jsonMode: boolean,
): string {
  if (jsonMode) {
    return JSON.stringify(item);
  }
  const parts: Array<string> = [];
  const content =
    typeof item.content === "string"
      ? item.content
      : Array.isArray(item.content)
        ? item.content
            .map((c) => {
              if (c.type === "text") {
                return c.text;
              }
              if (c.type === "image_url") {
                return "<Image>";
              }
              if (c.type === "file") {
                return "File";
              }
              if (c.type === "refusal") {
                return c.refusal;
              }
              return "?";
            })
            .join(" ")
        : "";

  if (content) {
    if (item.role === "tool" && !("tool_calls" in item)) {
      const prefix: Array<string> = [];
      const { output, metadata } = parseToolCallOutput(content);
      if (typeof metadata?.exit_code === "number") {
        prefix.push(`code: ${metadata.exit_code}`);
      }
      if (typeof metadata?.duration_seconds === "number") {
        prefix.push(`duration: ${metadata.duration_seconds}s`);
      }
      parts.push(
        `[Tool Result]${
          prefix.length > 0 ? ` (${prefix.join(", ")})` : ""
        }\n${output}`,
      );
    } else {
      const roleLabel =
        item.role === "assistant"
          ? "Assistant"
          : item.role === "user"
            ? "User"
            : item.role;

      let displayContent = content;
      if (item.role === "user" && content.length > 200) {
        const lines = content.split("\n");
        const firstLine = lines[0]?.trim() || "";
        displayContent = `${firstLine.slice(0, 100)}${firstLine.length > 100 ? "..." : ""} (${lines.length} lines, ${content.length} chars)`;
      }

      parts.push(`[${roleLabel}] ${displayContent}`);
    }
  }
  if ("tool_calls" in item && item.tool_calls) {
    for (const toolCall of item.tool_calls) {
      const details = parseToolCallChatCompletion(toolCall);
      if (details) {
        parts.push(`$ Running ${details.cmdReadableText}...`);
      } else {
        parts.push(
          `$ Running ${(toolCall as any).function?.name || "unknown"}...`,
        );
      }
    }
  }
  if (parts.length > 0) {
    return parts.join("\n");
  }
  return JSON.stringify(item);
}

async function runQuietMode({
  prompt,
  imagePaths,
  approvalPolicy,
  config,
  jsonMode,
}: {
  prompt: string;
  imagePaths: Array<string>;
  approvalPolicy: ApprovalPolicy;
  config: AppConfig;
  jsonMode: boolean;
}): Promise<void> {
  let prevItems: Array<ChatCompletionMessageParam> = [];

  // Try to load the latest session to support multi-turn conversations
  try {
    const rollouts = await loadRollouts();
    if (rollouts.length > 0 && rollouts[0]?.path) {
      const latest = await loadRollout(rollouts[0].path);
      if (latest) {
        prevItems = latest.items;
        if (latest.session?.id) {
          setSessionId(latest.session.id);
        }
      }
    }
  } catch (err) {
    if (isLoggingEnabled()) {
      log(`[quiet-mode] Failed to load latest session: ${err}`);
    }
  }

  const pluginManager = new PluginManager();
  await pluginManager.loadPlugins(config.plugins);

  const skillSearchPaths = config.skills?.paths?.length
    ? config.skills.paths
    : SkillManager.getDefaultSearchPaths(process.cwd());
  const skillManager = new SkillManager(pluginManager, skillSearchPaths);
  await skillManager.loadSkills();

  const exit = async () => {
    await pluginManager.disposeAll();
    await skillManager.disposeAll();
    onExit();
    process.exit(0);
  };

  process.on("SIGINT", () => exit());
  process.on("SIGQUIT", () => exit());
  process.on("SIGTERM", () => exit());

  const agent = new AgentLoop({
    model: config.model,
    config: config,
    instructions: config.instructions,
    approvalPolicy,
    pluginManager,
    onItem: (item: ChatCompletionMessageParam) => {
      // eslint-disable-next-line no-console
      console.log(formatChatCompletionMessageParamForQuietMode(item, jsonMode));
    },
    onLoading: () => {
      /* intentionally ignored in quiet mode */
    },
    getCommandConfirmation: (
      _command: Array<string>,
    ): Promise<CommandConfirmation> => {
      // In quiet mode, default to NO_CONTINUE, except when in full-auto mode
      const reviewDecision =
        approvalPolicy === AutoApprovalMode.FULL_AUTO
          ? ReviewDecision.YES
          : ReviewDecision.NO_CONTINUE;
      return Promise.resolve({ review: reviewDecision });
    },
    onReset: () => {
      /* intentionally ignored in quiet mode */
    },
  });

  const inputItem = await createInputItem(prompt, imagePaths);
  await agent.run([inputItem], prevItems);
}

// ---------------------------------------------------------------------------
// Fallback for Ctrl‑C when stdin is in raw‑mode
// ---------------------------------------------------------------------------

if (process.stdin.isTTY) {
  // Ensure we do not leave the terminal in raw mode if the user presses
  // Ctrl‑C while some other component has focus and Ink is intercepting
  // input. Node does *not* emit a SIGINT in raw‑mode, so we listen for the
  // corresponding byte (0x03) ourselves and trigger a graceful shutdown.
  const onRawData = (data: Buffer | string): void => {
    const str = Buffer.isBuffer(data) ? data.toString("utf8") : data;
    if (str === "\u0003") {
      // In interactive mode, re-emit SIGINT so the handler in main() runs
      process.kill(process.pid, "SIGINT");
    }
  };
  process.stdin.on("data", onRawData);
}

// Ensure terminal clean‑up always runs, even when other code calls
// `process.exit()` directly.
process.once("exit", onExit);
