import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { SwarmError } from "../shared/errors.js";
import { resolveCodexBinary } from "./binary-resolver.js";

const MAX_STDERR_TAIL_CHARS = 4_096;

export interface TransportHandlers {
  onLine: (line: string) => void;
  onClose: (code: number | null, signal: NodeJS.Signals | null, err?: Error) => void;
}

export interface TransportAdapter {
  start(handlers: TransportHandlers): Promise<void>;
  send(payload: unknown): void;
  isOpen(): boolean;
  getStderrTail(): string;
  close(): Promise<void>;
}

export class StdioTransport implements TransportAdapter {
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private stdoutDecoder = new StringDecoder("utf8");
  private stdoutBuffer = "";
  private stderrTail = "";

  public constructor(
    private readonly options: {
      codexBin?: string;
      args: string[];
      cwd: string;
      env: NodeJS.ProcessEnv;
    }
  ) {}

  public isOpen(): boolean {
    return (
      this.child !== null &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      !this.child.stdin.destroyed
    );
  }

  public getStderrTail(): string {
    return this.stderrTail;
  }

  public async start(handlers: TransportHandlers): Promise<void> {
    const codexBin = this.options.codexBin ?? resolveCodexBinary(this.options.env);
    this.stdoutDecoder = new StringDecoder("utf8");
    this.stdoutBuffer = "";
    this.stderrTail = "";

    const proc = spawn(codexBin, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child = proc;

    proc.stdin.on("error", () => {});

    const flushLines = (chunkText: string): void => {
      this.stdoutBuffer += chunkText;
      let idx = this.stdoutBuffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.stdoutBuffer.slice(0, idx).replace(/\r$/, "");
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        if (line.trim().length > 0) {
          handlers.onLine(line);
        }
        idx = this.stdoutBuffer.indexOf("\n");
      }
    };

    proc.stdout.on("data", (chunk: Buffer | string) => {
      if (this.child !== proc) return;
      const decoded = typeof chunk === "string" ? chunk : this.stdoutDecoder.write(chunk);
      flushLines(decoded);
    });

    proc.stderr.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS);
    });

    let exitHandled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null, err?: Error): void => {
      if (exitHandled || this.child !== proc) return;
      exitHandled = true;
      const tail = this.stdoutDecoder.end();
      if (tail) flushLines(tail);
      const leftover = this.stdoutBuffer.trim();
      this.stdoutBuffer = "";
      if (leftover.length > 0) handlers.onLine(leftover);
      this.child = null;
      handlers.onClose(code, signal, err);
    };

    proc.once("error", (err) => finish(null, null, err));
    proc.once("exit", (code, signal) => finish(code, signal));
  }

  public send(payload: unknown): void {
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null || this.child.stdin.destroyed) {
      throw new SwarmError("APP_SERVER_RPC_ERROR", "codex app-server stdio transport is closed.", {
        stderr: this.stderrTail
      });
    }
    this.child.stdin.write(JSON.stringify(payload) + "\n", "utf8");
  }

  public async close(): Promise<void> {
    const proc = this.child;
    this.child = null;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;

    const waitForExit = (timeoutMs: number): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolve(true);
          return;
        }
        const onExit = (): void => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          proc.removeListener("exit", onExit);
          proc.removeListener("close", onExit);
          resolve(false);
        }, timeoutMs);
        timer.unref?.();
        proc.once("exit", onExit);
        proc.once("close", onExit);
      });

    try { proc.stdin.end(); } catch {}
    const graceful = await waitForExit(300);
    if (!graceful && proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill(); } catch {}
      await waitForExit(1_000);
    }
  }
}

export class WebSocketTransport implements TransportAdapter {
  private ws: WebSocket | null = null;
  private open = false;

  public constructor(private readonly url: string) {}

  public isOpen(): boolean {
    return this.open && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public getStderrTail(): string {
    return "";
  }

  public async start(handlers: TransportHandlers): Promise<void> {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      const onOpen = (): void => {
        ws.removeEventListener("error", onErr);
        this.open = true;
        resolve();
      };
      const onErr = (): void => {
        ws.removeEventListener("open", onOpen);
        reject(new SwarmError("APP_SERVER_RPC_ERROR", `Failed to connect to codex app-server at ${this.url}`));
      };
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onErr, { once: true });
    });

    ws.addEventListener("message", (ev) => {
      if (this.ws !== ws) return;
      const text = String(ev.data ?? "");
      for (const raw of text.split(/\r?\n/)) {
        if (raw.trim().length > 0) handlers.onLine(raw);
      }
    });

    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.open = false;
      this.ws = null;
      handlers.onClose(null, null);
    });
  }

  public send(payload: unknown): void {
    if (!this.isOpen() || !this.ws) {
      throw new SwarmError("APP_SERVER_RPC_ERROR", `codex app-server WebSocket (${this.url}) is closed.`);
    }
    this.ws.send(JSON.stringify(payload));
  }

  public async close(): Promise<void> {
    const ws = this.ws;
    this.open = false;
    this.ws = null;
    if (!ws) return;
    try { ws.close(); } catch {}
  }
}
