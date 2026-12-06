import type { GroupedResponseItem } from "./use-message-grouping.js";
import type {
  ExtendedChatCompletionMessageParam,
  MessageStatus,
} from "../../app";
import type { CommandReviewDetails } from "../../utils/parsers";
import type { Theme, ThemeColor } from "../../utils/theme.js";
import { chalkFor } from "../../utils/theme.js";
import type { TerminalRendererOptions } from "marked-terminal";
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
} from "openai/resources/chat/completions.mjs";
import type { ResponseReasoningItem } from "openai/resources/responses/responses";

import { TerminalImage } from "./terminal-image.js";
import { formatCommandForDisplay } from "../../format-command.js";
import { useTerminalSize } from "../../hooks/use-terminal-size";
import { parseStateSnapshot } from "../../utils/agent/state-manager.js";
import {
  TOOL_APPLY_PATCH,
  TOOL_SHELL,
} from "../../utils/agent/tool-constants.js";
import { SafeText } from "../../utils/ink-safe.js";
import {
  parseToolCallOutput,
  parseToolCallArguments,
} from "../../utils/parsers";
import { extractReasoningParts } from "../../utils/reasoning.js";
import { getSyntaxTheme } from "../../utils/theme.js";
import Spinner from "../vendor/ink-spinner.js";
import chalk, { type ForegroundColorName } from "chalk";
import { highlight as syntaxHighlight } from "cli-highlight";
import { Box, Text, useInput } from "ink";
import { parse } from "marked";
import TerminalRenderer from "marked-terminal";
import { fileURLToPath } from "node:url";
import React, { useMemo, useState } from "react";
import { useInterval } from "use-interval";

export function getCommandReviewDetails(
  toolCall: ChatCompletionMessageToolCall,
): CommandReviewDetails | undefined {
  if (!toolCall || toolCall.type !== "function" || !toolCall.function) {
    return undefined;
  }

  const result = parseToolCallArguments(toolCall.function.arguments);
  if (!result.success) {
    return {
      cmd: [],
      cmdReadableText: toolCall.function.arguments,
    };
  }

  if (!result.multiCall && result.args) {
    const cmd = result.args.cmd;
    if (cmd) {
      const cmdReadableText = formatCommandForDisplay(cmd);
      return {
        cmd,
        cmdReadableText,
      };
    }
  }

  return {
    cmd: [],
    cmdReadableText: `${toolCall.function.name} ${toolCall.function.arguments}`,
  };
}

/**
 * A lightweight alternative to the full Markdown component.
 * Used during streaming to avoid the overhead of a full Markdown parser (marked)
 * on every single token chunk.
 */
export const LiteMarkdown = React.memo(function LiteMarkdown({
  children,
  theme,
}: {
  children: string;
  theme: Theme;
}) {
  const [frameCount, setFrameCount] = useState(0);

  // Subtle animation for streaming "pulse"
  useInterval(() => {
    setFrameCount((f) => f + 1);
  }, 100);

  const parts = useMemo(() => {
    const regex = /```(\w+)?\n([\s\S]*?)(?:```|$)/g;
    const result: Array<{
      type: "text" | "code";
      content: string;
      lang?: string;
    }> = [];
    let lastIndex = 0;
    let match;

    while ((match = regex.exec(children)) !== null) {
      if (match.index > lastIndex) {
        result.push({
          type: "text",
          content: children.slice(lastIndex, match.index),
        });
      }
      result.push({ type: "code", lang: match[1], content: match[2]! });
      lastIndex = regex.lastIndex;
    }

    if (lastIndex < children.length) {
      result.push({ type: "text", content: children.slice(lastIndex) });
    }

    return result;
  }, [children]);

  return (
    <Box flexDirection="column" width="100%">
      {parts.map((part, i) => {
        if (part.type === "code") {
          return (
            <Box
              key={i}
              flexDirection="column"
              borderStyle="single"
              borderRight={false}
              borderTop={false}
              borderBottom={false}
              borderLeftColor={theme.accent}
              paddingLeft={2}
              marginY={1}
              width="100%"
            >
              <Box justifyContent="space-between" marginBottom={0}>
                <Text color={theme.accent} bold italic>
                  {part.lang?.toUpperCase() || "CODE"}
                </Text>
              </Box>
              <Text>{part.content}</Text>
            </Box>
          );
        }

        // Highlight the "tail" of the text to simulate a pulse/glow during streaming
        const content = part.content;
        const tailSize = 10;
        if (content.length > tailSize && frameCount % 2 === 0) {
          const head = content.slice(0, -tailSize);
          const tail = content.slice(-tailSize);
          return (
            <Text key={i}>
              {head}
              <Text color={theme.highlight} bold>
                {tail}
              </Text>
            </Text>
          );
        }

        return <Text key={i}>{content}</Text>;
      })}
    </Box>
  );
});

export type MarkdownProps = TerminalRendererOptions & {
  children: string;
  isActive?: boolean;
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
};

