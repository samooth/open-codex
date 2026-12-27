// Error handling utilities for the agent loop
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions/completions.mjs";

import OpenAI, { APIConnectionTimeoutError } from "openai";

/**
 * Determines if an error is a timeout error
 */
export function isErrorTimeout(error: any): boolean {
  return error instanceof APIConnectionTimeoutError;
}

/**
 * Determines if an error is a connection error
 */
export function isErrorConnectionError(error: any): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ApiConnErrCtor = (OpenAI as any).APIConnectionError as
    | (new (...args: any) => Error)
    | undefined;
  return ApiConnErrCtor ? error instanceof ApiConnErrCtor : false;
}

/**
 * Gets the HTTP status code from an error
 */
export function getErrorStatusCode(error: any): number | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const errCtx = error as any;
  return errCtx?.status ?? errCtx?.httpStatus ?? errCtx?.statusCode;
}

/**
 * Determines if an error is a server error (5xx)
 */
export function isErrorServerError(error: any): boolean {
  const status = getErrorStatusCode(error);
  return typeof status === "number" && status >= 500;
}

/**
 * Determines if an error is a rate limit error
 */
export function isErrorRateLimit(error: any): boolean {
  const status = getErrorStatusCode(error);
  const rawMsg = (error as any).message ?? "";
  const isRateLimit =
    status === 429 ||
    (error as any).code === "rate_limit_exceeded" ||
    (error as any).type === "rate_limit_exceeded" ||
    /rate limit/i.test(rawMsg) ||
    /quota exceeded/i.test(rawMsg);
  return isRateLimit;
}

/**
 * Determines if an error is a client error (4xx)
 */
export function isErrorClientError(error: any): boolean {
  const status = getErrorStatusCode(error);
  const isClientError =
    (typeof status === "number" &&
      status >= 400 &&
      status < 500 &&
      status !== 429) ||
    (error as any).code === "invalid_request_error" ||
    (error as any).type === "invalid_request_error";
  return isClientError;
}

/**
 * Input context overflow (prompt too large for model context window).
 * Distinct from "max_tokens output too large": compaction can help here.
 */
export function isErrorContextOverflow(error: any): boolean {
  const errCtx = error as any;
  const rawMsg = String(errCtx?.message || errCtx?.error?.message || "");
  const code = String(errCtx?.code || errCtx?.error?.code || "").toLowerCase();
  const type = String(errCtx?.type || errCtx?.error?.type || "").toLowerCase();
  const status = getErrorStatusCode(error);
  const haystack = rawMsg.toLowerCase();

  if (
    code === "context_length_exceeded" ||
    code === "context_window_exceeded"
  ) {
    return true;
  }

  // Common provider phrasings (OpenAI-compatible, Anthropic, llama.cpp/Unsloth, Gemini).
  const overflow =
    /context[_ ]length|maximum context|context window|prompt is too long|too many tokens|token limit|exceeds?.{0,40}(context|token)|input.{0,30}too (long|large)|request too large|ran out of memory/i.test(
      rawMsg,
    );
  if (!overflow) {
    return false;
  }

  // "max_tokens is too large" (output cap) is NOT an input overflow.
  if (
    /max_tokens is too large/i.test(rawMsg) &&
    errCtx?.param === "max_tokens"
  ) {
    return false;
  }

  // TPM/rate shaped "would exceed" is handled as rate limit elsewhere.
  if (
    haystack.includes("tokens per minute") ||
    haystack.includes("rate limit")
  ) {
    return status === 429 || type.includes("rate") || code.includes("rate");
  }

  return true;
}

/**
 * Determines if an error is a token limit error (input overflow OR output cap).
 */
export function isErrorTooManyTokens(error: any): boolean {
  const errCtx = error as any;
  const rawMsg = errCtx.message || "";

  // Anthropic TPM limit check
  if (
    rawMsg.includes("would exceed") &&
    (rawMsg.includes("tokens per minute") || rawMsg.includes("rate limit"))
  ) {
    return true;
  }

  const isTooManyTokensError =
    (errCtx.param === "max_tokens" ||
      (typeof rawMsg === "string" &&
        /max_tokens is too large/i.test(rawMsg))) &&
    errCtx.type === "invalid_request_error";
  if (isTooManyTokensError) {
    return true;
  }

  return isErrorContextOverflow(error);
}

