import type { SwarmErrorCode } from "./contracts.js";

export const ALL_SWARM_ERROR_CODES: readonly SwarmErrorCode[] = [
  "INVALID_NAME",
  "NAME_ALREADY_ACTIVE",
  "MEMBER_NOT_FOUND",
  "MEMBER_KILLED",
  "MEMBER_NOT_IDLE",
  "PERMISSION_DENIED",
  "CHANNEL_NOT_FOUND",
  "CHANNEL_ARCHIVED",
  "CHANNEL_IMMUTABLE",
  "INVALID_CHANNEL_MENTION",
  "OWNED_PATHS_CONFLICT",
  "DIRTY_WORKTREE_GUARD",
  "ACCEPTANCE_CMD_FAILED",
  "MERGE_CONFLICT",
  "FORK_SOURCE_NO_COMPLETED_TURN",
  "COORDINATOR_THREAD_UNRESOLVED",
  "QUOTA_EXHAUSTED",
  "APP_SERVER_RPC_ERROR"
] as const;

export interface SwarmErrorPayload {
  error_code: SwarmErrorCode;
  message: string;
  details: Record<string, unknown>;
}

export class SwarmError extends Error {
  public readonly code: SwarmErrorCode;
  public readonly rawMessage: string;
  public readonly details: Record<string, unknown>;

  public constructor(
    code: SwarmErrorCode,
    message: string,
    details: Record<string, unknown> = {}
  ) {
    super(`[${code}] ${message}`);
    this.name = "SwarmError";
    this.code = code;
    this.rawMessage = message;
    this.details = details;
  }

  public toPayload(): SwarmErrorPayload {
    return {
      error_code: this.code,
      message: this.rawMessage,
      details: this.details
    };
  }
}

export function isSwarmError(err: unknown): err is SwarmError {
  return err instanceof SwarmError;
}