export function Markdown({
  children,
  theme,
  isActive = false,
  isCollapsed = false,
  onToggleCollapse,
  ...options
}: MarkdownProps & { theme: Theme }): React.ReactElement {
  const size = useTerminalSize();

  const contentToRender = useMemo(() => {
    if (isCollapsed) {
      const lines = children.split("\n");
      const head = lines.slice(0, 5).join("\n");
      return `${head}\n... (collapsed, ${lines.length - 5} more lines)`;
    }
    return children;
  }, [children, isCollapsed]);

  const renderedParts = React.useMemo(() => {
    try {
      const renderer = new TerminalRenderer({
        ...options,
        width: Math.max(size.columns - 4, 20),
        tab: 2,
        highlight: (code: string, lang: string) => {
          try {
            return syntaxHighlight(code, {
              language: lang,
              ignoreIllegals: true,
              theme: getSyntaxTheme(theme),
            });
          } catch {
            return code;
          }
        },
        // Enhanced styling
        heading: chalkFor(theme.assistant)?.bold || chalk.bold,
        firstHeading:
          chalkFor(theme.assistant)?.bold?.underline || chalk.bold.underline,
        strong: chalk.bold,
        em: chalk.italic,
        codespan: chalkFor(theme.highlight),
        link: chalkFor(theme.highlight).underline,
        href: chalkFor(theme.highlight).underline,
        code: chalk.reset,
        tableOptions: {
          style: {
            head: [theme.highlight, "bold"],
            border: [theme.dim],
          },
        },
      } as any);

      const parsed = parse(children, {
        async: false,
        gfm: true,
        breaks: true,
        renderer: renderer as any,
      });

      if (typeof parsed !== "string" || !parsed) {
        return [{ type: "text", content: children }];
      }

      // 1. Identify and extract code blocks before generic markdown processing
      // This regex looks for fenced code blocks in the original markdown
      const codeBlockRegex = /```(\w+)?\n([\s\S]*?)(?:```|$)/g;
      const codeBlocks: Array<{
        lang: string;
        content: string;
        placeholder: string;
      }> = [];
      let codeMatch;
      let tempMarkdown = children;
      let placeholderIndex = 0;

      while ((codeMatch = codeBlockRegex.exec(children)) !== null) {
        const lang = codeMatch[1] || "plaintext";
        const content = codeMatch[2]!;
        const placeholder = `CID_CB_PLACEHOLDER_${placeholderIndex}`;

        // Render the code block content with syntax highlighting now
        let renderedCode = content;
        try {
          renderedCode = syntaxHighlight(content, {
            language: lang,
            ignoreIllegals: true,
            theme: getSyntaxTheme(theme),
          });
        } catch {
          /* use raw */
        }

        codeBlocks.push({ lang, content: renderedCode, placeholder });
        // Replace the whole block in original markdown with a placeholder
        tempMarkdown = tempMarkdown.replace(codeMatch[0], placeholder);
        placeholderIndex++;
      }

      // 2. Render the markdown (with placeholders) via TerminalRenderer
      const renderedMarkdown = parse(tempMarkdown, {
        async: false,
        gfm: true,
        breaks: true,
        renderer: renderer as any,
      });

      if (typeof renderedMarkdown !== "string") {
        return [{ type: "text", content: children }];
      }

      // Enhanced Task List Rendering
      const taskListFixed = renderedMarkdown
        .replace(
          /^[ \t]*[*+-][ \t]+\[x\][ \t]+/gim,
          chalkFor(theme.success)("✓ "),
        )
        .replace(/^[ \t]*[*+-][ \t]+\[ \][ \t]+/gim, chalkFor(theme.dim)("○ "))
        .replace(
          /(\n)[ \t]{2,}[*+-][ \t]+\[x\][ \t]+/gim,
          `$1  ${chalkFor(theme.success)("✓ ")}`,
        )
        .replace(
          /(\n)[ \t]{2,}[*+-][ \t]+\[ \][ \t]+/gim,
          `$1  ${chalkFor(theme.dim)("○ ")}`,
        );

      // 3. Split the rendered text back into parts by finding our placeholders
      const parts: Array<{
        type: "text" | "code";
        content: string;
        lang?: string;
      }> = [];

      // Use a regex to split by any of our placeholders
      const placeholderRegex = /CID_CB_PLACEHOLDER_(\d+)/g;
      let lastIndex = 0;
      let pMatch;

      while ((pMatch = placeholderRegex.exec(taskListFixed)) !== null) {
        if (pMatch.index > lastIndex) {
          parts.push({
            type: "text",
            content: taskListFixed.slice(lastIndex, pMatch.index),
          });
        }

        const idx = parseInt(pMatch[1]!, 10);
        const cb = codeBlocks[idx];
        if (cb) {
          parts.push({ type: "code", lang: cb.lang, content: cb.content });
        }

        lastIndex = placeholderRegex.lastIndex;
      }

      if (lastIndex < taskListFixed.length) {
        parts.push({ type: "text", content: taskListFixed.slice(lastIndex) });
      }

      return parts;
    } catch (e) {
      return [{ type: "text", content: contentToRender }]; // Use contentToRender here
    }
  }, [contentToRender, size.columns, theme]); // Rerender when contentToRender changes

  return (
    <Box flexDirection="column" width="100%">
      {renderedParts.map((part: any, i) => {
        if (part.type === "code") {
          return (
            <Box
              key={i}
              flexDirection="column"
              borderStyle="single"
              borderRight={false}
              borderTop={false}
              borderBottom={false}
              borderLeftColor={theme.accent}
              paddingLeft={2}
              marginY={1}
              width="100%"
            >
              <Box justifyContent="space-between" marginBottom={0}>
                <Text color={theme.accent} bold italic>
                  {part.lang?.toUpperCase() || "CODE"}
                </Text>
              </Box>
              <Text>{part.content}</Text>
            </Box>
          );
        }
        return <Text key={i}>{part.content}</Text>;
      })}
    </Box>
  );
}

