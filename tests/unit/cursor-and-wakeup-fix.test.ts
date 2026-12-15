import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeterministicMonitor } from "../../src/engine/deterministic-monitor.js";
import { MentionRouter } from "../../src/engine/mention-router.js";
import { TurnDriver } from "../../src/engine/turn-driver.js";
import { WakeupScheduler } from "../../src/engine/wakeup-scheduler.js";
import type { WorkerTransport } from "../../src/engine/worker-transport.js";
import type { WorkspaceOps } from "../../src/engine/workspace-ops.js";
import type { ServerNotification } from "../../src/protocol/types.js";
import type {
  CallerContext,
  IAppServerClient,
  ISwarmOrchestrator,
  MemberRecord
} from "../../src/shared/contracts.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

function createFakeAppServer() {
  const requests: Array<{ method: string; params: unknown }> = [];
  let turnCounter = 0;
  const appServer: IAppServerClient = {
    start: async () => undefined,
    close: async () => undefined,
    isConnected: () => true,
    request: async <TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> => {
      requests.push({ method, params });
      if (method === "turn/start") {
        turnCounter += 1;
        return { turn: { id: `turn-${turnCounter}` } } as TResponse;
      }
      return {} as TResponse;
    },
    onNotification: () => () => undefined,
    onUnexpectedExit: () => () => undefined,
    onBlockedInteractiveRequest: () => () => undefined
  };
  return { appServer, requests };
}

function createFakeWorkspaceOps(): WorkspaceOps {
  return {
    beginTurn: () => undefined,
    takeTurnFiles: () => [],
    recordFiles: () => undefined,
    recordDiff: () => undefined,
    auditTurn: async () => undefined
  } as unknown as WorkspaceOps;
}

function makeTurnCompleted(threadId: string, turnId: string): ServerNotification {
  return {
    method: "turn/completed",
    params: {
      threadId,
      turn: {
        id: turnId,
        rootTurnId: turnId,
        items: [],
        itemsView: "full",
        status: "completed",
        error: null,
        startedAt: 1,
        completedAt: 2,
        durationMs: 10
      }
    }
  } as unknown as ServerNotification;
}

function getPromptText(params: unknown): string {
  const input = (params as { input?: Array<{ text?: string }> })?.input ?? [];
  return input.map((part) => part.text ?? "").join("\n");
}

