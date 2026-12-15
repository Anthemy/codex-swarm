import { describe, expect, it, vi } from "vitest";
import type { ISwarmOrchestrator, SwarmStatusOutput } from "../../src/shared/contracts.js";
import { SwarmError } from "../../src/shared/errors.js";
import { executeToolCall } from "../../src/mcp/tool-dispatch.js";
import {
  MCP_TOOL_DEFINITIONS,
  WORKER_MCP_TOOL_DEFINITIONS,
  parsePostMessageInput,
  parseReadBoardInput,
  parseSwarmToolInput,
  parseSwarmWaitInput
} from "../../src/mcp/tool-schemas.js";

function createStubOrchestrator(overrides: Partial<ISwarmOrchestrator> = {}): ISwarmOrchestrator {
  const emptyStatus: SwarmStatusOutput = {
    swarm_id: "swarm-1",
    title: "Unit Test Swarm",
    board_url: "http://127.0.0.1:0/board?swarm=swarm-1&token=ui-secret-token",
    head_seq: 3,
    channels: [{ name: "main", topic: "Global", archived: false, subscriber_count: 2 }],
    members: []
  };

  return {
    getBoardUrl: (id) => `http://127.0.0.1:0/board?swarm=${id}&token=ui-secret-token`,
    handleSwarmTool: vi.fn(async () => emptyStatus),
    handlePostMessage: vi.fn(async (_caller, input) => ({
      status: "posted" as const,
      seq: 4,
      channel: input.channel ?? "main",
      kind: input.kind ?? "discovery",
      woken_targets: [],
      steered_targets: [],
      interrupted_targets: [],
      queued_targets: []
    })),
    handleReadBoard: vi.fn(async () => ({
      swarm_id: "swarm-1",
      head_seq: 3,
      pinned: [],
      messages: []
    })),
    handleSwarmWait: vi.fn(async (_caller, input) => ({
      status: "parked" as const,
      wait_since: input.since,
      wake_mode: input.mentions_only === false ? ("anything" as const) : ("mentions" as const),
      directive: "Workers park automatically."
    })),
    listSwarms: vi.fn(() => []),
    getSwarmSnapshot: vi.fn((swarmId: string) => ({
      swarm: {
        swarmId,
        cwd: process.cwd(),
        repoRoot: process.cwd(),
        title: "Unit Test Swarm",
        status: "ACTIVE" as const,
        coordinatorThreadId: null,
        bridgeSessionId: "bridge-1",
        headSeq: 3,
        plan: null,
        createdAtMs: 1_000,
        updatedAtMs: 1_000
      },
      status: emptyStatus,
      recentMessages: [],
      plan: null
    })),
    getFullBrief: vi.fn(() => null),
    getAllowedRootsForSwarm: vi.fn(() => [process.cwd()]),
    cleanSwarm: vi.fn(async (swarmId: string) => ({ deletedThreads: 1, swarmId })),
    onSseEvent: vi.fn(() => () => undefined),
    shutdown: vi.fn(async () => undefined),
    ...overrides
  };
}