function getToolDisplayInfo(message: ChatCompletionMessageToolCall) {
  const details = getCommandReviewDetails(message);
  const toolName = (message as any)?.function?.name || "";
  const rawArgs = (message as any)?.function?.arguments || "{}";

  let args: any = {};
  try {
    args = JSON.parse(rawArgs);
  } catch {
    // ignore
  }

  let label = "command";
  let icon = "⚙️";
  let color: ForegroundColorName = "cyanBright";
  let summary = details?.cmdReadableText;

  // Semantic mapping for tools
  if (toolName.includes("read_file_lines")) {
    label = "reading lines";
    icon = "📖";
    summary = `${args.path} [${args.start_line}-${args.end_line}]`;
  } else if (toolName.includes("read_file")) {
    label = "reading file";
    icon = "📄";
    summary = args.path;
  } else if (toolName.includes("write_file")) {
    label = "writing file";
    icon = "✍️";
    summary = args.path;
  } else if (toolName.includes("delete_file")) {
    label = "deleting file";
    icon = "🗑️";
    color = "redBright";
    summary = args.path;
  } else if (
    toolName.includes("list_directory") ||
    toolName.includes("list_files")
  ) {
    label = "listing";
    icon = "📂";
    summary = args.path || ".";
  } else if (toolName.includes("search_codebase")) {
    label = "searching";
    icon = "🔍";
    summary = `"${args.pattern || args.query}" ${
      args.path ? `in ${args.path}` : ""
    }`;
  } else if (toolName.includes(TOOL_APPLY_PATCH)) {
    label = "patching";
    icon = "🩹";
    summary = "applying changes";
  } else if (toolName === "web_search") {
    label = "searching web";
    icon = "🌐";
    color = "blueBright";
    summary = `"${args.query}"`;
  } else if (toolName === "fetch_url") {
    label = "fetching web";
    icon = "🌐";
    color = "blueBright";
    summary = args.url;
  } else if (toolName.includes("memory")) {
    label = "memory";
    icon = "🧠";
    color = "cyanBright";
    summary = args.fact || args.query || args.pattern || "maintenance";
  } else if (toolName === TOOL_SHELL) {
    label = "shell";
    icon = "🐚";
    summary = details?.cmdReadableText;
  }

  return { label, icon, color, summary, toolName, details };
}

