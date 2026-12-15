import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DeterministicMonitor } from "../../src/engine/deterministic-monitor.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

describe("monitor and recipient storage optimizations", () => {
  let tmpDir = "";
  let store: SwarmStore | undefined;

  afterEach(() => {
    store?.close();
    store = undefined;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setup() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-v052-monitor-store-"));
    const sqlitePath = path.join(tmpDir, "state.sqlite");
    store = new SwarmStore(sqlitePath);
    store.createSwarm({ swarmId: "s1", cwd: tmpDir, repoRoot: null, coordinatorModel: "model", nowMs: 1_000 });
    const worker = store.addMember({
      swarmId: "s1",
      logicalName: "worker",
      parentInstanceId: "coordinator#1",
      model: "model",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      runState: "waiting",
      initialCursorSeq: 0,
      nowMs: 1_000
    });
    return { sqlitePath, worker };
  }

  it("finds unresolved messages older than the former 200 message scan window", async () => {
    const { worker } = setup();
    store!.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@worker please answer this early question",
      mentions: [{ targetInstanceId: worker.instanceId, mentionToken: "@worker" }],
      nowMs: 1_000
    });
    for (let n = 0; n < 225; n++) {
      store!.appendMessage({
        swarmId: "s1",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: `unrelated ${n}`,
        nowMs: 1_000
      });
    }
    const posts: string[] = [];
    const monitor = new DeterministicMonitor({
      store: store!,
      orchestrator: { postSystemMessage: async (_id: string, text: string) => { posts.push(text); } } as any,
      quietThresholdMs: 100
    });

    await monitor.runScanOnce(50_000);

    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain(`@${worker.logicalName}`);
    expect(posts[0]).toContain("#1");
  });

  it("allows only one monitor scan to execute while an alert post is pending", async () => {
    const { worker } = setup();
    store!.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@worker answer",
      mentions: [{ targetInstanceId: worker.instanceId, mentionToken: "@worker" }],
      nowMs: 1_000
    });
    let releasePost!: () => void;
    const gate = new Promise<void>((resolve) => { releasePost = resolve; });
    let postCount = 0;
    const monitor = new DeterministicMonitor({
      store: store!,
      orchestrator: {
        postSystemMessage: async () => {
          postCount++;
          await gate;
        }
      } as any,
      quietThresholdMs: 100
    });

    const firstScan = monitor.runScanOnce(50_000);
    await Promise.resolve();
    await monitor.runScanOnce(50_001);
    releasePost();
    await firstScan;

    expect(postCount).toBe(1);
  });

  it("backfills a transactional recipient index from the legacy mentions_json column", () => {
    const { sqlitePath, worker } = setup();
    store!.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@worker first",
      mentions: [{ targetInstanceId: worker.instanceId, mentionToken: "@worker" }],
      nowMs: 2_000
    });
    store!.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "blocker",
      text: "@worker second",
      mentions: [{ targetInstanceId: worker.instanceId, mentionToken: "@worker" }],
      nowMs: 3_000
    });
    store!.close();
    store = undefined;

    // Simulate an existing database created before the recipient index migration.
    const legacyDb = new DatabaseSync(sqlitePath);
    legacyDb.exec("DROP TABLE message_mentions;");
    legacyDb.close();

    store = new SwarmStore(sqlitePath);
    const result = store.getPendingWakeMessages({
      swarmId: "s1",
      instanceId: worker.instanceId,
      role: "worker",
      since: 0,
      mentionsOnly: true
    });
    expect(result.map((message) => message.seq)).toEqual([1, 2]);
    const db = new DatabaseSync(sqlitePath, { readOnly: true });
    expect(db.prepare("SELECT mention_token FROM message_mentions WHERE swarm_id=? AND target_instance_id=? ORDER BY seq").all("s1", worker.instanceId)).toEqual([
      { mention_token: "@worker" },
      { mention_token: "@worker" }
    ]);
    db.close();
  });
});
