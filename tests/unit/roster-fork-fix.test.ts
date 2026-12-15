import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthTokenService } from "../../src/engine/auth-tokens.js";
import { LifecycleManager } from "../../src/engine/lifecycle-manager.js";
import { MentionRouter } from "../../src/engine/mention-router.js";
import {
  buildWorkerDeveloperInstructions,
  extractInjectableHistoryItems
} from "../../src/engine/worker-transport.js";
import { executeToolCall } from "../../src/mcp/tool-dispatch.js";
import type {
  CallerContext,
  IAppServerClient,
  IWorkspaceManager
} from "../../src/shared/contracts.js";
import { SwarmError } from "../../src/shared/errors.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

interface MockThread {
  id: string;
  cwd: string;
  source: string;
  model?: string;
  modelProvider?: string;
  turns?: Array<{
    id: string;
    status: string;
    items?: Array<Record<string, unknown>>;
  }>;
}

class MockAppServer implements IAppServerClient {
  public readonly calls: Array<{ method: string; params: unknown }> = [];
  public readonly threads: MockThread[] = [];
  public mcpServers: Record<string, unknown> = {
    swarm: {},
    swarm_direct: {},
    node_repl: {},
    openchatcut: {},
    extra_a: {},
    extra_b: {}
  };
  public plugins: Record<string, unknown> = { "browser@openai-bundled": {} };
  public configAllowlist: string[] | undefined = undefined;
  public failThreadRead = false;
  public failTurnStartForThread = new Set<string>();
  public failThreadStartForNames = new Map<string, Error>();
  private threadSeq = 0;
  private turnSeq = 0;

  public async start(): Promise<void> {}
  public async close(): Promise<void> {}
  public isConnected(): boolean {
    return true;
  }

  public async request<TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> {
    this.calls.push({ method, params });
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "config/read") {
      return {
        config: {
          mcp_servers: this.mcpServers,
          plugins: this.plugins,
          ...(this.configAllowlist ? { worker_mcp_allowlist: this.configAllowlist } : {})
        }
      } as TResponse;
    }

    if (method === "thread/list") {
      const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
      const sourceKinds = Array.isArray(p.sourceKinds) ? (p.sourceKinds as string[]) : null;
      const allowedSources = sourceKinds && sourceKinds.length > 0 ? new Set(sourceKinds) : new Set(["cli", "vscode"]);
      const data = this.threads.filter(
        (t) => (!cwd || t.cwd === cwd) && allowedSources.has(t.source)
      );
      return { data } as TResponse;
    }

    if (method === "thread/turns/list") {
      const tid = String(p.threadId ?? "");
      const found = this.threads.find((t) => t.id === tid);
      // Mirror real codex app-server descending default order.
      const data = [...(found?.turns ?? [])].reverse();
      return { data } as TResponse;
    }

    if (method === "thread/read") {
      if (this.failThreadRead) throw new Error("simulated thread/read failure");
      const tid = String(p.threadId ?? "");
      const found = this.threads.find((t) => t.id === tid);
      if (!found) throw new Error(`thread ${tid} not found`);
      return { thread: found } as TResponse;
    }

    if (method === "thread/start") return { thread: { id: "worker-template" } } as TResponse;
    if (method === "thread/fork") {
      const dev = String(p.developerInstructions ?? "");
      for (const [name, err] of this.failThreadStartForNames.entries()) {
        if (dev.includes(`You are "${name}"`)) throw err;
      }
      this.threadSeq += 1;
      return { thread: { id: `worker-thread-${this.threadSeq}`, attachedToThreadId: p.threadId } } as TResponse;
    }

    if (method === "turn/start") {
      const tid = String(p.threadId ?? "");
      if (this.failTurnStartForThread.has(tid)) {
        throw new SwarmError("APP_SERVER_RPC_ERROR", `turn/start rejected for ${tid}`);
      }
      this.turnSeq += 1;
      return { turn: { id: `turn-${this.turnSeq}` } } as TResponse;
    }

    if (method === "model/list") {
      return { data: [{ id: "gpt-6.2-sol", isDefault: true }] } as TResponse;
    }

    return {} as TResponse;
  }

  public onNotification(): () => void {
    return () => undefined;
  }
  public onUnexpectedExit(): () => void {
    return () => undefined;
  }
  public onBlockedInteractiveRequest(): () => void {
    return () => undefined;
  }
}