export const TerminalChatResponseToolCallOutput = React.memo(
  function TerminalChatResponseToolCallOutput({
    content,
    fullStdout,
    toolCall,
    theme,
    isActive = false,
    // @ts-ignore - status is currently unused
    status,
  }: {
    content: string;
    fullStdout: boolean;
    toolCall?: ChatCompletionMessageToolCall;
    theme: Theme;
    isActive?: boolean;
    status?: MessageStatus;
  }) {
    const { output, metadata } = parseToolCallOutput(content);
    const { exit_code, duration_seconds, type, url, query, aborted } =
      metadata as any;

    const [isCollapsed, setIsCollapsed] = useState(() => {
      if (fullStdout) {
        return false;
      }
      const lines = output.trim().split("\n");
      return lines.length > 10;
    });

    useInput(
      (input, _key) => {
        if (!isActive) {
          return;
        }
        if (input === "c") {
          setIsCollapsed(!isCollapsed);
        }
      },
      { isActive },
    );

    const isDebug =
      process.env["DEBUG"] === "1" || process.env["NODE_ENV"] === "development";
    const isError =
      exit_code !== 0 && typeof exit_code !== "undefined" && !aborted;

    const {
      label: callLabel,
      icon,
      summary,
      toolName,
    } = useMemo(() => {
      if (toolCall) {
        return getToolDisplayInfo(toolCall);
      }
      return {
        label: "command",
        icon: "⚙️",
        summary: "",
        toolName: "",
      };
    }, [toolCall]);

    const metadataInfo = useMemo(
      () =>
        [
          typeof exit_code !== "undefined" ? `code: ${exit_code}` : "",
          typeof duration_seconds !== "undefined"
            ? `duration: ${duration_seconds}s`
            : "",
        ]
          .filter(Boolean)
          .join(", "),
      [exit_code, duration_seconds],
    );

    let label = "output";
    let labelColor: ThemeColor = theme.dim;
    let headerContent: string | undefined;

    if (type === "web_fetch") {
      label = "web fetch";
      labelColor = theme.highlight;
      headerContent = url;
    } else if (
      type === "web_search" ||
      type === "web_search_serper" ||
      type === "web_search_searxng"
    ) {
      label = "web search";
      labelColor = theme.highlight;
      headerContent = `query: ${query}`;
    }

    let displayedContent = output.trim();
    const lineCount = displayedContent.split("\n").length;
    const isLargeOutput = lineCount > 10 || displayedContent.length > 9000;

    if (isCollapsed) {
      const lines = displayedContent.split("\n");
      if (lines.length > 10) {
        const head = lines.slice(0, 10);
        const remaining = lines.length - 10;
        displayedContent = [
          ...head,
          chalkFor(theme.dim)(
            `▾ ${remaining} more lines${isActive ? " · c expand" : ""}`,
          ),
        ].join("\n");
      }
      // Truncate very long outputs
      if (displayedContent.length > 9000) {
        displayedContent =
          displayedContent.slice(0, 9000) +
          chalkFor(theme.dim)(
            `\n▾ ${output.length - 9000} more chars${isActive ? " · c expand" : ""}`,
          );
      }
    }

    const colorizedContent = useMemo(() => {
      if (aborted) {
        return chalk.italic.gray("Execution aborted by user.");
      }

      let language: string | undefined;
      if (toolName === "search_codebase" || toolName === "semantic_search") {
        language = "json";
      } else if (
        toolName === "read_file" ||
        toolName === "read_file_lines" ||
        toolName === "write_file"
      ) {
        try {
          const args = JSON.parse(
            (toolCall as any)?.function?.arguments || "{}",
          );
          const filePath = args.path || "";
          const extension = filePath.split(".").pop()?.toLowerCase();
          if (extension) {
            language = extension;
          }
        } catch {
          /* ignore */
        }
      }

      if (language) {
        try {
          return syntaxHighlight(displayedContent, {
            language,
            ignoreIllegals: true,
            theme: getSyntaxTheme(theme),
          });
        } catch {
          /* ignore */
        }
      }

      // Fallback: Check if it looks like a unified diff or our custom patch format
      const isPatch =
        displayedContent.includes("*** Begin Patch") ||
        displayedContent.includes("--- ") ||
        displayedContent.includes("+++ ");

      if (isPatch || toolName === TOOL_APPLY_PATCH) {
        return displayedContent
          .split("\n")
          .map((line) => {
            if (line.startsWith("+") && !line.startsWith("+++")) {
              return chalkFor(theme.success)(line);
            }
            if (line.startsWith("-") && !line.startsWith("---")) {
              return chalkFor(theme.error)(line);
            }
            if (line.startsWith("@@")) {
              return chalkFor(theme.highlight)(line);
            }
            return line;
          })
          .join("\n");
      }

      return displayedContent;
    }, [displayedContent, toolName, JSON.stringify(toolCall), aborted]);

    return (
      <Box
        flexDirection="column"
        gap={0}
        marginY={aborted ? 0 : 1}
        paddingLeft={1}
        borderStyle="single"
        borderRight={false}
        borderTop={false}
        borderBottom={false}
        borderLeftColor={
          status === "success"
            ? theme.success
            : status === "failure"
              ? theme.error
              : isError
                ? theme.error
                : aborted
                  ? theme.dim
                  : theme.divider
        }
      >
        {toolCall && (
          <Box
            gap={1}
            paddingX={1}
            marginBottom={(isDebug || isError) && !aborted ? 1 : 0}
          >
            <Text color={theme.toolIcon} bold>
              {icon}
            </Text>
            <Text color={theme.toolLabel} bold>
              {callLabel}
            </Text>
            <Text color={theme.dim} wrap="wrap">
              {summary}
            </Text>
          </Box>
        )}

        {(isError || isDebug) &&
          !aborted &&
          toolCall &&
          (toolCall as any).function && (
            <Box
              flexDirection="column"
              paddingLeft={3}
              paddingRight={1}
              marginBottom={1}
            >
              <Box gap={1}>
                <Text bold color={theme.dim}>
                  ARGS:
                </Text>
                <Text color={theme.dim} wrap="wrap">
                  {(toolCall as any).function.arguments}
                </Text>
              </Box>
            </Box>
          )}

        {!aborted && (
          <Box gap={1} paddingX={1}>
            <Text color={labelColor} bold wrap="wrap">
              {label}
            </Text>
            <Text color={theme.dim} wrap="wrap">
              {metadataInfo ? `(${metadataInfo})` : ""}
            </Text>
          </Box>
        )}
        {!aborted && headerContent && (
          <Box paddingX={1}>
            <Text italic color="cyanBright" wrap="wrap">
              {headerContent}
            </Text>
          </Box>
        )}
        <Box marginTop={!aborted && displayedContent ? 0 : 0} paddingX={1}>
          <SafeText
            color={
              !aborted && type !== "web_fetch" && type !== "web_search"
                ? theme.dim
                : undefined
            }
            wrap="wrap"
          >
            {colorizedContent || chalk.italic.gray("(no output)")}
          </SafeText>
        </Box>
        {!aborted && isLargeOutput && isActive && (
          <Box marginTop={0} paddingX={1} marginBottom={0}>
            <Text color={theme.dim}>
              {isCollapsed
                ? `▸ c expand ${lineCount - 10} more lines`
                : "▾ c collapse"}
            </Text>
          </Box>
        )}
      </Box>
    );
  },
);

