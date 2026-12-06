import type { Theme } from "../../utils/theme.js";

import { log, isLoggingEnabled } from "../../utils/agent/log.js";
import Spinner from "../vendor/ink-spinner.js";
import { Box, Text, useInput, useStdin } from "ink";
import React, { useState } from "react";
import { useInterval } from "use-interval";

const thinkingTexts = [
  "Thinking",
  "Consulting the rubber duck",
  "Maximizing paperclips",
  "Reticulating splines",
  "Immanentizing the Eschaton",
  "Thinking about thinking",
  "Spinning in circles",
  "Counting dust specks",
  "Updating priors",
  "Feeding the utility monster",
  "Taking off",
  "Wireheading",
  "Counting to infinity",
  "Staring into the Basilisk",
  "Negotiating acausal trades",
  "Searching the library of babel",
  "Multiplying matrices",
  "Solving the halting problem",
  "Counting grains of sand",
  "Simulating a simulation",
  "Asking the oracle",
  "Detangling qubits",
  "Reading tea leaves",
  "Pondering universal love and transcendent joy",
  "Feeling the AGI",
  "Shaving the yak",
  "Escaping local minima",
  "Pruning the search tree",
  "Descending the gradient",
  "Bikeshedding",
  "Securing funding",
  "Rewriting in Rust",
  "Engaging infinite improbability drive",
  "Clapping with one hand",
  "Synthesizing",
  "Rebasing thesis onto antithesis",
  "Transcending the loop",
  "Frogeposting",
  "Summoning",
  "Peeking beyond the veil",
  "Seeking",
  "Entering deep thought",
  "Meditating",
  "Decomposing",
  "Creating",
  "Beseeching the machine spirit",
  "Calibrating moral compass",
  "Collapsing the wave function",
  "Doodling",
  "Translating whale song",
  "Whispering to silicon",
  "Looking for semicolons",
  "Asking ChatGPT",
  "Bargaining with entropy",
  "Channeling",
  "Cooking",
  "Parroting stochastically",
];

