import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { READ_BOARD_MAX_BYTES, readBoard } from "../../src/engine/board-engine.js";
import { MentionRouter } from "../../src/engine/mention-router.js";
import type { CallerContext } from "../../src/shared/contracts.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

describe("read_board output byte budget", () => {
  let tmpDir = "";
  let store: SwarmStore | undefined;

  afterEach(() => {
    store?.close();
    store = undefined;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("budgets pinned rows with messages and reports omitted pins", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-v052-board-"));
    store = new SwarmStore(path.join(tmpDir, "state.sqlite"));
    store.createSwarm({ swarmId: "budget", cwd: tmpDir, repoRoot: tmpDir, title: "budget", coordinatorModel: "gpt-5.4" });
    for (let i = 0; i < 100; i++) {
      store.appendMessage({
        swarmId: "budget",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "contract",
        text: `Pinned contract ${i} ${"测".repeat(120)}`
      });
    }
    store.appendMessage({
      swarmId: "budget",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "A regular board message"
    });

    const router = new MentionRouter(store);
    const caller: CallerContext = { role: "coordinator", bridgeSessionId: "bridge", codexThreadId: null, cwd: tmpDir };
    const output = readBoard(
      store,
      router,
      caller,
      { limit: 200 },
      { swarm: store.getSwarm("budget"), actorMember: null, actorInstanceId: "coordinator#1" },
      () => { throw new Error("status not expected"); }
    );

    if (!("messages" in output)) throw new Error("Expected a message board output");
    expect(output.pinned.length).toBeLessThan(100);
    expect(output.pinned.length).toBeGreaterThan(0);
    expect(output.messages.length).toBeGreaterThan(0);
    expect(output.note).toContain("pinned entr");
    expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThanOrEqual(READ_BOARD_MAX_BYTES);
  });

  it("keeps exact sequence reads complete even when the output exceeds the range budget", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-v052-board-exact-"));
    store = new SwarmStore(path.join(tmpDir, "state.sqlite"));
    store.createSwarm({ swarmId: "exact", cwd: tmpDir, repoRoot: tmpDir, title: "exact", coordinatorModel: "gpt-5.4" });
    const seqs: number[] = [];
    for (let i = 0; i < 5; i++) {
      seqs.push(store.appendMessage({
        swarmId: "exact",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "contract",
        text: `${i} ${"界".repeat(2000)}`
      }).seq);
    }
    const router = new MentionRouter(store);
    const caller: CallerContext = { role: "coordinator", bridgeSessionId: "bridge", codexThreadId: null, cwd: tmpDir };
    const output = readBoard(
      store,
      router,
      caller,
      { seqs },
      { swarm: store.getSwarm("exact"), actorMember: null, actorInstanceId: "coordinator#1" },
      () => { throw new Error("status not expected"); }
    );

    if (!("messages" in output)) throw new Error("Expected a message board output");
    expect(output.messages.map((message) => message.seq)).toEqual(seqs);
    expect(output.note).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeGreaterThan(READ_BOARD_MAX_BYTES);
  });

  it("omits an oversized first range message and points to an exact-sequence read", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-v052-board-oversized-"));
    store = new SwarmStore(path.join(tmpDir, "state.sqlite"));
    store.createSwarm({ swarmId: "oversized", cwd: tmpDir, repoRoot: tmpDir, title: "oversized", coordinatorModel: "gpt-5.4" });
    const message = store.appendMessage({
      swarmId: "oversized",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "x".repeat(20_000)
    });
    const router = new MentionRouter(store);
    const caller: CallerContext = { role: "coordinator", bridgeSessionId: "bridge", codexThreadId: null, cwd: tmpDir };
    const output = readBoard(
      store,
      router,
      caller,
      { limit: 1 },
      { swarm: store.getSwarm("oversized"), actorMember: null, actorInstanceId: "coordinator#1" },
      () => { throw new Error("status not expected"); }
    );

    if (!("messages" in output)) throw new Error("Expected a message board output");
    expect(output.messages).toEqual([]);
    expect(output.note).toContain(`seqs=[${message.seq}]`);
    expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThanOrEqual(READ_BOARD_MAX_BYTES);
  });
});