export const TerminalChatResponseToolCall = React.memo(
  function TerminalChatResponseToolCall({
    message,
    // @ts-ignore - loading is currently unused but kept for future logic
    loading = false,
    theme,
    status = "running",
    durationSeconds,
  }: {
    message: ChatCompletionMessageToolCall;
    loading?: boolean;
    theme: Theme;
    status?: MessageStatus;
    durationSeconds?: number;
  }) {
    const { label, icon, summary, toolName, details } = useMemo(
      () => getToolDisplayInfo(message),
      [message],
    );

    const readableText = useMemo(() => {
      let text = details?.cmdReadableText || "";
      // If it's a huge patch or shell command during streaming, truncate it
      // to prevent terminal flickering and massive layout shifts.
      if (status === "running" && text.length > 500) {
        text = text.slice(0, 500) + "... (streaming)";
      }
      return text;
    }, [details?.cmdReadableText, status]);

    const borderColor = useMemo(() => {
      if (status === "success") {
        return theme.success;
      } else if (status === "failure") {
        return theme.error;
      } else {
        return theme.accent;
      }
    }, [status, theme]);

    const textColor = useMemo(() => {
      if (status === "success") {
        return theme.success;
      } else if (status === "failure") {
        return theme.error;
      } else {
        return theme.toolIcon;
      }
    }, [status, theme]);

    const isWrite = toolName === TOOL_APPLY_PATCH;
    const isExec = toolName === TOOL_SHELL;
    const riskColor = isWrite
      ? theme.error
      : isExec
        ? theme.warning
        : theme.success;

    return (
      <Box
        flexDirection="row"
        gap={1}
        marginY={1}
        paddingLeft={1}
        borderStyle="single"
        borderRight={false}
        borderTop={false}
        borderBottom={false}
        borderLeftColor={borderColor}
      >
        <Box flexDirection="column" gap={0}>
          <Box gap={1}>
            {status === "running" ? (
              <Spinner type="dots" color={theme.toolLabel} />
            ) : (
              <Text color={textColor} bold>
                {status === "success" ? "✓" : status === "failure" ? "✗" : icon}
              </Text>
            )}
            <Text color={theme.toolLabel} bold>
              {label}
            </Text>
            <Text color={theme.dim} wrap="wrap">
              {summary}
            </Text>
            {status !== "running" && (
              <Text color={riskColor}>
                {isWrite ? "· writes" : isExec ? "· exec" : "· read"}
              </Text>
            )}
            {status !== "running" &&
              typeof durationSeconds === "number" &&
              durationSeconds >= 0 && (
                <Text color={theme.dim}>
                  {durationSeconds >= 10
                    ? `· ${Math.round(durationSeconds)}s`
                    : `· ${durationSeconds.toFixed(1)}s`}
                </Text>
              )}
          </Box>
          {(status === "running" || readableText) &&
            (toolName === TOOL_SHELL || toolName === TOOL_APPLY_PATCH) && (
              <Box paddingLeft={2} marginTop={readableText ? 0 : 0}>
                <Text color={theme.shellCommand}>$ {readableText}</Text>
              </Box>
            )}
        </Box>
      </Box>
    );
  },
);