describe("Slice B regressions: store cursors, deleteUnstartedMember, and WakeupScheduler", () => {
  let tmpDir: string;
  let store: SwarmStore;
  let router: MentionRouter;
  const schedulersToClose: WakeupScheduler[] = [];
  const driversToClose: TurnDriver[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-slice-b-"));
    store = new SwarmStore(path.join(tmpDir, "state.sqlite"));
    router = new MentionRouter(store);
    store.createSwarm({
      swarmId: "s1",
      cwd: tmpDir,
      repoRoot: tmpDir,
      title: "Slice B Test",
      coordinatorModel: "gpt-5.4",
      nowMs: 1_000
    });
  });

  afterEach(() => {
    for (const d of driversToClose.splice(0)) d.close();
    for (const s of schedulersToClose.splice(0)) s.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("P0: posting #11 without reading #10 keeps sender read/delivered cursors intact, delivers #10 @sender, and does not self-wake on #11", async () => {
    // Advance head to #9
    for (let i = 1; i <= 9; i++) {
      store.appendMessage({
        swarmId: "s1",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: `seed #${i}`,
        nowMs: 1_000 + i
      });
    }
    expect(store.getSwarm("s1")!.headSeq).toBe(9);
    // Coordinator posted #1..#9 without reading; its read/delivered cursors stay at 0
    const coord = store.getMemberByInstanceId("s1", "coordinator#1")!;
    expect(coord.lastPostSeq).toBe(9);
    expect(coord.lastReadSeq).toBe(0);
    expect(coord.lastDeliveredSeq).toBe(0);

    const world = store.addMember({
      swarmId: "s1",
      logicalName: "world",
      parentInstanceId: "coordinator#1",
      threadId: "thr-world",
      runState: "working",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 9
    });
    store.updateMemberRuntime("s1", world.instanceId, { activeTurnId: "turn-init" });

    const entities = store.addMember({
      swarmId: "s1",
      logicalName: "entities",
      parentInstanceId: "coordinator#1",
      threadId: "thr-entities",
      runState: "working",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 9
    });

    // #10 mentions @world while world is busy
    const msg10 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: entities.instanceId,
      senderName: "entities",
      kind: "question",
      text: "@world what are the A/mid/B route waypoints?",
      mentions: [{ targetInstanceId: world.instanceId, mentionToken: "@world" }],
      nowMs: 2_000
    });
    expect(msg10.seq).toBe(10);

    // #11 is posted by world BEFORE reading #10
    const msg11 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: world.instanceId,
      senderName: "world",
      kind: "discovery",
      text: "Baked dust geometry; starting props",
      nowMs: 2_500
    });
    expect(msg11.seq).toBe(11);

    const worldAfterPost = store.getMemberByInstanceId("s1", world.instanceId)!;
    expect(worldAfterPost.lastPostSeq).toBe(11);
    expect(worldAfterPost.lastPostAtMs).toBe(2_500);
    expect(worldAfterPost.lastReadSeq).toBe(9);
    expect(worldAfterPost.lastDeliveredSeq).toBe(9);

    // Store pending-wake query still detects #10 and never returns sender's own #11
    for (const mentionsOnly of [true, false]) {
      const pending = store.getPendingWakeMessages({
        swarmId: "s1",
        instanceId: world.instanceId,
        role: "worker",
        since: 9,
        mentionsOnly
      });
      expect(pending.map((m) => m.seq)).toEqual([10]);
    }

    // TurnDriver natural-turn parking schedules wakeup for #10 and skips self-post #11
    const { appServer, requests } = createFakeAppServer();
    const wakeups = new WakeupScheduler(
      store,
      appServer,
      router,
      { resume: vi.fn(async () => undefined) } as unknown as WorkerTransport,
      () => undefined,
      () => undefined,
      0,
      0,
      60_000,
      60_000
    );
    schedulersToClose.push(wakeups);

    const turnDriver = new TurnDriver({
      store,
      appServer,
      router,
      workspaceOps: createFakeWorkspaceOps(),
      wakeups,
      emitSse: () => undefined,
      emitMemberUpdated: () => undefined,
      postSystemMessage: async () => ({
        status: "posted",
        seq: 0,
        channel: "main",
        kind: "discovery",
        woken_targets: [],
        steered_targets: [],
        interrupted_targets: [],
        queued_targets: []
      }),
      getMonitor: () => null,
      idleEvictMs: 60_000,
      interruptWaitTimeoutMs: 100
    });
    driversToClose.push(turnDriver);

    await turnDriver.handleNotification(makeTurnCompleted("thr-world", "turn-init"));
    await new Promise((resolve) => setTimeout(resolve, 25));

    const firstTurnStarts = requests.filter((r) => r.method === "turn/start");
    expect(firstTurnStarts).toHaveLength(1);
    const wakeupPrompt = getPromptText(firstTurnStarts[0]!.params);
    expect(wakeupPrompt).toContain("#10 [main] (question) entities: @world what are the A/mid/B route waypoints?");
    expect(wakeupPrompt).not.toContain("Baked dust geometry");

    const worldAfterWake = store.getMemberByInstanceId("s1", world.instanceId)!;
    expect(worldAfterWake.lastDeliveredSeq).toBe(10);

    // Completing the second turn with no new external messages must NOT self-wake on #11 (even in wakeMode="anything")
    store.updateMemberRuntime("s1", world.instanceId, { wakeMode: "anything" });
    await turnDriver.handleNotification(makeTurnCompleted("thr-world", "turn-1"));
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(requests.filter((r) => r.method === "turn/start")).toHaveLength(1);
    expect(store.getMemberByInstanceId("s1", world.instanceId)!.runState).toBe("waiting");
  });

  it("P0: DeterministicMonitor detects unread #10 @world even after world posts #11, without false stalls on self-posts", async () => {
    const world = store.addMember({
      swarmId: "s1",
      logicalName: "world",
      parentInstanceId: "coordinator#1",
      threadId: "thr-world",
      runState: "waiting",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0
    });
    const entities = store.addMember({
      swarmId: "s1",
      logicalName: "entities",
      parentInstanceId: "coordinator#1",
      threadId: "thr-entities",
      runState: "waiting",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0
    });

    // Coordinator posts an unaddressed contract (coord lastReadSeq stays 0 -> must NOT self-stall)
    store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "contract",
      text: "Shared map contract v1",
      nowMs: 1_100
    });

    // #2 mentions @world; #3 is world's post emitted BEFORE reading #2 (addressed to coordinator so Priority 1 doesn't fire first)
    const m2 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: entities.instanceId,
      senderName: "entities",
      kind: "question",
      text: "@world need spawn coords",
      mentions: [{ targetInstanceId: world.instanceId, mentionToken: "@world" }],
      nowMs: 1_200
    });
    const m3 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: world.instanceId,
      senderName: "world",
      kind: "discovery",
      text: "@coordinator initial terrain done",
      mentions: [{ targetInstanceId: "coordinator#1", mentionToken: "@coordinator" }],
      nowMs: 1_300
    });

    const systemPosts: string[] = [];
    const fakeOrchestrator = {
      postSystemMessage: async (_swarmId: string, text: string) => {
        systemPosts.push(text);
        return {
          status: "posted",
          seq: 99,
          channel: "main",
          kind: "discovery",
          woken_targets: [],
          steered_targets: [],
          interrupted_targets: [],
          queued_targets: []
        };
      }
    } as unknown as ISwarmOrchestrator;

    const monitor = new DeterministicMonitor({
      store,
      orchestrator: fakeOrchestrator,
      quietThresholdMs: 1_000,
      repeatCooldownMs: 10_000
    });

    await monitor.runScanOnce(5_000);
    expect(systemPosts).toEqual([`@world [stall] #${m2.seq} is waiting on your response.`]);
    expect(systemPosts.join("\n")).not.toContain(`#${m3.seq}`);
    expect(systemPosts.join("\n")).not.toContain("had no @mention");

    // Once world has actually read #2 and has lastPostSeq #3 >= #2, no unanswered stall fires for #2 or #3
    systemPosts.length = 0;
    store.clearMonitorAlertsForSwarm("s1");
    store.updateMemberRuntime("s1", world.instanceId, { lastReadSeq: m2.seq, lastDeliveredSeq: m2.seq });
    await monitor.runScanOnce(10_000);
    expect(systemPosts.some((p) => p.includes("@world [stall]"))).toBe(false);
    expect(systemPosts.some((p) => p.includes(`#${m3.seq} is waiting`))).toBe(false);
  });

  it("P1: deleteUnstartedMember removes thread_id IS NULL rows (allowing generation reuse) and refuses started rows", () => {
    store.createChannel({
      swarmId: "s1",
      channelName: "rendering",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator"
    });

    const unstarted = store.addMember({
      swarmId: "s1",
      logicalName: "world",
      parentInstanceId: "coordinator#1",
      threadId: null,
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir
    });
    expect(unstarted.instanceId).toBe("world#1");
    store.subscribeChannel({
      swarmId: "s1",
      channelName: "rendering",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator",
      targetInstanceId: unstarted.instanceId
    });
    expect(
      store.listChannelEvents("s1").some((ev) => ev.targetInstanceId === "world#1")
    ).toBe(true);

    // Deleting unstarted member returns true and cleans dependent channel_events
    expect(store.deleteUnstartedMember("s1", "world#1")).toBe(true);
    expect(store.getMemberByInstanceId("s1", "world#1")).toBeNull();
    expect(
      store.listChannelEvents("s1").some((ev) => ev.targetInstanceId === "world#1")
    ).toBe(false);

    // Repeating delete on missing member returns false without throwing
    expect(store.deleteUnstartedMember("s1", "world#1")).toBe(false);
    expect(store.deleteUnstartedMember("missing-swarm", "world#1")).toBe(false);

    // Re-adding "world" reuses generation #1 instead of skipping to #2
    const started = store.addMember({
      swarmId: "s1",
      logicalName: "world",
      parentInstanceId: "coordinator#1",
      threadId: "thr-world-live",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir
    });
    expect(started.instanceId).toBe("world#1");
    expect(started.generation).toBe(1);

    // Started member (thread_id IS NOT NULL) must NOT be deleted
    expect(store.deleteUnstartedMember("s1", "world#1")).toBe(false);
    expect(store.getMemberByInstanceId("s1", "world#1")?.threadId).toBe("thr-world-live");
  });

  it("P1: WakeupScheduler expands only the recipient's own brief and folds sibling or prior-generation briefs", async () => {
    const gameV1 = store.addMember({
      swarmId: "s1",
      logicalName: "game",
      parentInstanceId: "coordinator#1",
      threadId: "thr-game-1",
      runState: "waiting",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0
    });
    store.markMemberKilled({ swarmId: "s1", instanceId: gameV1.instanceId });

    const gameV2 = store.addMember({
      swarmId: "s1",
      logicalName: "game",
      parentInstanceId: "coordinator#1",
      threadId: "thr-game-2",
      runState: "waiting",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0
    });
    const verifier = store.addMember({
      swarmId: "s1",
      logicalName: "verifier",
      parentInstanceId: "coordinator#1",
      threadId: "thr-verifier-1",
      runState: "waiting",
      model: "gpt-5.4",
      sandboxMode: "read-only",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0
    });

    const padding = "x".repeat(400);
    const oldGenBrief = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "brief",
      briefTargetName: "game",
      text: `@game legacy v1 instructions ${padding} OLD_GEN_TAIL_SECRET`,
      mentions: [{ targetInstanceId: gameV1.instanceId, mentionToken: "@game" }]
    });
    const siblingBrief = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "brief",
      briefTargetName: "verifier",
      text: `@verifier verify every frame ${padding} SIBLING_BRIEF_TAIL_SECRET`,
      mentions: [
        { targetInstanceId: verifier.instanceId, mentionToken: "@verifier" },
        { targetInstanceId: gameV2.instanceId, mentionToken: "@game" }
      ]
    });
    const ownBrief = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "brief",
      briefTargetName: "game",
      text: `@game own full assignment ${padding} OWN_BRIEF_TAIL_MARKER`,
      mentions: [{ targetInstanceId: gameV2.instanceId, mentionToken: "@game" }]
    });
    const ping = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@game fix countdownSec",
      mentions: [{ targetInstanceId: gameV2.instanceId, mentionToken: "@game" }]
    });

    const { appServer, requests } = createFakeAppServer();
    const wakeups = new WakeupScheduler(
      store,
      appServer,
      router,
      { resume: vi.fn(async () => undefined) } as unknown as WorkerTransport,
      () => undefined,
      () => undefined,
      0,
      0,
      60_000,
      60_000
    );
    schedulersToClose.push(wakeups);

    wakeups.schedule("s1", gameV2.instanceId, 0);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const turnStarts = requests.filter((r) => r.method === "turn/start");
    expect(turnStarts).toHaveLength(1);
    const prompt = getPromptText(turnStarts[0]!.params);

    // Recipient's own brief expands in full
    expect(prompt).toContain("OWN_BRIEF_TAIL_MARKER");
    expect(prompt).not.toContain(`call read_board{seqs:[${ownBrief.seq}]}`);

    // Sibling brief (even with secondary @game mention) stays folded to compact header
    expect(prompt).toContain(`[brief -> @verifier |`);
    expect(prompt).toContain(`call read_board{seqs:[${siblingBrief.seq}]}`);
    expect(prompt).not.toContain("SIBLING_BRIEF_TAIL_SECRET");

    // Prior-generation brief for game#1 stays folded/collapsed when waking game#2
    expect(prompt).toContain(`#${oldGenBrief.seq}`);
    expect(prompt).not.toContain("OLD_GEN_TAIL_SECRET");

    // Ping message is present
    expect(prompt).toContain(`#${ping.seq} [main] (question) coordinator: @game fix countdownSec`);
  });

  it("P1: WakeupScheduler catches resume() failures without unhandled rejections or cursor loss", async () => {
    const worker = store.addMember({
      swarmId: "s1",
      logicalName: "game",
      parentInstanceId: "coordinator#1",
      threadId: "thr-game-stopped",
      runState: "stopped",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0
    });
    store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@game wake up",
      mentions: [{ targetInstanceId: worker.instanceId, mentionToken: "@game" }]
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const updatedEvents: MemberRecord[] = [];
      const { appServer, requests } = createFakeAppServer();
      const resumeMock = vi.fn(async () => {
        throw new Error("resume rpc boom");
      });
      const wakeups = new WakeupScheduler(
        store,
        appServer,
        router,
        { resume: resumeMock } as unknown as WorkerTransport,
        (m) => updatedEvents.push(m),
        () => undefined,
        0,
        0,
        60_000,
        60_000
      );
      schedulersToClose.push(wakeups);

      wakeups.schedule("s1", worker.instanceId, 0);
      await new Promise((resolve) => setTimeout(resolve, 35));

      expect(resumeMock).toHaveBeenCalledTimes(1);
      expect(requests.filter((r) => r.method === "turn/start")).toHaveLength(0);
      expect(unhandled).toEqual([]);

      const after = store.getMemberByInstanceId("s1", worker.instanceId)!;
      expect(after.runState).toBe("stopped");
      expect(after.activeTurnId).toBeNull();
      expect(after.lastErrorCode).toBe("turnStartFailed");
      expect(after.lastErrorMessage).toBe("resume rpc boom");
      expect(after.lastDeliveredSeq).toBe(0);
      expect(updatedEvents.at(-1)?.lastErrorMessage).toBe("resume rpc boom");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("P1: coordinator swarm_wait exposes stopped_members alongside working_members and waiting_members (excluding killed)", async () => {
    store.addMember({
      swarmId: "s1",
      logicalName: "w-work",
      parentInstanceId: "coordinator#1",
      threadId: "t1",
      runState: "working",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir
    });
    store.addMember({
      swarmId: "s1",
      logicalName: "w-wait",
      parentInstanceId: "coordinator#1",
      threadId: "t2",
      runState: "waiting",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir
    });
    store.addMember({
      swarmId: "s1",
      logicalName: "w-stop",
      parentInstanceId: "coordinator#1",
      threadId: "t3",
      runState: "stopped",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir
    });
    const killed = store.addMember({
      swarmId: "s1",
      logicalName: "w-dead",
      parentInstanceId: "coordinator#1",
      threadId: "t4",
      runState: "stopped",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir
    });
    store.markMemberKilled({ swarmId: "s1", instanceId: killed.instanceId });

    store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "w-wait#1",
      senderName: "w-wait",
      kind: "done",
      text: "@coordinator [done] ready",
      mentions: [{ targetInstanceId: "coordinator#1", mentionToken: "@coordinator" }]
    });

    const { appServer } = createFakeAppServer();
    const wakeups = new WakeupScheduler(
      store,
      appServer,
      router,
      { resume: vi.fn(async () => undefined) } as unknown as WorkerTransport,
      () => undefined,
      () => undefined,
      0,
      0,
      60_000,
      60_000
    );
    schedulersToClose.push(wakeups);

    const coordCaller: CallerContext = {
      role: "coordinator",
      bridgeSessionId: "bridge-1",
      codexThreadId: null,
      cwd: tmpDir
    };
    const swarm = store.getSwarm("s1")!;
    const coordMember = store.getMemberByInstanceId("s1", "coordinator#1")!;

    const woken = await wakeups.wait(coordCaller, { since: 0, mentions_only: true }, { swarm, actorMember: coordMember });
    expect(woken.status).toBe("woken");
    if (woken.status === "woken") {
      expect(woken.working_members).toEqual(["w-work"]);
      expect(woken.waiting_members).toEqual(["w-wait"]);
      expect(woken.stopped_members).toEqual(["w-stop"]);
    }

    // Also exposed when coordinator wait exits via abort/shutdown
    const abort = new AbortController();
    abort.abort();
    const aborted = await wakeups.wait(
      coordCaller,
      { since: 1, mentions_only: true },
      { swarm: store.getSwarm("s1")!, actorMember: store.getMemberByInstanceId("s1", "coordinator#1")! },
      undefined,
      abort.signal
    );
    expect(aborted.status).toBe("woken");
    if (aborted.status === "woken") {
      expect(aborted.working_members).toEqual(["w-work"]);
      expect(aborted.waiting_members).toEqual(["w-wait"]);
      expect(aborted.stopped_members).toEqual(["w-stop"]);
    }
  });
});