/**
 * Determines if an error is an insufficient quota error
 */
export function isErrorInsufficientQuota(error: any): boolean {
  return (error as { code?: string }).code === "insufficient_quota";
}

/**
 * Determines if an error is a premature close error
 */
export function isErrorPrematureClose(error: any): boolean {
  return (
    error instanceof Error &&
    // eslint-disable-next-line
    ((error as any).code === "ERR_STREAM_PREMATURE_CLOSE" ||
      error.message?.includes("Premature close"))
  );
}

/**
 * Determines if an error is a network or server error
 */
export function isErrorNetworkOrServer(error: any): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const e: any = error;

  // Direct instance check for connection errors thrown by the OpenAI SDK.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ApiConnErrCtor = (OpenAI as any).APIConnectionError as
    | (new (...args: any) => Error)
    | undefined;
  if (ApiConnErrCtor && e instanceof ApiConnErrCtor) {
    return true;
  }

  const NETWORK_ERRNOS = new Set([
    "ECONNRESET",
    "ECONNREFUSED",
    "EPIPE",
    "ENOTFOUND",
    "ETIMEDOUT",
    "EAI_AGAIN",
  ]);

  if (typeof e.code === "string" && NETWORK_ERRNOS.has(e.code)) {
    return true;
  }

  // When the OpenAI SDK nests the underlying network failure inside the
  // `cause` property we surface it as well so callers do not see an
  // unhandled exception for errors like ENOTFOUND, ECONNRESET …
  if (
    e.cause &&
    typeof e.cause === "object" &&
    NETWORK_ERRNOS.has((e.cause as { code?: string }).code ?? "")
  ) {
    return true;
  }

  if (typeof e.status === "number" && e.status >= 500) {
    return true;
  }

  // Fallback to a heuristic string match so we still catch future SDK
  // variations without enumerating every errno.
  if (
    typeof e.message === "string" &&
    (/network|socket|stream|fetch failed/i.test(e.message) ||
      e.message.includes("UND_ERR_"))
  ) {
    return true;
  }

  return false;
}

/**
 * Creates a system message for network errors
 */
export function createNetworkErrorSystemMessage(
  error: any,
  provider: string = "AI",
): ChatCompletionMessageParam {
  const e: any = error;
  const details = e.code || e.message || "Unknown error";
  return {
    role: "assistant",
    content: [
      {
        type: "text",
        text: `⚠️  Network error while contacting ${provider} (${details}). Please check your connection and try again.`,
      },
    ],
  };
}

/**
 * Extracts a suggested retry delay (in milliseconds) from an error object or message.
 * Supports OpenAI headers, Google structured RetryInfo, and common string patterns.
 */
export function extractRetryDelay(error: any): number | undefined {
  if (!error) {
    return undefined;
  }

  // 1. Check for explicit retryAfter property (often from headers)
  if (error.retryAfter) {
    const suggested = parseFloat(error.retryAfter) * 1000;
    if (!Number.isNaN(suggested)) {
      return suggested;
    }
  }

  const rawMsg = error.message || "";

  // 2. Try to parse from Google's structured RetryInfo if it's a JSON string
  if (typeof rawMsg === "string" && rawMsg.includes("RetryInfo")) {
    try {
      // Find the first JSON block that might contain RetryInfo
      const match = rawMsg.match(/\{[\s\S]*?\}/);
      if (match) {
        const json = JSON.parse(match[0]);
        // Google SDK often double-nests: { error: { details: [ { retryDelay: "59s" } ] } }
        const details = json.error?.details || json.details;
        if (Array.isArray(details)) {
          const retryInfo = details.find(
            (d: any) =>
              d["@type"]?.includes("RetryInfo") || d.retryDelay !== undefined,
          );
          if (retryInfo?.retryDelay) {
            const seconds = parseFloat(retryInfo.retryDelay);
            if (!Number.isNaN(seconds)) {
              return seconds * 1000;
            }
          }
        }
      }
    } catch {
      /* ignore parsing failures */
    }
  }

  // 3. Fallback to heuristic string matching
  // Matches "retry in 59s", "try again in 1.3s", "Please retry in 59.48s", etc.
  const m = /(?:retry|try again) in ([\d.]+)s/i.exec(rawMsg);
  if (m && m[1]) {
    const seconds = parseFloat(m[1]);
    if (!Number.isNaN(seconds)) {
      return seconds * 1000;
    }
  }

  return undefined;
}