export const TerminalChatResponseMessage = React.memo(
  function TerminalChatResponseMessage({
    message,
    fullStdout,
    toolCallMap = new Map(),
    theme,
    model,
    showRole = true,
    disableMarkdown = false,
    isActive = false,
    isStreaming = false,
    // @ts-ignore - status is currently unused
    status,
  }: {
    message: ChatCompletionMessageParam;
    fullStdout?: boolean;
    toolCallMap?: Map<string, any>;
    theme: Theme;
    model?: string;
    showRole?: boolean;
    disableMarkdown?: boolean;
    isActive?: boolean;
    isStreaming?: boolean;
    status?: MessageStatus;
  }) {
    const [isCollapsed, setIsCollapsed] = useState(false);
    const [reasoningExpanded, setReasoningExpanded] = useState(false);
    const contentParts: Array<string> = [];
    const imagePaths: Array<string> = [];

    useInput(
      (input, _key) => {
        if (!isActive) {
          return;
        }
        if (input === "c") {
          setIsCollapsed(!isCollapsed);
        }
        if (input === "r" && !isStreaming) {
          setReasoningExpanded(!reasoningExpanded);
        }
      },
      { isActive },
    );

    const textContent =
      typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .map((p) =>
                p.type === "text"
                  ? p.text
                  : p.type === "refusal"
                    ? p.refusal
                    : "",
              )
              .join("")
          : "";

    // Capture reasoning_content (o1/o3/etc.) as a <thought> block — but only if
    // the model didn't already embed <thought>/<plan> tags in the visible text.
    // Some providers send reasoning in both places, which would double-print it.
    const alreadyHasReasoningTags =
      /<(thought|think|thinking|plan|roadmap)/i.test(textContent);
    if ((message as any).reasoning_content && !alreadyHasReasoningTags) {
      contentParts.push(
        `<thought>${(message as any).reasoning_content}</thought>`,
      );
    }

    contentParts.push(textContent);

    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "image_url") {
          const url = (part as any).image_url?.url || "";
          if (url.startsWith("file://")) {
            imagePaths.push(fileURLToPath(url));
          }
          contentParts.push(`<Image />`);
        }
        if (part.type === "file") {
          contentParts.push(`<File />`);
        }
      }
    }
    const content = contentParts.join("");
    const lineCount = content.split("\n").length;
    const isLargeOutput = lineCount > 10 || content.length > 9000;

    if (content.length === 0 && imagePaths.length === 0) {
      return null;
    }
    if (message.role === "tool" && !("tool_calls" in message)) {
      // Find the original tool call that this output corresponds to
      const toolCallId = (message as any).tool_call_id;
      const toolCall = toolCallMap.get(toolCallId);

      return (
        <TerminalChatResponseToolCallOutput
          content={content}
          fullStdout={!!fullStdout}
          toolCall={toolCall}
          theme={theme}
          isActive={isActive}
        />
      );
    }

    // Extract <thought>/<think>/<thinking> and <plan>/<roadmap> blocks.
    // During streaming (isStreaming) the live reasoning is shown by the input
    // indicator, so we strip it from the answer text here but do NOT render it
    // inline below (see the `!isStreaming` guards) to avoid double printing.
    const { displayContent, thoughts, plans } = extractReasoningParts(content);

    const hasThoughts = thoughts.length > 0;
    const hasPlans = plans.length > 0;
    const hasContent = displayContent.trim().length > 0;
    const hasImages = imagePaths.length > 0;

    const roleColor =
      message.role === "assistant" ? theme.assistant : theme.user;
    const isAssistant = message.role === "assistant";

    if (isCollapsed) {
      return (
        <Box flexDirection="column" paddingLeft={2} marginY={1}>
          <Box gap={1}>
            <Text color={roleColor} bold>
              {isAssistant ? "◆ codex" : "◇ you"}
            </Text>
            <Text color={theme.dim} italic>
              (collapsed · press c to expand)
            </Text>
          </Box>
          <Text color={theme.dim} italic>
            {displayContent.slice(0, 100).replace(/\n/g, " ")}
            {displayContent.length > 100 ? "…" : ""}
          </Text>
        </Box>
      );
    }

    return (
      <Box flexDirection="column" paddingLeft={isAssistant ? 0 : 0}>
        {showRole &&
          (hasContent ||
            hasThoughts ||
            hasPlans ||
            (!hasThoughts && !hasPlans)) && (
            <Box gap={1} marginBottom={1} marginTop={1}>
              <Text color={roleColor} bold>
                {isAssistant ? "◆ codex" : "◇ you"}
              </Text>
              {isAssistant && model && (
                <Text color={theme.dim} italic>
                  {model}
                </Text>
              )}
            </Box>
          )}
        {hasImages && (
          <Box flexDirection="row" gap={2} marginY={1}>
            {imagePaths.map((p, i) => (
              <TerminalImage key={i} path={p} width={20} />
            ))}
          </Box>
        )}
        {!isStreaming &&
          thoughts.map((thought, i) => {
            const snapshot = parseStateSnapshot(thought);
            const cleanThought = thought
              .replace(/<state_snapshot>[\s\S]*?<\/state_snapshot>/gim, "")
              .trim();

            if (!cleanThought && !snapshot) {
              return null;
            }

            return (
              <Box
                key={i}
                flexDirection="column"
                paddingLeft={1}
                borderStyle="single"
                borderRight={false}
                borderTop={false}
                borderBottom={false}
                borderLeftColor={theme.thought}
                marginTop={1}
                marginBottom={1}
              >
                {snapshot?.overall_goal && (
                  <Box marginBottom={1} flexDirection="column">
                    <Text bold color={theme.highlight}>
                      ▸ mission
                    </Text>
                    <Text color={theme.dim}> {snapshot.overall_goal}</Text>
                    {snapshot.active_constraints &&
                      snapshot.active_constraints.length > 0 && (
                        <Box flexDirection="column" marginTop={0}>
                          <Text bold color={theme.dim}>
                            constraints:
                          </Text>
                          {snapshot.active_constraints.map((c, ci) => (
                            <Text key={ci} color={theme.dim}>
                              {" "}
                              • {c}
                            </Text>
                          ))}
                        </Box>
                      )}
                    {snapshot.key_knowledge &&
                      snapshot.key_knowledge.length > 0 && (
                        <Box flexDirection="column" marginTop={0}>
                          <Text bold color={theme.dim}>
                            knowledge:
                          </Text>
                          {snapshot.key_knowledge.map((k, ki) => (
                            <Text key={ki} color={theme.dim}>
                              {" "}
                              • {k}
                            </Text>
                          ))}
                        </Box>
                      )}
                    {snapshot.task_state && snapshot.task_state.length > 0 && (
                      <Box flexDirection="column" marginTop={0}>
                        <Text bold color={theme.dim}>
                          progress:
                        </Text>
                        {snapshot.task_state.map((t, ti) => (
                          <Text key={ti} color={theme.dim}>
                            {" "}
                            • {t}
                          </Text>
                        ))}
                      </Box>
                    )}
                  </Box>
                )}
                {reasoningExpanded ? (
                  cleanThought && (
                    <Box flexDirection="column">
                      <Text color={theme.thought} bold>
                        ▾ thought
                        <Text color={theme.dim}> r collapse</Text>
                      </Text>
                      <Box paddingLeft={1}>
                        <Markdown theme={theme}>{cleanThought}</Markdown>
                      </Box>
                    </Box>
                  )
                ) : (
                  <Text color={theme.dim}>
                    ▸ thought
                    <Text color={theme.dim}> r expand</Text>
                  </Text>
                )}
              </Box>
            );
          })}
        {!isStreaming &&
          hasPlans &&
          plans.map((plan, i) => (
            <Box
              key={i}
              flexDirection="row"
              gap={1}
              paddingLeft={1}
              borderStyle="single"
              borderRight={false}
              borderTop={false}
              borderBottom={false}
              borderLeftColor={theme.plan}
              marginTop={1}
              marginBottom={1}
            >
              <Box flexDirection="column">
                <Text bold color={theme.plan}>
                  {reasoningExpanded ? "▾ plan" : "▸ plan"}
                  <Text color={theme.dim}>
                    {" "}
                    r {reasoningExpanded ? "collapse" : "expand"}
                  </Text>
                </Text>
                {reasoningExpanded && <Markdown theme={theme}>{plan}</Markdown>}
              </Box>
            </Box>
          ))}
        {hasContent && (
          <Box flexDirection="column" paddingLeft={2}>
            {isAssistant && isActive && !disableMarkdown && (
              <Box marginBottom={0}>
                <Text color={theme.dim}>
                  {isCollapsed ? "▸ c expand" : "▾ c collapse"}
                </Text>
              </Box>
            )}
            {isAssistant ? (
              disableMarkdown ? (
                <LiteMarkdown theme={theme}>
                  {displayContent.trim()}
                </LiteMarkdown>
              ) : (
                <Markdown
                  theme={theme}
                  isActive={isActive}
                  isCollapsed={isCollapsed}
                  onToggleCollapse={() => setIsCollapsed(!isCollapsed)}
                >
                  {displayContent.trim()}
                </Markdown>
              )
            ) : (
              <Text color={theme.user}>{displayContent.trim()}</Text>
            )}
            {disableMarkdown && (
              <Box gap={1}>
                <Spinner type="dots" color={theme.highlight} />
              </Box>
            )}
            {isAssistant && isLargeOutput && isActive && (
              <Box marginTop={0} paddingX={0} marginBottom={0}>
                <Text color={theme.dim}>
                  {isCollapsed
                    ? `▸ c expand ${lineCount - 10} more lines`
                    : "▾ c collapse"}
                </Text>
              </Box>
            )}
          </Box>
        )}
      </Box>
    );
  },
);

