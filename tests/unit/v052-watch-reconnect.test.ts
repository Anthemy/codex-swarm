import http from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { BoardMessageView, SwarmStatusOutput } from "../../src/shared/contracts.js";
import { runTuiWatch } from "../../src/ui/tui-watch.js";

describe("TUI watch SSE recovery", () => {
  it("reconnects with a fresh snapshot and suppresses replayed message sequences", async () => {
    const msg1: BoardMessageView = {
      seq: 1,
      agent: "coordinator",
      instance_id: "coordinator#1",
      channel: "main",
      kind: "discovery",
      text: "First message",
      artifacts: [],
      delivery: "queue",
      time: new Date(1_000).toISOString()
    };
    const gapMessages = Array.from({ length: 101 }, (_, index) => ({
      ...msg1,
      seq: index + 2,
      text: `Gap message ${index + 2}`
    }));
    const makeStatus = (title: string, memberState: "working" | "waiting"): SwarmStatusOutput => ({
      swarm_id: "recover-me",
      title,
      board_url: "http://127.0.0.1/board",
      head_seq: memberState === "working" ? 1 : 102,
      channels: [],
      members: [{
        instance_id: "worker#1",
        name: "worker",
        generation: 1,
        role: "worker",
        parent: "coordinator#1",
        model: "gpt-5.4",
        model_provider: null,
        effort: "high",
        state: memberState,
        sandbox: "read-only",
        workspace_mode: "inherit",
        workspace_path: ".",
        owned_paths: [],
        channels: ["main"],
        compaction_count: 0,
        last_read_seq: 1,
        last_post_seq: null,
        last_error_code: null
      }]
    });
    const snapshot = (title: string, memberState: "working" | "waiting", messages: BoardMessageView[]) =>
      `data: ${JSON.stringify({
        type: "snapshot",
        swarmId: "recover-me",
        status: makeStatus(title, memberState),
        recentMessages: messages
      })}\n\n`;

    let connections = 0;
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/api/swarms/recover-me/messages")) {
        const url = new URL(req.url, "http://127.0.0.1");
        const before = Number(url.searchParams.get("before"));
        const messages = gapMessages.filter((message) => message.seq < before).slice(-200);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ swarmId: "recover-me", messages, hasMore: false }));
        return;
      }
      if (!req.url?.startsWith("/api/swarms/recover-me/events")) {
        res.writeHead(404).end();
        return;
      }
      connections++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (connections === 1) {
        res.write(snapshot("Before disconnect", "working", [msg1]));
        res.end();
        return;
      }
      res.write(snapshot("Recovered snapshot", "waiting", [msg1, ...gapMessages.slice(1)]));
      res.write(`data: ${JSON.stringify({ type: "message_posted", swarmId: "recover-me", message: gapMessages[0] })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "message_posted", swarmId: "recover-me", message: gapMessages[100] })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "message_posted", swarmId: "recover-me", message: gapMessages[100] })}\n\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
    const controller = new AbortController();
    const watchPromise = runTuiWatch({
      daemonUrl: `http://127.0.0.1:${port}`,
      uiToken: "token",
      swarmId: "recover-me",
      output,
      signal: controller.signal
    });

    try {
      const deadline = Date.now() + 3_000;
      while (!chunks.join("").includes("Gap message 102") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(connections).toBe(2);
      const recoveredOutput = chunks.join("");
      expect(recoveredOutput).toContain("Before disconnect");
      expect(recoveredOutput).toContain("[member] worker (worker#1) -> waiting");
      expect(recoveredOutput.split("First message").length - 1).toBe(1);
      expect(recoveredOutput.split("coordinator: Gap message 2\n").length - 1).toBe(1);
      expect(recoveredOutput.split("coordinator: Gap message 3\n").length - 1).toBe(1);
      expect(recoveredOutput.split("coordinator: Gap message 102\n").length - 1).toBe(1);
    } finally {
      controller.abort();
      await watchPromise;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      output.destroy();
    }
  });
});
