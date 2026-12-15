import {
  COMPACTION_WARN_THRESHOLD,
  COORDINATOR_INSTANCE_ID,
  MAIN_CHANNEL_NAME,
  MONITOR_MAX_STRIKES,
  MONITOR_QUIET_THRESHOLD_MS,
  MONITOR_REPEAT_COOLDOWN_MS,
  MONITOR_SCAN_INTERVAL_MS
} from "../shared/constants.js";
import type {
  BoardMessageRecord,
  IDeterministicMonitor,
  ISwarmOrchestrator,
  MemberRecord,
  MonitorAlertKind,
  SwarmRecord
} from "../shared/contracts.js";
import type { SwarmStore } from "../store/swarm-store.js";
import type { LifecycleManager } from "./lifecycle-manager.js";

const COORDINATOR_THINKING_MS = 150_000;
const DEFAULT_MONITOR_QUIET_THRESHOLD_MS = 90_000;
const CYCLE_WAIT_KINDS = new Set(["question", "blocker", "review"]);
const BROADCAST_INFO_KINDS = new Set(["contract", "decision", "discovery"]);
const TERMINAL_REVIEW_PASS_RE =
  /\b(?:lgtm|approved|verified\s+pass(?:ing|ed)?|pass(?:ed)?\s+(?:review|verification|check)|no\s+(?:issues|defects|blockers|changes\s+requested))\b|复验通过|验收通过|审查通过|核验通过|无需修改/i;
const REVIEW_ACTION_REQUEST_RE =
  /\b(?:fix|please\s+(?:update|change|revise|address|check|confirm|fix)|p0|p1|blocker|failed|defect|regression|bug|changes?\s+requested|action\s+required)\b|请(?:修正|修改|修复|补|更新|更正|核查|核对|复验|拒绝|处理|确认|调整|改)|需修|缺陷|阻塞|缺口|漏洞/i;

function isTerminalReviewConfirmation(msg: BoardMessageRecord): boolean {
  if (msg.kind !== "review") return false;
  return TERMINAL_REVIEW_PASS_RE.test(msg.bodyText) && !REVIEW_ACTION_REQUEST_RE.test(msg.bodyText);
}

export interface DeterministicMonitorDeps {
  store: SwarmStore;
  orchestrator: ISwarmOrchestrator;
  getOwnedSwarmIds?: () => ReadonlySet<string>;
  scanIntervalMs?: number;
  quietThresholdMs?: number;
  repeatCooldownMs?: number;
  maxStrikes?: number;
}

export class DeterministicMonitor implements IDeterministicMonitor {
  private readonly store: SwarmStore;
  private readonly orchestrator: ISwarmOrchestrator;
  private readonly getOwnedSwarmIds?: () => ReadonlySet<string>;
  private readonly scanIntervalMs: number;
  private readonly quietThresholdMs: number;
  private readonly repeatCooldownMs: number;
  private readonly maxStrikes: number;
  private readonly coordinators = new Map<string, { waits: number; lastWokenAtMs: number }>();
  private timer: NodeJS.Timeout | null = null;
  private scanInProgress = false;

  public constructor(deps: DeterministicMonitorDeps) {
    this.store = deps.store;
    this.orchestrator = deps.orchestrator;
    this.getOwnedSwarmIds = deps.getOwnedSwarmIds;
    this.scanIntervalMs = deps.scanIntervalMs ?? MONITOR_SCAN_INTERVAL_MS;
    this.quietThresholdMs =
      deps.quietThresholdMs ?? Math.max(MONITOR_QUIET_THRESHOLD_MS, DEFAULT_MONITOR_QUIET_THRESHOLD_MS);
    this.repeatCooldownMs =
      deps.repeatCooldownMs ?? MONITOR_REPEAT_COOLDOWN_MS;
    this.maxStrikes = deps.maxStrikes ?? MONITOR_MAX_STRIKES;
  }