export function TerminalChatResponseReasoning({
  message,
  theme,
}: {
  message: ResponseReasoningItem & { duration_ms?: number };
  theme: Theme;
}): React.ReactElement | null {
  // prefer the real duration if present
  const thinkingTime = message.duration_ms
    ? Math.round(message.duration_ms / 1000)
    : Math.max(
        1,
        Math.ceil(
          (message.summary || [])
            .map((t) => t.text.length)
            .reduce((a, b) => a + b, 0) / 300,
        ),
      );
  if (thinkingTime <= 0) {
    return null;
  }

  return (
    <Box gap={1} flexDirection="column">
      <Box gap={1}>
        <Text bold color="magenta">
          thinking
        </Text>
        <Text dimColor>for {thinkingTime}s</Text>
      </Box>
      {message.summary?.map((summary, key) => {
        const s = summary as { headline?: string; text: string };
        return (
          <Box key={key} flexDirection="column">
            {Boolean(s.headline) && <Text bold>{s.headline}</Text>}
            <Markdown theme={theme}>{s.text}</Markdown>
          </Box>
        );
      })}
    </Box>
  );
}

function TerminalChatResponseToolBatch({
  group,
  toolCallMap,
  fullStdout,
  theme,
  isActive = false,
}: {
  group: GroupedResponseItem;
  toolCallMap: Map<string, any>;
  fullStdout: boolean;
  theme: Theme;
  isActive?: boolean;
}) {
  const [isCollapsed, setIsCollapsed] = useState(false);
  const items = group.items;
  const isLargeBatch = items.length > 3;

  useInput(
    (input, _key) => {
      if (!isActive) {
        return;
      }
      if (input === "c") {
        setIsCollapsed(!isCollapsed);
      }
    },
    { isActive },
  );

  return (
    <Box flexDirection="column" gap={0} marginY={0}>
      <Box gap={1} marginBottom={0} marginLeft={2}>
        <Text color={theme.dim} bold>
          {isCollapsed ? "▸" : "▾"} batch · {items.length} ops
          {isActive && (
            <Text color={theme.dim}>
              {" "}
              c {isCollapsed ? "expand" : "collapse"}
            </Text>
          )}
        </Text>
      </Box>
      {!isCollapsed && (
        <Box flexDirection="column" gap={0}>
          {items.map((item, i) => {
            // Heuristic: If it's a large batch, show a compact summary for early items
            if (isLargeBatch && i < items.length - 3) {
              const toolCallId = (item as any).tool_call_id;
              const toolCall = toolCallMap.get(toolCallId);
              const { icon, label, summary } = toolCall
                ? getToolDisplayInfo(toolCall)
                : { icon: "⚙️", label: "tool", summary: "" };
              const { metadata } = parseToolCallOutput(
                (item as any).content as string,
              );
              const isError =
                metadata.exit_code !== 0 &&
                typeof metadata.exit_code !== "undefined";

              return (
                <Box key={i} gap={1} paddingLeft={2}>
                  <Text color={isError ? theme.error : theme.dim}>
                    {isError ? "❌" : "✅"}
                  </Text>
                  <Text color={theme.dim}>
                    {icon} {label}
                  </Text>
                  <Text color={theme.dim} italic>
                    {summary}
                  </Text>
                </Box>
              );
            }

            return (
              <TerminalChatResponseMessage
                key={i}
                message={item as any}
                fullStdout={fullStdout}
                toolCallMap={toolCallMap}
                theme={theme}
                isActive={isActive}
              />
            );
          })}
        </Box>
      )}
    </Box>
  );
}