class StubWorkspaceManager implements IWorkspaceManager {
  public async detectGitRepoRoot(cwd: string): Promise<string | null> {
    return cwd;
  }
  public async prepareWorkspace(params: { baseCwd: string }): Promise<{ workspacePath: string; gitBranch: string | null }> {
    return { workspacePath: params.baseCwd, gitBranch: null };
  }
  public async inspectAndArchiveBeforeKill(): Promise<{
    dirtyFiles: string[];
    unmergedCount: number;
    archiveRef: string | null;
    workspaceRemoved: boolean;
  }> {
    return { dirtyFiles: [], unmergedCount: 0, archiveRef: null, workspaceRemoved: false };
  }
  public async mergeWorkspace(): Promise<never> {
    throw new Error("not used");
  }
  public async mergeWorkspacesBatch(): Promise<never> {
    throw new Error("not used");
  }
  public async auditOwnedPathsDiff(): Promise<{ dirtyFiles: string[]; outOfBoundsFiles: string[] }> {
    return { dirtyFiles: [], outOfBoundsFiles: [] };
  }
  public async cleanupSwarmWorkspaces(): Promise<void> {}
}

describe("Slice A: fork coordinator, ghost cleanup, AggregateError details, error logging, and node_repl allowlist", () => {
  let tmpDir: string;
  let repoDir: string;
  let store: SwarmStore;
  let appServer: MockAppServer;
  let manager: LifecycleManager;
  let coordCaller: CallerContext;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-slice-a-"));
    repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    store = new SwarmStore(path.join(tmpDir, "state-v3.sqlite"));
    appServer = new MockAppServer();
    manager = new LifecycleManager({
      store,
      appServer,
      auth: new AuthTokenService(),
      router: new MentionRouter(store),
      workspaces: new StubWorkspaceManager(),
      getDaemonBaseUrl: () => "http://127.0.0.1:0",
      swarmHome: tmpDir,
      batchTurnStaggerMs: 0
    });
    coordCaller = {
      role: "coordinator",
      bridgeSessionId: "bridge-1",
      codexThreadId: null,
      cwd: repoDir
    };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await manager.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("passes sourceKinds including exec, memoizes coordinator thread lookup per batch, and extracts Turn-0 inProgress userMessage items", async () => {
    appServer.threads.push({
      id: "coord-exec-1",
      cwd: fs.realpathSync.native(repoDir),
      source: "exec",
      model: "gpt-6.2-sol",
      modelProvider: "custom",
      turns: [
        {
          id: "turn-0",
          status: "inProgress",
          items: [
            {
              type: "userMessage",
              content: [{ type: "text", text: "$swarm\n\nBuild StrikeGrid 3D with full Chinese spec." }]
            },
            {
              type: "agentMessage",
              text: "Mid-flight coordinator reasoning should NOT be injected."
            },
            {
              type: "commandExecution",
              command: "ls"
            }
          ]
        }
      ]
    });

    // Title triggers resolveDefaultModel -> thread/list must include sourceKinds with exec
    const titled = await manager.handleSwarmTool(coordCaller, {
      action: "title",
      title: "StrikeGrid 3D"
    });
    expect(titled).toMatchObject({ status: "titled" });

    const modelListCalls = appServer.calls.filter((c) => c.method === "thread/list");
    expect(modelListCalls).toHaveLength(1);
    expect((modelListCalls[0]!.params as { sourceKinds?: string[] }).sourceKinds).toEqual([
      "cli",
      "vscode",
      "exec",
      "appServer"
    ]);
    appServer.calls.length = 0;

    // Batch add 3 workers with fork: "coordinator" during Turn-0 inProgress
    const added = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      members: [
        { name: "world", fork: "coordinator", brief: "Build world." },
        { name: "weapons", fork: "coordinator", brief: "Build weapons." },
        { name: "hud", fork: "coordinator", brief: "Build hud." }
      ]
    });
    if (!("added" in added)) throw new Error("expected added output");
    expect(added.added).toHaveLength(3);

    // Memoized: strictly 1 thread/list RPC across the 3-worker batch!
    const forkListCalls = appServer.calls.filter((c) => c.method === "thread/list");
    expect(forkListCalls).toHaveLength(1);
    expect((forkListCalls[0]!.params as { sourceKinds?: string[] }).sourceKinds).toEqual([
      "cli",
      "vscode",
      "exec",
      "appServer"
    ]);

    // Each worker received injected userMessage only (no mid-flight agentMessage)
    const injectCalls = appServer.calls.filter((c) => c.method === "thread/inject_items" && (c.params as { threadId: string }).threadId !== "worker-template");
    expect(injectCalls).toHaveLength(3);
    for (const call of injectCalls) {
      expect((call.params as { items: unknown[] }).items).toEqual([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "$swarm\n\nBuild StrikeGrid 3D with full Chinese spec." }]
        }
      ]);
    }
  });

  it("falls back to thread/turns/list items (reversed to chronological) when thread/read fails on Turn-0 inProgress, and preserves completed-turn behavior", async () => {
    appServer.failThreadRead = true;
    appServer.threads.push({
      id: "coord-exec-2",
      cwd: fs.realpathSync.native(repoDir),
      source: "exec",
      turns: [
        {
          id: "t1",
          status: "inProgress",
          items: [{ type: "userMessage", content: [{ type: "text", text: "First prompt" }] }]
        },
        {
          id: "t2",
          status: "inProgress",
          items: [{ type: "userMessage", content: [{ type: "input_text", text: "Second prompt" }] }]
        }
      ]
    });

    const res = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "world",
      fork: "coordinator",
      brief: "Build world."
    });
    expect(res).toMatchObject({ status: "added" });
    const inject = appServer.calls.find((c) => c.method === "thread/inject_items" && (c.params as { threadId: string }).threadId !== "worker-template");
    expect((inject?.params as { items: Array<{ content: Array<{ text: string }> }> }).items.map((i) => i.content[0]!.text)).toEqual([
      "First prompt",
      "Second prompt"
    ]);

    // Completed turns still include userMessage + agentMessage and exclude inProgress when flag is false
    const completedOnly = extractInjectableHistoryItems({
      thread: {
        turns: [
          {
            status: "completed",
            items: [
              { type: "userMessage", content: [{ type: "text", text: "Done prompt" }] },
              { type: "agentMessage", text: "Done reply" }
            ]
          },
          {
            status: "inProgress",
            items: [{ type: "userMessage", content: [{ type: "text", text: "Current prompt" }] }]
          }
        ]
      }
    });
    expect(completedOnly).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Done prompt" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done reply" }] }
    ]);
  });

  it("deletes unstarted worker rows on failed batch fork (no ghost killed rows), preserves structured SwarmError details, and writes JSONL to logs/errors.log", async () => {
    // No coordinator thread present -> COORDINATOR_THREAD_UNRESOLVED
    const errorLogPath = path.join(tmpDir, "logs", "errors.log");
    const result = await executeToolCall(
      manager,
      coordCaller,
      "swarm",
      {
        action: "add",
        members: [
          { name: "world", fork: "coordinator", brief: "Build world." },
          { name: "weapons", fork: "coordinator", brief: "Build weapons." },
          { name: "hud", fork: "coordinator", brief: "Build hud." }
        ]
      },
      undefined,
      undefined,
      { errorLogPath }
    );

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0]!.text);
    expect(payload.error_code).toBe("COORDINATOR_THREAD_UNRESOLVED");
    expect(payload.message).toContain("Multiple workers failed to start (3)");
    expect(payload.details.failures).toHaveLength(3);
    expect(payload.details.failures.map((f: { name: string }) => f.name)).toEqual([
      "world",
      "weapons",
      "hud"
    ]);
    expect(payload.details.failures[0]).toMatchObject({
      stage: "spawn",
      error_code: "COORDINATOR_THREAD_UNRESOLVED"
    });

    // Only 1 thread/list call during the failed batch (plus 1 earlier from resolveDefaultModel)
    const listCalls = appServer.calls.filter((c) => c.method === "thread/list");
    expect(listCalls).toHaveLength(2);

    // Zero ghost KILLED rows left behind!
    const swarm = store.listSwarms(true)[0]!;
    const membersAfterFail = store.listMembers(swarm.swarmId, { includeKilled: true });
    expect(membersAfterFail.map((m) => m.instanceId)).toEqual(["coordinator#1"]);

    // Subsequent cold retry starts cleanly at generation 1 (#1, not #2)
    const retry = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      members: [
        { name: "world", brief: "Build world." },
        { name: "weapons", brief: "Build weapons." }
      ]
    });
    if (!("added" in retry)) throw new Error("expected added output");
    expect(retry.added.map((m) => m.instance_id)).toEqual(["world#1", "weapons#1"]);

    // errors.log received valid JSONL line
    const logLines = fs.readFileSync(errorLogPath, "utf8").trim().split(/\r?\n/);
    expect(logLines).toHaveLength(1);
    const parsedLog = JSON.parse(logLines[0]!);
    expect(parsedLog.error_code).toBe("COORDINATOR_THREAD_UNRESOLVED");
    expect(parsedLog.tool).toBe("swarm");
    expect(parsedLog.action).toBe("add");
    expect(parsedLog.details.failures).toHaveLength(3);
    expect(typeof parsedLog.ts).toBe("string");
  });

  it("serializes raw AggregateError sub-errors in executeToolCall and reports mixed multi-worker failure codes cleanly", async () => {
    const errorLogPath = path.join(tmpDir, "logs", "errors.log");
    const stubOrch = {
      handleSwarmTool: vi.fn(async () => {
        throw new AggregateError(
          [
            new SwarmError("FORK_SOURCE_NO_COMPLETED_TURN", "no turn yet"),
            new Error("socket closed")
          ],
          "Multiple workers failed to start"
        );
      })
    } as unknown as LifecycleManager;

    const res = await executeToolCall(
      stubOrch,
      coordCaller,
      "swarm",
      { action: "add", name: "a", brief: "b" },
      undefined,
      undefined,
      { errorLogPath }
    );
    expect(res.isError).toBe(true);
    const payload = JSON.parse(res.content[0]!.text);
    expect(payload.error_code).toBe("APP_SERVER_RPC_ERROR");
    expect(payload.details.failures).toEqual([
      { error_code: "FORK_SOURCE_NO_COMPLETED_TURN", message: "no turn yet" },
      { error_code: "APP_SERVER_RPC_ERROR", message: "socket closed" }
    ]);

    // Unwritable errorLogPath (path pointing through a regular file) never throws
    const blockerFile = path.join(tmpDir, "not-a-dir");
    fs.writeFileSync(blockerFile, "x", "utf8");
    const safeRes = await executeToolCall(
      stubOrch,
      coordCaller,
      "swarm",
      { action: "add", name: "a", brief: "b" },
      undefined,
      undefined,
      { errorLogPath: path.join(blockerFile, "errors.log") }
    );
    expect(safeRes.isError).toBe(true);
  });

  it("restricts MCP servers and plugins when worker allowlists are configured, always excludes swarm/swarm_direct, and keeps static assertion-integrity wording", async () => {
    vi.stubEnv("CODEX_SWARM_WORKER_MCP_ALLOWLIST", " extra_a , swarm , swarm_direct ");
    appServer.configAllowlist = ["extra_b", "swarm"];

    const res = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "qa",
      brief: "Run visual checks."
    });
    expect(res).toMatchObject({ status: "added" });

    const startCall = appServer.calls.find((c) => c.method === "thread/fork");
    const cfg = (startCall?.params as { config: Record<string, unknown> }).config;

    expect(cfg["mcp_servers.node_repl.enabled"]).toBe(false);
    expect(cfg).not.toHaveProperty("mcp_servers.extra_a.enabled");
    expect(cfg).not.toHaveProperty("mcp_servers.extra_b.enabled");
    expect(cfg["mcp_servers.openchatcut.enabled"]).toBe(false);
    expect(cfg["mcp_servers.swarm.enabled"]).toBe(false);
    expect(cfg["mcp_servers.swarm_direct.enabled"]).toBe(false);
    expect(cfg["plugins.browser@openai-bundled.enabled"]).toBe(false);

    const instructions = buildWorkerDeveloperInstructions({
      logicalName: "qa",
      instanceId: "qa#1",
      parentName: "coordinator",
      workspaceMode: "inherit",
      workspacePath: repoDir,
      sandboxMode: "workspace-write",
      ownedPaths: ["src/**"],
      channels: ["main"]
    });
    expect(instructions).toContain("<= 2 resized single-pass JPEG images");
    expect(instructions).toContain(
      "Never change, relax, or rewrite failing assertions to force a pass—file a concrete review defect to the owning @author instead."
    );
  });

  it("marks worker KILLED (not deleted) when failure occurs at turn/start after thread creation", async () => {
    appServer.failTurnStartForThread.add("worker-thread-1");
    await expect(
      manager.handleSwarmTool(coordCaller, {
        action: "add",
        name: "world",
        brief: "Build world."
      })
    ).rejects.toThrow("turn/start rejected");

    const swarm = store.listSwarms(true)[0]!;
    const members = store.listMembers(swarm.swarmId, { includeKilled: true });
    const world = members.find((m) => m.instanceId === "world#1");
    expect(world?.phase).toBe("KILLED");
    expect(world?.threadId).toBe("worker-thread-1");
    expect(appServer.calls.some((c) => c.method === "thread/delete")).toBe(true);
  });

  it("throws FORK_SOURCE_NO_COMPLETED_TURN when coordinator has no turns or an inProgress turn with no userMessage", async () => {
    appServer.threads.push({
      id: "coord-empty-1",
      cwd: fs.realpathSync.native(repoDir),
      source: "exec",
      turns: [{ id: "t0", status: "inProgress", items: [{ type: "agentMessage", text: "thinking" }] }]
    });

    await expect(
      manager.handleSwarmTool(coordCaller, {
        action: "add",
        name: "world",
        fork: "coordinator",
        brief: "Build world."
      })
    ).rejects.toMatchObject({ code: "FORK_SOURCE_NO_COMPLETED_TURN" });
  });
});
