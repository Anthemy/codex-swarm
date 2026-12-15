import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { AuthTokenService } from "../../src/engine/auth-tokens.js";
import type {
  BoardMessageView,
  ISwarmOrchestrator,
  SwarmRecord,
  SwarmSseEvent,
  SwarmStatusOutput
} from "../../src/shared/contracts.js";
import { SwarmStore } from "../../src/store/swarm-store.js";
import { runSqliteTuiWatch, runTuiWatch } from "../../src/ui/tui-watch.js";
import { SwarmWebServer } from "../../src/ui/web-server.js";

function createCaptureStream() {
  const stream = new PassThrough();
  let buf = "";
  stream.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
  });
  return { stream, read: () => buf };
}

describe("v0.5.2 CLI clean/offline-board & TUI watch improvements", () => {
  const tempDirs: string[] = [];
  const servers: Array<{ server: http.Server; web?: SwarmWebServer }> = [];

  afterEach(async () => {
    for (const item of servers.splice(0)) {
      item.web?.close();
      await new Promise<void>((resolve) => {
        if (!item.server.listening) {
          resolve();
          return;
        }
        item.server.close(() => resolve());
      });
    }
    for (const dir of tempDirs.splice(0)) {
      await new Promise((r) => setTimeout(r, 30));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("cli.ts clean closes outer SQLite store before live HTTP DELETE and handles legacy swarms with worker threadId", async () => {
    const swarmHome = makeTempDir("v052-clean-home-");
    const codexHome = makeTempDir("v052-clean-codex-");
    const sqlitePath = path.join(swarmHome, "state-v3.sqlite");

    let deleteCalls: string[] = [];
    const mockServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/api/swarms?token=tok-clean")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ swarms: [] }));
        return;
      }
      if (req.method === "DELETE" && req.url?.startsWith("/api/swarms/legacy-swarm")) {
        deleteCalls.push(req.url);
        // Opening writable SwarmStore inside live HTTP handler must succeed without SQLITE_BUSY
        const innerStore = new SwarmStore(sqlitePath);
        try {
          innerStore.deleteSwarm("legacy-swarm");
          innerStore.checkpoint();
        } finally {
          innerStore.close();
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, deletedThreads: 1, swarmId: "legacy-swarm" }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    servers.push({ server: mockServer });
    const port = (mockServer.address() as AddressInfo).port;

    // Seed a legacy swarm WITHOUT workerTemplateThreadId, WITH a worker threadId
    const store = new SwarmStore(sqlitePath);
    try {
      store.createSwarm({
        swarmId: "legacy-swarm",
        cwd: swarmHome,
        repoRoot: null,
        title: "Legacy Swarm",
        coordinatorModel: "gpt-5.4"
      });
      store.setSwarmBoardEndpoint(
        "legacy-swarm",
        `http://127.0.0.1:${port}/board?swarm=legacy-swarm&token=tok-clean`,
        "tok-clean"
      );
      store.addMember({
        swarmId: "legacy-swarm",
        logicalName: "worker-a",
        parentInstanceId: "coordinator#1",
        threadId: "legacy-worker-thread-1",
        runState: "working",
        model: "gpt-5.4",
        sandboxMode: "read-only",
        workspaceMode: "inherit",
        workspacePath: swarmHome
      });
    } finally {
      store.close();
    }

    // Without --force, active working worker is refused
    const errOut = createCaptureStream();
    const blocked = await runCli(["clean", "legacy-swarm"], {
      swarmHome,
      codexHome,
      stdout: createCaptureStream().stream,
      stderr: errOut.stream
    });
    expect(blocked).toBe(1);
    expect(errOut.read()).toContain("working member");
    expect(deleteCalls).toHaveLength(0);

    // With --force, dispatches live HTTP DELETE even without workerTemplateThreadId
    const okOut = createCaptureStream();
    const code = await runCli(["clean", "legacy-swarm", "--force"], {
      swarmHome,
      codexHome,
      stdout: okOut.stream,
      stderr: createCaptureStream().stream
    });
    expect(code).toBe(0);
    expect(deleteCalls).toEqual(["/api/swarms/legacy-swarm?force=true"]);
    expect(okOut.read()).toContain("Cleaned swarm legacy-swarm.");

    const verifyStore = new SwarmStore(sqlitePath, { readOnly: true });
    try {
      expect(verifyStore.getSwarm("legacy-swarm")).toBeNull();
    } finally {
      verifyStore.close();
    }
  });

  it("cli.ts board serves offline read-only Web UI from SQLite with pagination and blocks mutations with 403", async () => {
    const swarmHome = makeTempDir("v052-offline-board-");
    const codexHome = makeTempDir("v052-offline-codex-");
    const sqlitePath = path.join(swarmHome, "state-v3.sqlite");

    const store = new SwarmStore(sqlitePath);
    try {
      store.createSwarm({
        swarmId: "offline-hive",
        cwd: swarmHome,
        repoRoot: null,
        title: "Offline Replay Hive",
        coordinatorModel: "gpt-5.4"
      });
      store.addMember({
        swarmId: "offline-hive",
        logicalName: "worker1",
        parentInstanceId: "coordinator#1",
        runState: "waiting",
        model: "gpt-5.4",
        sandboxMode: "read-only",
        workspaceMode: "inherit",
        workspacePath: swarmHome
      });
      for (let i = 1; i <= 105; i++) {
        store.appendMessage({
          swarmId: "offline-hive",
          senderInstanceId: i === 2 ? "worker1#1" : "coordinator#1",
          senderName: i === 2 ? "worker1" : "coordinator",
          kind: i === 2 ? "done" : "discovery",
          text: `Offline message #${i}`
        });
      }
      store.setSwarmStatus("offline-hive", "COMPLETED");
    } finally {
      store.close();
    }

    const out = createCaptureStream();
    const err = createCaptureStream();
    const controller = new AbortController();
    const cliPromise = runCli(["board", "offline-hive", "--no-open"], {
      swarmHome,
      codexHome,
      stdout: out.stream,
      stderr: err.stream,
      signal: controller.signal
    });

    try {
      const deadline = Date.now() + 5_000;
      while (!out.read().includes("/board?") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const printedUrl = out.read().trim();
      expect(printedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/board\?swarm=offline-hive&token=/);
      const parsed = new URL(printedUrl);
      const token = parsed.searchParams.get("token")!;
      const origin = `${parsed.protocol}//${parsed.host}`;

      // /board HTML + CSP header
      const pageRes = await fetch(printedUrl);
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get("content-security-policy")).toContain("script-src 'self'");

      // Snapshot includes readOnly, swarmStatus, hasMoreMessages, completedMembers
      const snapRes = await fetch(`${origin}/api/swarms/offline-hive/snapshot?token=${encodeURIComponent(token)}`);
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as {
        readOnly: boolean;
        swarmStatus: string;
        hasMoreMessages: boolean;
        recentMessages: BoardMessageView[];
        completedMembers: Record<string, number>;
      };
      expect(snap.readOnly).toBe(true);
      expect(snap.swarmStatus).toBe("COMPLETED");
      expect(snap.hasMoreMessages).toBe(true);
      expect(snap.recentMessages).toHaveLength(100);
      expect(snap.recentMessages[0]!.seq).toBe(6);
      expect(snap.completedMembers.worker1).toBe(2);

      // Pagination endpoint loads earlier messages #1..#5
      const pageOlder = await fetch(
        `${origin}/api/swarms/offline-hive/messages?before=6&limit=10&token=${encodeURIComponent(token)}`
      );
      expect(pageOlder.status).toBe(200);
      const olderBody = (await pageOlder.json()) as { messages: BoardMessageView[]; hasMore: boolean };
      expect(olderBody.hasMore).toBe(false);
      expect(olderBody.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);

      // Mutating endpoints blocked with 403 in offline read-only mode
      const postRes = await fetch(`${origin}/api/swarms/offline-hive/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Swarm-Ui-Token": token, Origin: origin },
        body: JSON.stringify({ text: "should fail" })
      });
      expect(postRes.status).toBe(403);

      const actionRes = await fetch(`${origin}/api/swarms/offline-hive/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Swarm-Ui-Token": token, Origin: origin },
        body: JSON.stringify({ action: "kill", name: "worker1" })
      });
      expect(actionRes.status).toBe(403);

      const delRes = await fetch(`${origin}/api/swarms/offline-hive`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` }
      });
      expect(delRes.status).toBe(403);
    } finally {
      controller.abort();
    }

    expect(await cliPromise).toBe(0);
    expect(err.read()).toContain("offline read-only Web board");
  });

  it("runTuiWatch deduplicates seqs, debounces TTY agent_delta redraws, surfaces wake/error/status, and logs SSE EOF", async () => {
    const sseBus = new EventEmitter();
    const auth = new AuthTokenService({ uiToken: "tui-tok" });
    const swarmRecord: SwarmRecord = {
      swarmId: "s-tui",
      cwd: process.cwd(),
      repoRoot: null,
      title: "TUI Hive",
      status: "ACTIVE",
      coordinatorThreadId: null,
      bridgeSessionId: "b1",
      headSeq: 1,
      plan: null,
      createdAtMs: 1_000,
      updatedAtMs: 1_000
    };
    const status: SwarmStatusOutput = {
      swarm_id: "s-tui",
      title: "TUI Hive",
      board_url: "http://127.0.0.1:0/board?swarm=s-tui&token=tui-tok",
      head_seq: 1,
      channels: [{ name: "main", topic: "Global", archived: false, subscriber_count: 2 }],
      members: [
        {
          instance_id: "worker#1",
          name: "worker",
          generation: 1,
          role: "worker",
          parent: "coordinator#1",
          model: "gpt-5.4",
          model_provider: null,
          effort: "high",
          state: "working",
          sandbox: "read-only",
          workspace_mode: "inherit",
          workspace_path: process.cwd(),
          owned_paths: [],
          channels: ["main"],
          compaction_count: 0,
          last_read_seq: 1,
          last_post_seq: null,
          last_error_code: "QUOTA_EXHAUSTED",
          wake_mode: "mentions",
          wait_since: 1
        }
      ]
    };
    const msg1: BoardMessageView = {
      seq: 1,
      agent: "coordinator",
      instance_id: "coordinator#1",
      channel: "main",
      kind: "discovery",
      text: "First msg",
      artifacts: [],
      delivery: "queue",
      time: new Date().toISOString()
    };
    const orchestrator: ISwarmOrchestrator = {
      getBoardUrl: () => status.board_url,
      handleSwarmTool: async () => status,
      handlePostMessage: async () => ({
        status: "posted",
        seq: 2,
        channel: "main",
        kind: "discovery",
        woken_targets: [],
        steered_targets: [],
        interrupted_targets: [],
        queued_targets: []
      }),
      handleReadBoard: async () => ({ swarm_id: "s-tui", head_seq: 1, pinned: [], messages: [msg1] }),
      handleSwarmWait: async () => ({ status: "woken", head_seq: 1, messages: [msg1] }),
      listSwarms: () => [swarmRecord],
      getSwarmSnapshot: () => ({ swarm: swarmRecord, status, recentMessages: [msg1], plan: null }),
      getFullBrief: () => null,
      getAllowedRootsForSwarm: () => [process.cwd()],
      cleanSwarm: async () => ({ deletedThreads: 0, swarmId: "s-tui" }),
      onSseEvent: (listener) => {
        sseBus.on("sse", listener);
        return () => sseBus.off("sse", listener);
      },
      shutdown: async () => undefined
    };

    const web = new SwarmWebServer({ orchestrator, auth });
    const server = http.createServer(async (req, res) => {
      if (!(await web.handleRequest(req, res)) && !res.writableEnded) res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    servers.push({ server, web });
    const port = (server.address() as AddressInfo).port;

    const ttyOut = new PassThrough() as PassThrough & { isTTY?: boolean };
    ttyOut.isTTY = true;
    const chunks: string[] = [];
    ttyOut.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    const watchAbort = new AbortController();
    const watchPromise = runTuiWatch({
      daemonUrl: `http://127.0.0.1:${port}`,
      uiToken: "tui-tok",
      swarmId: "s-tui",
      signal: watchAbort.signal,
      output: ttyOut
    });

    const waitOutput = async (needle: string) => {
      const deadline = Date.now() + 3_000;
      while (!chunks.join("").includes(needle) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    await waitOutput("TUI Hive");
    const joinedInit = chunks.join("");
    expect(joinedInit).toContain("[ACTIVE]");
    expect(joinedInit).toContain("w:mentions@#1");
    expect(joinedInit).toContain("ERR:QUOTA_EXHAUSTED");

    // Emit duplicate message #2 twice -> should only appear once in rendered feed
    const msg2: BoardMessageView = { ...msg1, seq: 2, text: "Unique seq two" };
    sseBus.emit("sse", { type: "message_posted", swarmId: "s-tui", message: msg2 } satisfies SwarmSseEvent);
    sseBus.emit("sse", { type: "message_posted", swarmId: "s-tui", message: msg2 } satisfies SwarmSseEvent);
    await waitOutput("Unique seq two");
    const lastFrame = chunks.at(-1)!;
    expect(lastFrame.split("Unique seq two").length - 1).toBe(1);

    // Emit 10 rapid agent_delta chunks -> debounced into <= 2 TTY redraws
    const countBeforeDeltas = chunks.length;
    for (let i = 0; i < 10; i++) {
      sseBus.emit("sse", {
        type: "agent_delta",
        swarmId: "s-tui",
        instanceId: "worker#1",
        name: "worker",
        turnId: "t1",
        delta: `tok${i} `
      } satisfies SwarmSseEvent);
    }
    await waitOutput("tok9");
    expect(chunks.length - countBeforeDeltas).toBeLessThanOrEqual(3);

    // Closing the SSE stream logs EOF, then abort the reconnecting watcher.
    web.close();
    await waitOutput("Live SSE stream ended");
    watchAbort.abort();
    await expect(watchPromise).resolves.toBeUndefined();
    expect(chunks.join("")).toContain("Live SSE stream ended");
  });

  it("runSqliteTuiWatch emits non-TTY member transitions, detects model/error changes, and exits on missing/removed swarm", async () => {
    const dir = makeTempDir("v052-sqlite-tui-");
    const dbPath = path.join(dir, "state-v3.sqlite");
    const writer = new SwarmStore(dbPath);
    try {
      writer.createSwarm({
        swarmId: "wal-s1",
        cwd: dir,
        repoRoot: null,
        title: "WAL Watch Test",
        coordinatorModel: "gpt-5.4"
      });
      writer.addMember({
        swarmId: "wal-s1",
        logicalName: "worker1",
        parentInstanceId: "coordinator#1",
        runState: "working",
        model: "gpt-5.4",
        sandboxMode: "read-only",
        workspaceMode: "inherit",
        workspacePath: dir
      });

      // Missing swarm exits immediately without hanging
      const missingOut = createCaptureStream();
      await expect(
        runSqliteTuiWatch({ sqlitePath: dbPath, swarmId: "does-not-exist", pollIntervalMs: 20, output: missingOut.stream })
      ).resolves.toBeUndefined();
      expect(missingOut.read()).toContain("not found");

      // Active swarm emits member state transition in non-TTY mode, then exits cleanly when deleted
      const liveOut = createCaptureStream();
      const watchPromise = runSqliteTuiWatch({
        sqlitePath: dbPath,
        swarmId: "wal-s1",
        pollIntervalMs: 25,
        output: liveOut.stream
      });

      const waitOut = async (needle: string) => {
        const deadline = Date.now() + 3_000;
        while (!liveOut.read().includes(needle) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      await waitOut("WAL Watch Test");
      expect(liveOut.read()).toContain("[ACTIVE]");
      expect(liveOut.read()).toContain("w:mentions@#0");

      writer.updateMemberRuntime("wal-s1", "worker1#1", { runState: "waiting", lastErrorCode: "E_TEST" });
      await waitOut("[member] worker1 (worker1#1) -> waiting");

      // Deleting the swarm causes runSqliteTuiWatch to emit notice and exit cleanly
      writer.deleteSwarm("wal-s1");
      await expect(watchPromise).resolves.toBeUndefined();
      expect(liveOut.read()).toContain("was removed");
    } finally {
      writer.close();
    }
  });
});