function TerminalChatResponseItem({
  item,
  group,
  fullStdout = false,
  toolCallMap = new Map(),
  // @ts-ignore - loading is currently unused but kept for future logic
  loading = false,
  theme,
  model,
  showRole = true,
  previousRole,
  isStreaming = false,
  isActive = false,
  status,
}: {
  item?: ExtendedChatCompletionMessageParam;
  group?: GroupedResponseItem;
  fullStdout?: boolean;
  toolCallMap?: Map<string, any>;
  loading?: boolean;
  theme: Theme;
  model: string;
  showRole?: boolean;
  previousRole?: string;
  isStreaming?: boolean;
  isActive?: boolean;
  status?: MessageStatus;
}): React.ReactElement {
  if (group) {
    return (
      <TerminalChatResponseToolBatch
        group={group}
        fullStdout={fullStdout}
        toolCallMap={toolCallMap}
        theme={theme}
        isActive={isActive}
      />
    );
  }

  if (!item) {
    return <></>;
  }

  // Suppress role if:
  // 1. Explicitly disabled (showRole=false)
  // 2. Previous role is the same as current role
  // 3. Previous role was 'tool' and current is 'assistant' (merges tool output with assistant text)
  const currentShowRole =
    showRole &&
    previousRole !== item.role &&
    !(previousRole === "tool" && item.role === "assistant");

  switch (item.role) {
    case "user":
      return (
        <TerminalChatResponseMessage
          message={item}
          theme={theme}
          showRole={currentShowRole}
          isActive={isActive}
        />
      );
    case "assistant":
      return (
        <>
          <TerminalChatResponseMessage
            message={item}
            theme={theme}
            model={model}
            showRole={currentShowRole}
            disableMarkdown={isStreaming}
            isStreaming={isStreaming}
            isActive={isActive}
          />
          {item.tool_calls?.map((toolCall, i) => {
            // Pair this call with its tool result (if already arrived) to
            // surface per-call duration in the header.
            let durationSeconds: number | undefined;
            const paired = toolCallMap.get(toolCall.id);
            if (
              paired &&
              "content" in paired &&
              typeof paired.content === "string"
            ) {
              try {
                const parsed = parseToolCallOutput(paired.content);
                const secs = (parsed.metadata as any)?.duration_seconds;
                if (typeof secs === "number") {
                  durationSeconds = secs;
                }
              } catch {
                /* not JSON — ignore */
              }
            }
            return (
              <TerminalChatResponseToolCall
                key={i}
                message={toolCall}
                loading={loading}
                theme={theme}
                status={(toolCall as any).status}
                durationSeconds={durationSeconds}
              />
            );
          })}
        </>
      );
    case "tool":
      return (
        <TerminalChatResponseMessage
          message={item}
          fullStdout={fullStdout}
          toolCallMap={toolCallMap}
          theme={theme}
          model={model}
          showRole={false}
          isActive={isActive}
          status={status}
        />
      );
    default:
      break;
  }
  // Fallback for any other message type
  return <TerminalChatResponseGenericMessage message={item} />;
}

export default React.memo(TerminalChatResponseItem);

export function TerminalChatResponseGenericMessage({
  message,
}: {
  message: ChatCompletionMessageParam;
}): React.ReactElement {
  // For generic messages, we'll just stringify and show the content
  return <Text>{JSON.stringify(message, null, 2)}</Text>;
}