/**
 * Robustly extracts a human-readable message from a potential JSON error string.
 * Handles nested JSON and common error structures from various providers.
 */
export function cleanErrorMessage(message: string): string {
  if (!message) {
    return "unknown error";
  }

  // If it doesn't look like JSON, return as is
  if (!message.trim().startsWith("{")) {
    return message;
  }

  try {
    let current = JSON.parse(message);

    // Iterate to find the most deeply nested "message" or "error" field
    // Limit iterations to prevent infinite loops if something is weird
    for (let i = 0; i < 5; i++) {
      if (!current || typeof current !== "object") {
        break;
      }

      // Handle common structures: { error: { message: "..." } } or { message: "..." }
      const next = current.error?.message || current.message || current.error;

      if (next && typeof next === "string") {
        // If the string itself is JSON, try to parse it one more level
        if (next.trim().startsWith("{")) {
          current = JSON.parse(next);
          continue;
        }
        return next;
      }

      if (next && typeof next === "object") {
        current = next;
        continue;
      }

      break;
    }

    // If we still have an object, stringify it concisely
    if (current && typeof current === "object") {
      return JSON.stringify(current);
    }

    return String(current);
  } catch {
    // If parsing fails at any point, return the original string
    return message;
  }
}

/**
 * Creates a system message for rate limit errors
 */
export function createRateLimitErrorSystemMessage(
  error?: any,
): ChatCompletionMessageParam {
  let message = "⚠️  Rate limit reached. Please try again later.";

  if (error) {
    const rawMsg = (error as any).message || "";
    const cleanMsg = cleanErrorMessage(rawMsg);
    if (cleanMsg && cleanMsg !== rawMsg) {
      message = `⚠️  Rate limit reached: ${cleanMsg}`;
    } else if (rawMsg) {
      message = `⚠️  Rate limit reached: ${rawMsg}`;
    }
  }

  return {
    role: "assistant",
    content: [
      {
        type: "text",
        text: message,
      },
    ],
  };
}

/**
 * Creates a system message for token limit errors
 */
export function createTokenLimitErrorSystemMessage(): ChatCompletionMessageParam {
  return {
    role: "assistant",
    content: [
      {
        type: "text",
        text: "⚠️  The current request exceeds the maximum context length supported by the chosen model. Please shorten the conversation, run /clear, or switch to a model with a larger context window and try again.",
      },
    ],
  };
}

/**
 * Creates a system message for invalid request errors
 */
export function createInvalidRequestErrorSystemMessage(
  error: any,
  provider: string = "AI",
): ChatCompletionMessageParam {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const e: any = error;

  const reqId =
    e.request_id ??
    (e.cause && e.cause.request_id) ??
    (e.cause && e.cause.requestId);

  const rawMsg = e.message || (e.cause && e.cause.message) || "";
  const cleanMsg = cleanErrorMessage(rawMsg);

  const errorDetails = [
    `Status: ${e.status || (e.cause && e.cause.status) || "unknown"}`,
    `Code: ${e.code || (e.cause && e.cause.code) || "unknown"}`,
    `Type: ${e.type || (e.cause && e.cause.type) || "unknown"}`,
    `Message: ${cleanMsg || "unknown"}`,
  ].join(", ");

  const msgText = `⚠️  ${provider} rejected the request${
    reqId ? ` (request ID: ${reqId})` : ""
  }. Error details: ${errorDetails}. Please verify your settings and try again.`;

  return {
    role: "assistant",
    content: [
      {
        type: "text",
        text: msgText,
      },
    ],
  };
}
