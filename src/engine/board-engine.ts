import { MAIN_CHANNEL_NAME } from "../shared/constants.js";
import type { BoardMessageRecord, BoardMessageView, CallerContext, IMentionRouter, MemberRecord, PinnedBoardMessage, ReadBoardInput, ReadBoardOutput, SwarmRecord, SwarmStatusOutput } from "../shared/contracts.js";
import { type SwarmStore, toBoardMessageView } from "../store/swarm-store.js";

export const READ_BOARD_MAX_BYTES = 16 * 1024;

export function readBoard(store: SwarmStore, router: IMentionRouter, caller: CallerContext, input: ReadBoardInput, resolved: { swarm: SwarmRecord | null; actorMember: MemberRecord | null; actorInstanceId: string }, status: (swarm: SwarmRecord) => SwarmStatusOutput): ReadBoardOutput {
  if (!resolved.swarm) {
    if (input.status) {
      return {
        swarm_id: "",
        title: "No active swarm",
        board_url: "",
        head_seq: 0,
        channels: [],
        members: []
      };
    }
    return { swarm_id: "", head_seq: 0, messages: [], pinned: [] };
  }

  const swarm = resolved.swarm;
  if (input.status) {
    return status(swarm);
  }

  const pinned = pinnedMessages(store.listPinEvents(swarm.swarmId).filter((message) =>
    router.canMemberSeeMessage({ swarmId: swarm.swarmId, instanceId: resolved.actorInstanceId, role: caller.role, message })
  ));

  if (input.seqs && input.seqs.length > 0) {
    const exactRecords = store
      .getMessagesBySeqs(swarm.swarmId, input.seqs)
      .filter((msg) =>
        router.canMemberSeeMessage({
          swarmId: swarm.swarmId,
          instanceId: resolved.actorInstanceId,
          role: caller.role,
          message: msg
        })
      );
    return {
      swarm_id: swarm.swarmId,
      head_seq: swarm.headSeq,
      pinned,
      messages: exactRecords.map((r) => toBoardMessageView(r, true))
    };
  }

  const expandBriefs = input.include_brief_bodies ?? false;
  const effectiveLimit = Math.min(Math.max(input.limit ?? 20, 1), 200);
  const viewer = { instanceId: resolved.actorInstanceId, role: caller.role };
  const rawRecords = store.queryMessages({
    swarmId: swarm.swarmId,
    since: input.since,
    limit: effectiveLimit,
    channel: input.channel,
    kind: input.kind,
    includeBriefBodies: expandBriefs,
    viewer
  });

  const visibleRecords =
    input.channel === "*" && caller.role !== "worker"
      ? rawRecords
      : rawRecords.filter((msg) =>
          router.canMemberSeeMessage({
            swarmId: swarm.swarmId,
            instanceId: resolved.actorInstanceId,
            role: caller.role,
            message: msg
          })
        );

  const allViews = visibleRecords.map((r) => toBoardMessageView(r, expandBriefs));
  const headSeq = store.getSwarm(swarm.swarmId)!.headSeq;
  const includedPinned: PinnedBoardMessage[] = [];
  let omittedPinnedCount = 0;
  let oversizedFirstMessageSeq: number | null = null;
  const messages: BoardMessageView[] = [];

  const makeNote = (messageCount: number): string | undefined => {
    const parts: string[] = [];
    if (messageCount < allViews.length && messageCount > 0) {
      parts.push(`Only the oldest ${messageCount} of ${allViews.length} messages fit in the output; read on with since=${messages[messageCount - 1]!.seq}.`);
    }
    if (messageCount === 0 && oversizedFirstMessageSeq !== null) {
      parts.push(`Message ${oversizedFirstMessageSeq} exceeds the range output byte limit; request seqs=[${oversizedFirstMessageSeq}] to retrieve it in full.`);
    }
    if (omittedPinnedCount > 0) {
      parts.push(`${omittedPinnedCount} pinned entr${omittedPinnedCount === 1 ? "y was" : "ies were"} omitted due to the output byte limit.`);
    }
    return parts.length > 0 ? parts.join(" ") : undefined;
  };
  const makeOutput = (note?: string): ReadBoardOutput => ({
    swarm_id: swarm.swarmId,
    head_seq: headSeq,
    pinned: includedPinned,
    messages,
    ...(note ? { note } : {})
  });
  const fits = (candidate: ReadBoardOutput): boolean =>
    Buffer.byteLength(JSON.stringify(candidate), "utf8") <= READ_BOARD_MAX_BYTES;

  // Pinned rows are useful context, but they share the same wire budget as messages.
  // Keep earlier pins first and report how many tail entries were omitted.
  for (let i = 0; i < pinned.length; i++) {
    includedPinned.push(pinned[i]!);
    if (!fits(makeOutput())) {
      includedPinned.pop();
      omittedPinnedCount = pinned.length - i;
      break;
    }
  }

  // Keep the first message pageable when it fits by itself. Large pin sets must
  // not consume the entire response before a caller can make message progress.
  if (allViews.length > 0) {
    while (includedPinned.length > 0) {
      messages.push(allViews[0]!);
      if (fits(makeOutput(makeNote(1)))) {
        messages.pop();
        break;
      }
      messages.pop();
      includedPinned.pop();
      omittedPinnedCount += 1;
    }
  }

  for (const view of allViews) {
    messages.push(view);
    const note = makeNote(messages.length);
    if (!fits(makeOutput(note)) && messages.length > 1) {
      messages.pop();
      break;
    }
    if (!fits(makeOutput(note))) {
      messages.pop();
      if (messages.length === 0) oversizedFirstMessageSeq = view.seq;
      break;
    }
  }

  const note = makeNote(messages.length);

  const actor = resolved.actorMember;
  if (actor && !input.kind) {
    const hasChannelFilter = Boolean(input.channel && input.channel !== "*");
    const noCrossChannelOmission =
      !hasChannelFilter ||
      (input.channel === MAIN_CHANNEL_NAME &&
        (caller.role === "worker"
          ? actor.channels.every((c) => c === MAIN_CHANNEL_NAME) &&
            !store
              .getPendingWakeMessages({
                swarmId: swarm.swarmId,
                instanceId: resolved.actorInstanceId,
                role: "worker",
                since: actor.lastReadSeq,
                mentionsOnly: true
              })
              .some((m) => m.channel !== MAIN_CHANNEL_NAME)
          : store.listChannels(swarm.swarmId).every((c) => c.channelName === MAIN_CHANNEL_NAME)));

    if (noCrossChannelOmission) {
      const hitLimit = rawRecords.length >= effectiveLimit;
      const isContiguous =
        input.since !== undefined
          ? input.since <= actor.lastReadSeq
          : messages.length === 0
            ? !hitLimit
            : messages[0]!.seq <= actor.lastReadSeq + 1 || !hitLimit;

      if (isContiguous) {
        let candidateSeq: number | null = null;
        if (messages.length > 0) {
          candidateSeq = Math.min(messages[messages.length - 1]!.seq, headSeq);
        } else if (
          !hitLimit &&
          (!hasChannelFilter ||
            store.queryMessages({
              swarmId: swarm.swarmId,
              since: actor.lastReadSeq,
              limit: 1,
              viewer
            }).length === 0)
        ) {
          candidateSeq = headSeq;
        }
        if (
          candidateSeq !== null &&
          (candidateSeq > actor.lastReadSeq || candidateSeq > actor.lastDeliveredSeq)
        ) {
          store.updateMemberRuntime(swarm.swarmId, resolved.actorInstanceId, {
            lastReadSeq: Math.max(actor.lastReadSeq, candidateSeq),
            lastDeliveredSeq: Math.max(actor.lastDeliveredSeq, candidateSeq)
          });
        }
      }
    }
  }

  return makeOutput(note);
}

function pinnedMessages(messages: readonly BoardMessageRecord[]): PinnedBoardMessage[] {
  const open = new Map<number, PinnedBoardMessage>();
  for (const message of messages) {
    if (message.kind === "done") {
      for (const reference of message.bodyText.matchAll(/(?<![\w#])#([1-9]\d*)\b/g)) {
        const seq = Number(reference[1]);
        if (open.get(seq)?.kind === "blocker") open.delete(seq);
      }
    } else if (message.kind === "contract" || message.kind === "blocker") {
      open.set(message.seq, {
        seq: message.seq,
        agent: message.senderName,
        channel: message.channel,
        kind: message.kind,
        summary: message.bodyText.replace(/\s+/g, " ").slice(0, 160)
      });
    }
  }
  return [...open.values()];
}