  public start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.runScanOnce().catch((error: unknown) => {
        console.error("[swarm] deterministic monitor scan failed", error);
      });
    }, this.scanIntervalMs);
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public setCoordinatorWaiting(swarmId: string, inWait: boolean): void {
    const state = this.coordinators.get(swarmId) ?? { waits: 0, lastWokenAtMs: 0 };
    state.waits = Math.max(0, state.waits + (inWait ? 1 : -1));
    if (!inWait) state.lastWokenAtMs = Date.now();
    this.coordinators.set(swarmId, state);
  }

  public recordCoordinatorActivity(swarmId: string, nowMs = Date.now()): void {
    const state = this.coordinators.get(swarmId) ?? { waits: 0, lastWokenAtMs: 0 };
    state.lastWokenAtMs = nowMs;
    this.coordinators.set(swarmId, state);
  }

  public async onThreadCompacted(threadId: string): Promise<void> {
    const member = this.store.findMemberByThreadId(threadId);
    if (!member || member.phase !== "RUNNING") {
      return;
    }
    const count = this.store.incrementMemberCompaction(
      member.swarmId,
      member.instanceId
    );
    if (count <= COMPACTION_WARN_THRESHOLD) {
      return;
    }

    const swarm = this.store.getSwarm(member.swarmId);
    if (!swarm || swarm.status !== "ACTIVE") {
      return;
    }

    const fingerprint = `compaction:${member.instanceId}:${count}`;
    if (!this.canEmitAlert(swarm, fingerprint, Date.now())) {
      return;
    }
    this.store.upsertMonitorAlert({
      swarmId: swarm.swarmId,
      fingerprint,
      alertKind: "compaction",
      headSeq: swarm.headSeq
    });

    await this.emitSystemPost(
      swarm.swarmId,
      `@coordinator [compaction] ${member.logicalName} (${member.instanceId}) has compacted ${count} times; consider spawning a fresh replacement or checkpointing its state.`
    );
  }

  public async onTurnFailedQuota(
    member: MemberRecord,
    errorCode: string,
    _errorMessage: string
  ): Promise<void> {
    const swarm = this.store.getSwarm(member.swarmId);
    if (!swarm || swarm.status !== "ACTIVE") {
      return;
    }
    const fingerprint = `quota:${member.instanceId}:${errorCode}`;
    const now = Date.now();
    if (!this.canEmitAlert(swarm, fingerprint, now)) {
      return;
    }
    this.store.upsertMonitorAlert({
      swarmId: swarm.swarmId,
      fingerprint,
      alertKind: "quota_failed",
      headSeq: swarm.headSeq,
      nowMs: now
    });

    await this.emitSystemPost(
      swarm.swarmId,
      `@coordinator [quota] ${member.logicalName} (${member.instanceId}) failed on model ${member.model} (${errorCode}). Switch its model via swarm{action:"model", name:"${member.logicalName}", model:"<fallback>"} to resume with full context.`
    );
  }

  public async runScanOnce(nowMs: number = Date.now()): Promise<void> {
    if (this.scanInProgress) return;
    this.scanInProgress = true;
    try {
      await this.runScan(nowMs);
    } finally {
      this.scanInProgress = false;
    }
  }

  private async runScan(nowMs: number): Promise<void> {
    const owned = this.getOwnedSwarmIds?.();
    const activeSwarms = this.store
      .listSwarms(false)
      .filter((s) => s.status === "ACTIVE" && (!owned || owned.has(s.swarmId)));

    const activeIds = new Set(activeSwarms.map((swarm) => swarm.swarmId));
    for (const id of this.coordinators.keys()) {
      if (!activeIds.has(id)) this.coordinators.delete(id);
    }
    for (const swarm of activeSwarms) {
      await this.scanSwarm(swarm, nowMs);
    }
  }

  private async scanSwarm(swarm: SwarmRecord, nowMs: number): Promise<void> {
    const aliveMembers = this.store.listMembers(swarm.swarmId, {
      includeKilled: false
    });
    const aliveWorkers = aliveMembers.filter((m) => m.role === "worker");
    if (aliveWorkers.length === 0) {
      return;
    }

    // Zero tokens / zero alerts while any worker is actively running
    if (aliveWorkers.some((w) => w.runState === "working" || w.activeTurnId !== null)) {
      return;
    }

    // Monitor decisions depend on unresolved messages, which may be older than any
    // fixed recent-history window. listBoardMessages preserves ascending seq order.
    const recentMessages = this.store.listBoardMessages(swarm.swarmId);
    const nonSystemMessages = recentMessages.filter(
      (m) => m.senderInstanceId !== "system" && m.kind !== "control"
    );
    const lastNonSystemMsgAt =
      nonSystemMessages.length > 0
        ? nonSystemMessages[nonSystemMessages.length - 1].createdAtMs
        : swarm.createdAtMs;

    if (nowMs - lastNonSystemMsgAt < this.quietThresholdMs) {
      return;
    }

    const coordinator = aliveMembers.find(
      (m) => m.instanceId === COORDINATOR_INSTANCE_ID
    );
    const coordLastRead = coordinator?.lastReadSeq ?? 0;

    // Priority 1: Unaddressed result post — inspect only each alive worker's LATEST non-system, non-brief post
    const latestWorkerPost = new Map<string, BoardMessageRecord>();
    for (const m of nonSystemMessages) {
      if (m.senderInstanceId !== COORDINATOR_INSTANCE_ID && m.kind !== "brief") {
        latestWorkerPost.set(m.senderInstanceId, m);
      }
    }
    const aliveWorkerIds = new Set(aliveWorkers.map((w) => w.instanceId));
    const unaddressed = Array.from(latestWorkerPost.values())
      .filter(
        (m) =>
          aliveWorkerIds.has(m.senderInstanceId) &&
          m.seq > coordLastRead &&
          m.mentions.length === 0
      )
      .sort((a, b) => a.seq - b.seq);
    if (unaddressed.length > 0) {
      const first = unaddressed[0];
      const seqList = unaddressed.map((m) => `#${m.seq}`).join(", ");
      const fingerprint = `unaddressed:${first.seq}`;
      if (this.recordAlertIfAllowed(swarm, fingerprint, "unaddressed_post", nowMs)) {
        await this.emitSystemPost(
          swarm.swarmId,
          `@coordinator [stall] ${seqList} (${first.senderName}'s post) had no @mention; all workers are idle.`
        );
      }
      // Do not fall through and dual-fire idle_unfinished while unaddressed condition is active
      return;
    }

    // Check mutual dependency cycle among open question/blocker/review last posts
    const cycle = this.detectWaitCycle(aliveWorkers, nonSystemMessages);
    if (cycle) {
      const sortedKey = [...cycle.memberIds].sort().join(",");
      const fingerprint = `cycle:${sortedKey}:${cycle.maxSeq}`;
      if (this.recordAlertIfAllowed(swarm, fingerprint, "dependency_cycle", nowMs)) {
        await this.emitSystemPost(
          swarm.swarmId,
          `@coordinator [stall] Dependency cycle detected (${cycle.chainDisplay} across ${cycle.seqsDisplay}); members are waiting on each other.`
        );
      }
      return;
    }

    // Priority 2: Unanswered @mention on a waiting/stopped worker
    let suppressedActiveUnanswered = false;
    for (const worker of aliveWorkers) {
      const lastWorkerPostSeq = worker.lastPostSeq ?? 0;
      const seenSeq = Math.max(worker.lastReadSeq, worker.lastDeliveredSeq);
      const answeredThroughSeq = Math.min(lastWorkerPostSeq, seenSeq);
      const mentioningPosts = nonSystemMessages.filter(
        (m) =>
          m.seq > answeredThroughSeq &&
          m.senderInstanceId !== worker.instanceId &&
          m.mentions.some((mt) => mt.targetInstanceId === worker.instanceId)
      );
      if (mentioningPosts.length === 0) {
        continue;
      }
      const latestMention = mentioningPosts[mentioningPosts.length - 1];
      const wasDelivered = seenSeq >= latestMention.seq;
      // Allow workers to park silently when woken purely by an informational [done] confirmation,
      // an @all informational broadcast (contract/decision/discovery), or a terminal PASS/ACK review
      // confirmation that has already been delivered to them.
      if (wasDelivered && latestMention.kind === "done") {
        continue;
      }
      if (
        wasDelivered &&
        BROADCAST_INFO_KINDS.has(latestMention.kind) &&
        latestMention.mentions.some(
          (mt) => mt.targetInstanceId === worker.instanceId && mt.mentionToken === "@all"
        )
      ) {
        continue;
      }
      if (wasDelivered && isTerminalReviewConfirmation(latestMention)) {
        continue;
      }
      // Skip passive "please wait / hold" mentions piggybacked on a multi-recipient dispatch (WaveGrid #31 edge case)
      if (latestMention.mentions.length > 1) {
        const escaped = worker.logicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const passiveWaitClause = new RegExp(
          `@${escaped}\\b[^@]*\\b(?:please\\s+)?(?:wait|hold|stand\\s*by|pause)\\b`,
          "i"
        );
        if (passiveWaitClause.test(latestMention.bodyText)) {
          continue;
        }
      }
      const fingerprint = `unanswered:${worker.instanceId}:${latestMention.seq}`;
      const prevAlert = this.store.getMonitorAlert(swarm.swarmId, fingerprint);

      if (!this.canEmitAlert(swarm, fingerprint, nowMs)) {
        // Still within repeat cooldown for this unanswered mention -> avoid dual-firing idle_unfinished
        if (prevAlert && nowMs - prevAlert.lastAlertedMs < this.repeatCooldownMs) {
          suppressedActiveUnanswered = true;
        }
        continue;
      }

      const updatedAlert = this.store.upsertMonitorAlert({
        swarmId: swarm.swarmId,
        fingerprint,
        alertKind: "unanswered_mention",
        headSeq: swarm.headSeq,
        nowMs
      });

      if (!prevAlert || updatedAlert.strikeCount === 1) {
        // Strike 1: re-ping the worker directly; if #seq was already delivered (<= sinceCursor),
        // remind it to call read_board{seqs:[N]} since wakeup won't re-inline it.
        const readHint = wasDelivered
          ? ` Call read_board{seqs:[${latestMention.seq}]} to re-read it.`
          : "";
        await this.emitSystemPost(
          swarm.swarmId,
          `@${worker.logicalName} [stall] #${latestMention.seq} is waiting on your response.${readHint}`
        );
      } else {
        // Strike 2+: escalate to coordinator (may need model switch or intervention)
        await this.emitSystemPost(
          swarm.swarmId,
          `@coordinator [stall] ${worker.logicalName} finished its turn without answering #${latestMention.seq} (last_error: ${worker.lastErrorCode ?? "none"}).`
        );
      }
      return;
    }

    if (suppressedActiveUnanswered) {
      return;
    }

    const activity = this.coordinators.get(swarm.swarmId);
    const lastCoordActivityMs = Math.max(
      activity?.lastWokenAtMs ?? swarm.createdAtMs,
      coordinator?.lastPostAtMs ?? 0
    );
    if (!activity?.waits && nowMs - lastCoordActivityMs < COORDINATOR_THINKING_MS) {
      return;
    }

    // All workers idle and awaiting next assignment
    const lastNonSystemSeq =
      nonSystemMessages.length > 0
        ? nonSystemMessages[nonSystemMessages.length - 1].seq
        : 0;
    const idleFingerprint = `idle:${lastNonSystemSeq}`;
    if (this.recordAlertIfAllowed(swarm, idleFingerprint, "idle_unfinished", nowMs)) {
      await this.emitSystemPost(
        swarm.swarmId,
        `@coordinator [stall] All workers are idle at #${lastNonSystemSeq} and awaiting next assignment.`
      );
    }
  }

  private detectWaitCycle(
    aliveWorkers: readonly MemberRecord[],
    nonSystemMessages: readonly BoardMessageRecord[]
  ): {
    memberIds: string[];
    chainDisplay: string;
    seqsDisplay: string;
    maxSeq: number;
  } | null {
    const workerById = new Map<string, MemberRecord>(
      aliveWorkers.map((w) => [w.instanceId, w])
    );

    // For each worker, inspect its latest non-brief post; if it is an unresolved question/blocker/review mentioning another worker, add wait edge u -> v
    const latestPostBySender = new Map<string, BoardMessageRecord>();
    for (const m of nonSystemMessages) {
      if (m.kind !== "brief" && workerById.has(m.senderInstanceId)) {
        latestPostBySender.set(m.senderInstanceId, m);
      }
    }

    const edges = new Map<
      string,
      Array<{ to: string; seq: number }>
    >();

    for (const [senderId, msg] of latestPostBySender.entries()) {
      const isWaitPost =
        CYCLE_WAIT_KINDS.has(msg.kind) ||
        /\?|\bwaiting on\b|\[blocker\]/i.test(msg.bodyText);
      if (!isWaitPost) {
        continue;
      }
      const out: Array<{ to: string; seq: number }> = [];
      for (const mt of msg.mentions) {
        if (!workerById.has(mt.targetInstanceId) || mt.targetInstanceId === senderId) {
          continue;
        }
        // Check if target already answered sender with a done/discovery/decision/contract post after msg.seq
        const resolved = nonSystemMessages.some(
          (later) =>
            later.seq > msg.seq &&
            later.senderInstanceId === mt.targetInstanceId &&
            (later.kind === "done" ||
              later.kind === "discovery" ||
              later.kind === "decision" ||
              later.kind === "contract") &&
            later.mentions.some((x) => x.targetInstanceId === senderId)
        );
        if (!resolved) {
          out.push({ to: mt.targetInstanceId, seq: msg.seq });
        }
      }
      if (out.length > 0) {
        edges.set(senderId, out);
      }
    }

    const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
    const stack: Array<{ node: string; edgeSeq: number }> = [];

    const dfs = (u: string): {
      memberIds: string[];
      chainDisplay: string;
      seqsDisplay: string;
      maxSeq: number;
    } | null => {
      state.set(u, 1);
      const adj = edges.get(u) ?? [];
      for (const edge of adj) {
        const vState = state.get(edge.to) ?? 0;
        if (vState === 1) {
          const cycleStartIdx = stack.findIndex((s) => s.node === edge.to);
          const slice = [
            ...stack.slice(cycleStartIdx >= 0 ? cycleStartIdx : 0),
            { node: u, edgeSeq: edge.seq }
          ];
          const memberIds = slice.map((s) => s.node);
          const names = [
            ...memberIds.map((id) => workerById.get(id)!.logicalName),
            workerById.get(edge.to)!.logicalName
          ];
          const seqs = slice.map((s) => s.edgeSeq);
          return {
            memberIds,
            chainDisplay: names.join(" -> "),
            seqsDisplay: seqs.map((n) => `#${n}`).join(", "),
            maxSeq: Math.max(...seqs)
          };
        }
        if (vState === 0) {
          stack.push({ node: u, edgeSeq: edge.seq });
          const found = dfs(edge.to);
          stack.pop();
          if (found) {
            return found;
          }
        }
      }
      state.set(u, 2);
      return null;
    };

    for (const worker of aliveWorkers) {
      if ((state.get(worker.instanceId) ?? 0) === 0) {
        const res = dfs(worker.instanceId);
        if (res) {
          return res;
        }
      }
    }
    return null;
  }

  private canEmitAlert(
    swarm: SwarmRecord,
    fingerprint: string,
    nowMs: number
  ): boolean {
    const existing = this.store.getMonitorAlert(swarm.swarmId, fingerprint);
    if (!existing) {
      return true;
    }
    if (existing.strikeCount >= this.maxStrikes) {
      return false;
    }
    if (nowMs - existing.lastAlertedMs < this.repeatCooldownMs) {
      return false;
    }
    return true;
  }

  private recordAlertIfAllowed(
    swarm: SwarmRecord,
    fingerprint: string,
    alertKind: MonitorAlertKind,
    nowMs: number
  ): boolean {
    if (!this.canEmitAlert(swarm, fingerprint, nowMs)) {
      return false;
    }
    this.store.upsertMonitorAlert({
      swarmId: swarm.swarmId,
      fingerprint,
      alertKind,
      headSeq: swarm.headSeq,
      nowMs
    });
    return true;
  }

  private async emitSystemPost(swarmId: string, text: string): Promise<void> {
    const maybeLifecycle = this.orchestrator as LifecycleManager;
    if (typeof maybeLifecycle.postSystemMessage === "function") {
      await maybeLifecycle.postSystemMessage(swarmId, text, MAIN_CHANNEL_NAME);
      return;
    }
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      return;
    }
    await this.orchestrator.handlePostMessage(
      {
        role: "user",
        swarmId,
        cwd: swarm.cwd
      },
      { text, channel: MAIN_CHANNEL_NAME }
    );
  }
}