describe("MCP 4-tool schemas and parsers", () => {
  it("exposes 4 canonical coordinator tools and 3 worker tools (no worker swarm_wait)", () => {
    expect(MCP_TOOL_DEFINITIONS.map((t) => t.name)).toEqual([
      "swarm",
      "post_message",
      "read_board",
      "swarm_wait"
    ]);
    expect(WORKER_MCP_TOOL_DEFINITIONS.map((t) => t.name)).toEqual([
      "swarm",
      "post_message",
      "read_board"
    ]);

    for (const def of MCP_TOOL_DEFINITIONS) {
      expect(def.description.length).toBeGreaterThan(20);
      expect(def.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(typeof def.inputSchema.properties).toBe("object");
    }

    const swarmTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "swarm")!;
    expect(swarmTool.inputSchema.properties).toHaveProperty("members");
    expect(swarmTool.inputSchema.properties).toHaveProperty("skills");
    expect(swarmTool.inputSchema.properties).toHaveProperty("names");
    expect(swarmTool.inputSchema.properties).toHaveProperty("all_workers");

    const postTool = MCP_TOOL_DEFINITIONS.find((tool) => tool.name === "post_message")!;
    expect(postTool.inputSchema.required).toEqual(["text", "kind"]);
    expect(postTool.inputSchema.properties.kind).toMatchObject({
      enum: ["contract", "decision", "discovery", "question", "review", "blocker", "done"]
    });
    const waitTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "swarm_wait")!;
    expect(waitTool.inputSchema.properties).toHaveProperty("wait_until");
  });

  it("validates batch add{members} with per-worker skills, merge{names}, kill{names|all_workers}", () => {
    const batchAdd = parseSwarmToolInput({
      action: "add",
      members: [
        {
          name: "board",
          brief: "Build board",
          workspace: "inherit",
          owned_paths: ["src/board.tsx"],
          effort: "medium"
        },
        {
          name: "verifier",
          brief: "Verify build",
          sandbox: "read-only",
          skills: ["playwright"]
        }
      ]
    });
    expect(batchAdd.members).toHaveLength(2);
    expect(batchAdd.members![1]!.skills).toEqual(["playwright"]);

    const batchMerge = parseSwarmToolInput({
      action: "merge",
      names: ["board", "timer"],
      acceptance_cmd: "pnpm run build"
    });
    expect(batchMerge.names).toEqual(["board", "timer"]);
    expect(batchMerge.strategy).toBe("merge-no-ff");

    const batchKill = parseSwarmToolInput({ action: "kill", names: ["board", "timer"] });
    expect(batchKill.names).toEqual(["board", "timer"]);
    expect(batchKill.cascade).toBe(true);

    expect(parseSwarmToolInput({ action: "kill", all_workers: true }).all_workers).toBe(true);
    expect(() =>
      parseSwarmToolInput({ action: "add", name: "board", members: [{ name: "timer", brief: "conflict" }] })
    ).toThrow();
    expect(() => parseSwarmToolInput({ action: "merge", name: "board", names: ["timer"] })).toThrow();
    expect(() => parseSwarmToolInput({ action: "kill", all_workers: true, names: ["board"] })).toThrow();
  });

  it("validates and defaults fields across all 4 tool input parsers", () => {
    expect(parseSwarmToolInput({ action: "add", name: "worker", brief: "Implement parser" }).workspace).toBe("inherit");
    const killParsed = parseSwarmToolInput({ action: "kill", name: "worker" });
    expect(killParsed.cascade).toBe(true);
    expect(killParsed.force).toBe(false);
    expect(parseSwarmToolInput({ action: "merge", name: "worker" }).strategy).toBe("merge-no-ff");
    expect(() =>
      parseSwarmToolInput({ action: "add", name: "worker", brief: "conflict", n: 2, tasks: ["a", "b"] })
    ).toThrow();

    expect(parsePostMessageInput({ kind: "discovery", text: "@verifier [done] Ready" }).delivery).toBe("queue");
    expect(() => parsePostMessageInput({ text: "   " })).toThrow();

    const readParsed = parseReadBoardInput({});
    expect(readParsed.limit).toBe(20);
    expect(readParsed.include_brief_bodies).toBe(false);
    expect(() => parseReadBoardInput({ limit: 500 })).toThrow();

    const waitParsed = parseSwarmWaitInput({ since: 0 });
    expect(waitParsed.mentions_only).toBe(true);
    expect(waitParsed.wait_until).toBe("mention");
    expect(parseSwarmWaitInput({ since: 4, wait_until: "all_idle" }).wait_until).toBe("all_idle");
    expect(() => parseSwarmWaitInput({ since: 0, wait_until: "invalid" })).toThrow();
  });

  it("executeToolCall dispatches tools and formats SwarmError / ZodError payloads", async () => {
    const orchestrator = createStubOrchestrator({
      handleSwarmTool: vi.fn(async () => {
        throw new SwarmError("MEMBER_KILLED", "Worker terminated.");
      })
    });
    const caller = {
      role: "worker" as const,
      swarmId: "swarm-1",
      instanceId: "author#1",
      logicalName: "author",
      generation: 1,
      parentInstanceId: "coordinator#1"
    };

    const ok = await executeToolCall(orchestrator, caller, "read_board", {});
    expect(ok.isError).toBeUndefined();
    expect(JSON.parse(ok.content[0]!.text).swarm_id).toBe("swarm-1");

    const invalid = await executeToolCall(orchestrator, caller, "post_message", { text: "missing kind" });
    expect(invalid.isError).toBe(true);
    expect(JSON.parse(invalid.content[0]!.text).error_code).toBe("INVALID_PARAMS");

    const domainErr = await executeToolCall(orchestrator, caller, "swarm", { action: "status" });
    expect(domainErr.isError).toBe(true);
    expect(JSON.parse(domainErr.content[0]!.text).error_code).toBe("MEMBER_KILLED");
  });
});
