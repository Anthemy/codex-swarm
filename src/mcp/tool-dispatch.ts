import fs from "node:fs";
import path from "node:path";
import { ZodError } from "zod/v4";
import type { CallerContext, ISwarmOrchestrator, ProgressReporter } from "../shared/contracts.js";
import { SwarmError, isSwarmError } from "../shared/errors.js";
import { parsePostMessageInput, parseReadBoardInput, parseSwarmToolInput, parseSwarmWaitInput } from "./tool-schemas.js";

const LOGGED_SWARM_ERROR_CODES = new Set([
  "APP_SERVER_RPC_ERROR",
  "COORDINATOR_THREAD_UNRESOLVED",
  "FORK_SOURCE_NO_COMPLETED_TURN",
  "QUOTA_EXHAUSTED"
]);

export interface ExecuteToolCallOptions {
  errorLogPath?: string;
}

export function appendSwarmErrorLog(
  errorLogPath: string | undefined,
  entry: Record<string, unknown>
): void {
  if (!errorLogPath) return;
  try {
    fs.mkdirSync(path.dirname(errorLogPath), { recursive: true });
    fs.appendFileSync(
      errorLogPath,
      JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n",
      "utf8"
    );
  } catch {
    // Best-effort error logging must never disrupt tool execution.
  }
}

function serializeSubError(reason: unknown): {
  error_code: string;
  message: string;
  details?: Record<string, unknown>;
} {
  if (isSwarmError(reason)) {
    const out: { error_code: string; message: string; details?: Record<string, unknown> } = {
      error_code: reason.code,
      message: reason.rawMessage
    };
    if (Object.keys(reason.details).length > 0) out.details = reason.details;
    return out;
  }
  return {
    error_code: "APP_SERVER_RPC_ERROR",
    message: reason instanceof Error ? reason.message : String(reason)
  };
}

function extractRawAction(rawArgs: unknown): string | undefined {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    const action = (rawArgs as { action?: unknown }).action;
    if (typeof action === "string" && action.trim()) return action.trim();
  }
  return undefined;
}

export interface McpCallToolResult {
  isError?: boolean;
  content: Array<{
    type: "text";
    text: string;
  }>;
}

function formatToolSuccess(output: unknown): McpCallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(output)
      }
    ]
  };
}

function formatSwarmErrorResult(err: SwarmError): McpCallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(err.toPayload())
      }
    ]
  };
}

export async function executeToolCall(
  orchestrator: ISwarmOrchestrator,
  caller: CallerContext,
  toolName: string,
  rawArgs: unknown,
  onProgress?: ProgressReporter,
  abortSignal?: AbortSignal,
  options?: ExecuteToolCallOptions
): Promise<McpCallToolResult> {
  try {
    switch (toolName) {
      case "swarm": {
        const parsed = parseSwarmToolInput(rawArgs);
        const output = await orchestrator.handleSwarmTool(caller, parsed);
        return formatToolSuccess(output);
      }
      case "post_message": {
        const parsed = parsePostMessageInput(rawArgs);
        const output = await orchestrator.handlePostMessage(caller, parsed);
        return formatToolSuccess(output);
      }
      case "read_board": {
        const parsed = parseReadBoardInput(rawArgs);
        const output = await orchestrator.handleReadBoard(caller, parsed);
        return formatToolSuccess(output);
      }
      case "swarm_wait": {
        const parsed = parseSwarmWaitInput(rawArgs);
        const output = await orchestrator.handleSwarmWait(
          caller,
          parsed,
          onProgress,
          abortSignal
        );
        return formatToolSuccess(output);
      }
      default: {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error_code: "INVALID_TOOL",
                message: `Unknown MCP tool "${toolName}".`,
                details: { tool: toolName }
              })
            }
          ]
        };
      }
    }
  } catch (err) {
    const action = extractRawAction(rawArgs);
    const callerMeta = {
      caller_role: caller.role,
      caller_id: caller.role === "worker" ? caller.instanceId : caller.role,
      tool: toolName,
      ...(action ? { action } : {})
    };
    if (isSwarmError(err)) {
      const shouldLog =
        LOGGED_SWARM_ERROR_CODES.has(err.code) ||
        Array.isArray(err.details.failures) ||
        (toolName === "swarm" && action === "add");
      if (shouldLog) {
        appendSwarmErrorLog(options?.errorLogPath, {
          ...callerMeta,
          error_code: err.code,
          message: err.rawMessage,
          details: err.details
        });
      }
      return formatSwarmErrorResult(err);
    }
    if (err instanceof ZodError) {
      const hasNameOrChannelIssue = err.issues.some(
        (i) => i.path[0] === "name" || i.path[0] === "channel"
      );
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error_code: hasNameOrChannelIssue ? "INVALID_NAME" : "INVALID_PARAMS",
              message: err.issues.map((i) => i.message).join("; "),
              details: { issues: err.issues }
            })
          }
        ]
      };
    }
    if (err instanceof AggregateError) {
      const failures = err.errors.map(serializeSubError);
      const uniqueCodes = new Set(failures.map((f) => f.error_code));
      const allSameSwarmCode =
        failures.length > 0 &&
        uniqueCodes.size === 1 &&
        err.errors.every((sub) => isSwarmError(sub));
      const errorCode = allSameSwarmCode ? (err.errors[0] as SwarmError).code : "APP_SERVER_RPC_ERROR";
      const message = err.message || "Multiple operations failed";
      const details = { failures };
      appendSwarmErrorLog(options?.errorLogPath, {
        ...callerMeta,
        error_code: errorCode,
        message,
        details
      });
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error_code: errorCode,
              message,
              details
            })
          }
        ]
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    appendSwarmErrorLog(options?.errorLogPath, {
      ...callerMeta,
      error_code: "APP_SERVER_RPC_ERROR",
      message,
      details: {}
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error_code: "APP_SERVER_RPC_ERROR",
            message,
            details: {}
          })
        }
      ]
    };
  }
}