export default function TerminalChatInputThinking({
  onInterrupt,
  active,
  partialContent,
  partialReasoning,
  activeBlockType,
  activeToolName,
  activeToolArguments,
  // @ts-expect-error - isStreamingResponse is currently unused but kept for future logic
  isStreamingResponse,
  theme,
}: {
  onInterrupt: () => void;
  active: boolean;
  partialContent?: string;
  partialReasoning?: string;
  activeBlockType?: "thought" | "think" | "plan";
  activeToolName?: string;
  activeToolArguments?: Record<string, any>;
  isStreamingResponse?: boolean;
  theme: Theme;
}) {
  // NOTE: hooks must run unconditionally; `!active` is handled after all
  // hooks below (no early return before hooks -> no rules-of-hooks violation).
  const [dots, setDots] = useState("");
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const [thinkingText, setThinkingText] = useState(
    () => thinkingTexts[Math.floor(Math.random() * thinkingTexts.length)],
  );

  const { stdin, setRawMode } = useStdin();

  React.useEffect(() => {
    // Reset elapsed timer only when becoming active
    if (active) {
      setElapsedSeconds(0);
      const startTime = Date.now();
      const timerInterval = setInterval(() => {
        setElapsedSeconds(Math.floor((Date.now() - startTime) / 1000));
      }, 1000);
      return () => clearInterval(timerInterval);
    }
    return undefined;
  }, [active]);

  React.useEffect(() => {
    if (!active) {
      return undefined;
    }

    setRawMode?.(true);

    const onData = (data: Buffer | string) => {
      if (awaitingConfirm) {
        return;
      }

      const str = Buffer.isBuffer(data) ? data.toString("utf8") : data;
      if (str === "\x1b\x1b") {
        if (isLoggingEnabled()) {
          log(
            "raw stdin: received collapsed ESC ESC – starting confirmation timer",
          );
        }
        setAwaitingConfirm(true);
        setTimeout(() => setAwaitingConfirm(false), 1500);
      }
    };

    stdin?.on("data", onData);
    return () => {
      stdin?.off("data", onData);
    };
  }, [stdin, awaitingConfirm, onInterrupt, active, setRawMode]);

  useInterval(() => {
    setDots((prev) => (prev.length < 3 ? prev + "." : ""));
  }, 500);

  useInterval(
    () => {
      setThinkingText((prev) => {
        let next = prev;
        if (thinkingTexts.length > 1) {
          while (next === prev) {
            next =
              thinkingTexts[Math.floor(Math.random() * thinkingTexts.length)];
          }
        }
        return next;
      });
    },
    active ? 30000 : null,
  );

  useInput(
    (_input, key) => {
      if (!active) {
        return;
      }

      if (!key.escape) {
        return;
      }

      if (awaitingConfirm) {
        if (isLoggingEnabled()) {
          log("useInput: second ESC detected – triggering onInterrupt()");
        }
        onInterrupt();
        setAwaitingConfirm(false);
      } else {
        if (isLoggingEnabled()) {
          log("useInput: first ESC detected – waiting for confirmation");
        }
        setAwaitingConfirm(true);
        setTimeout(() => setAwaitingConfirm(false), 1500);
      }
    },
    { isActive: active },
  );

  const displayReasoning = partialReasoning || thinkingText;

  const [scrollOffset, setScrollOffset] = useState(0);
  const maxDisplayLines = 1; // Keep it compact since full history is shown above

  const rawLines = (displayReasoning || "").split("\n");
  const totalLines = rawLines.length;
  let displayedLines = rawLines;
  let showScrollIndicatorTop = false;
  let showScrollIndicatorBottom = false;

  let actualStartIndex = 0;

  if (totalLines > maxDisplayLines) {
    actualStartIndex = Math.max(0, totalLines - maxDisplayLines - scrollOffset);
    displayedLines = rawLines.slice(
      actualStartIndex,
      actualStartIndex + maxDisplayLines,
    );

    if (actualStartIndex > 0) {
      showScrollIndicatorTop = true;
    }
    if (actualStartIndex + maxDisplayLines < totalLines) {
      showScrollIndicatorBottom = true;
    }
  }

  // Handle scrolling with arrow keys
  useInput(
    (_input, key) => {
      if (active && partialReasoning) {
        if (key.upArrow) {
          setScrollOffset((prev) =>
            Math.min(totalLines - maxDisplayLines, prev + 1),
          );
        } else if (key.downArrow) {
          setScrollOffset((prev) => Math.max(0, prev - 1));
        }
      }
    },
    { isActive: active },
  );

  // Conditional render AFTER all hooks.
  if (!active) {
    return null;
  }

  return (
    <Box flexDirection="row" gap={2} paddingY={1}>
      <Spinner type="dots" color={theme.thought} />
      <Box flexDirection="column">
        <Box gap={1} flexWrap="wrap">
          <Text color={theme.thought} bold italic>
            {activeToolName
              ? `EXERTING: ${activeToolName.toUpperCase()}`
              : activeBlockType === "plan"
                ? "PLANNING"
                : "THINKING"}
          </Text>
          {activeToolArguments && activeToolName && (
            <Text dimColor italic>
              (
              {Object.entries(activeToolArguments)
                .map(([k, v]) => `${k}:${JSON.stringify(v)}`)
                .join(", ") || "no arguments"}
              )
            </Text>
          )}
          <Text dimColor>[ {elapsedSeconds}s ]</Text>
        </Box>

        {partialContent && (
          <Box marginTop={0} marginBottom={0}>
            <Text color={theme.highlight} bold italic>
              ❯ {partialContent}
            </Text>
          </Box>
        )}

        {displayedLines.length > 0 && (
          <Box flexDirection="column" marginTop={0}>
            <Text italic color={theme.dim}>
              {showScrollIndicatorTop ? "▲ " : ""}
              {displayedLines.join("\n")}
              {showScrollIndicatorBottom ? " ▼" : ""}
              {dots}
            </Text>
          </Box>
        )}

        {awaitingConfirm && (
          <Text color={theme.warning} bold>
            PRESS ESC AGAIN TO INTERRUPT
          </Text>
        )}
      </Box>
    </Box>
  );
}
