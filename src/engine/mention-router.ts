import {
  COORDINATOR_INSTANCE_ID,
  COORDINATOR_LOGICAL_NAME,
  MAIN_CHANNEL_NAME
} from "../shared/constants.js";
import type {
  BoardMessageRecord,
  CallerRole,
  IMentionRouter,
  MemberRecord
} from "../shared/contracts.js";
import { SwarmError } from "../shared/errors.js";
import type { SwarmStore } from "../store/swarm-store.js";

function isInvalidMentionPrecedingContext(text: string, atIndex: number): boolean {
  if (atIndex <= 0) {
    return false;
  }
  const prev = text[atIndex - 1];
  // Block email local-parts, URL paths, markdown/file paths, and identifier continuations
  if (/[A-Za-z0-9_./~%-]/.test(prev)) {
    return true;
  }
  // Block scheme/package prefixes such as npm:@openai/codex or mailto:@foo
  if (prev === ":" && atIndex >= 2 && /[A-Za-z0-9_-]/.test(text[atIndex - 2])) {
    return true;
  }
  return false;
}

function isInvalidMentionFollowingContext(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) {
    return false;
  }
  const next = text[endIndex];
  // Block scoped packages (@openai/codex) and identifier continuations
  if (/[A-Za-z0-9_/-]/.test(next)) {
    return true;
  }
  // Block domain-like @example.com while permitting sentence-ending "@verifier. Next"
  if (next === "." && endIndex + 1 < text.length && /[A-Za-z0-9]/.test(text[endIndex + 1])) {
    return true;
  }
  return false;
}

function maskCodeSpans(text: string): string {
  // Replace fenced code blocks (```...```) and inline code spans (`...`) with spaces
  // so code examples, decorators, or quoted handles do not trigger unintended wakeups.
  return text
    .replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length));
}

export class MentionRouter implements IMentionRouter {
  private readonly store: SwarmStore;

  public constructor(store: SwarmStore) {
    this.store = store;
  }

  public extractMentionTokens(text: string): {
    names: string[];
    channels: string[];
    all: boolean;
  } {
    const namesSet = new Set<string>();
    const channelsSet = new Set<string>();
    let all = false;
    const scannable = maskCodeSpans(text);

    const tokenRegex = /@(#?)([A-Za-z0-9][A-Za-z0-9_-]{0,23})/g;
    let match: RegExpExecArray | null;
    while ((match = tokenRegex.exec(scannable)) !== null) {
      const atIdx = match.index;
      const endIdx = atIdx + match[0].length;
      if (isInvalidMentionPrecedingContext(scannable, atIdx)) {
        continue;
      }
      if (isInvalidMentionFollowingContext(scannable, endIdx)) {
        continue;
      }
      const isChannel = match[1] === "#";
      const normalized = match[2].toLowerCase();
      if (isChannel) {
        channelsSet.add(normalized);
      } else if (normalized === "all") {
        all = true;
      } else if (normalized !== "here") {
        namesSet.add(normalized);
      }
    }

    return {
      names: Array.from(namesSet),
      channels: Array.from(channelsSet),
      all
    };
  }

  public resolveRecipients(params: {
    swarmId: string;
    senderInstanceId: string;
    channel: string;
    text: string;
  }): Array<{ member: MemberRecord; mentionToken: string }> {
    const extracted = this.extractMentionTokens(params.text);
    if (extracted.channels.includes(MAIN_CHANNEL_NAME)) {
      throw new SwarmError(
        "INVALID_CHANNEL_MENTION",
        `Addressing "@#${MAIN_CHANNEL_NAME}" is not allowed; use "@all" to reach the whole swarm.`,
        { channel: MAIN_CHANNEL_NAME }
      );
    }

    const recipients = new Map<string, { member: MemberRecord; mentionToken: string }>();
    const addRecipient = (member: MemberRecord, mentionToken: string): void => {
      if (member.phase !== "RUNNING" || member.instanceId === params.senderInstanceId) {
        return;
      }
      recipients.set(member.instanceId, { member, mentionToken });
    };

    if (extracted.all) {
      const aliveMembers = this.store.listMembers(params.swarmId, {
        includeKilled: false
      });
      for (const m of aliveMembers) {
        addRecipient(m, "@all");
      }
    }

    for (const chName of extracted.channels) {
      const ch = this.store.getChannel(params.swarmId, chName);
      if (!ch || ch.archived) {
        continue;
      }
      const coord = this.store.getMemberByInstanceId(
        params.swarmId,
        COORDINATOR_INSTANCE_ID
      );
      if (coord) {
        addRecipient(coord, `@#${chName}`);
      }
      const subscribers = this.store.getSubscribedMembersForChannel(
        params.swarmId,
        chName
      );
      for (const sub of subscribers) {
        addRecipient(sub, `@#${chName}`);
      }
    }

    for (const name of extracted.names) {
      if (name === COORDINATOR_LOGICAL_NAME) {
        const coord = this.store.getMemberByInstanceId(
          params.swarmId,
          COORDINATOR_INSTANCE_ID
        );
        if (coord) {
          addRecipient(coord, "@coordinator");
        }
        continue;
      }
      const exact = this.store.getActiveMemberByName(params.swarmId, name);
      if (exact) {
        addRecipient(exact, `@${name}`);
        continue;
      }
      const groupMembers = this.store.getActiveMembersByGroupPrefix(
        params.swarmId,
        name
      );
      for (const gm of groupMembers) {
        addRecipient(gm, `@${name}`);
      }
    }

    return Array.from(recipients.values());
  }

  public canMemberSeeMessage(params: {
    swarmId: string;
    instanceId: string;
    role: CallerRole;
    message: BoardMessageRecord;
  }): boolean {
    if (params.role === "coordinator" || params.role === "user") {
      return true;
    }
    if (params.message.channel === MAIN_CHANNEL_NAME) {
      return true;
    }
    if (params.message.senderInstanceId === params.instanceId) {
      return true;
    }
    if (
      params.message.mentions.some((m) => m.targetInstanceId === params.instanceId)
    ) {
      return true;
    }
    return this.wasMemberSubscribedAtSeq(
      params.swarmId,
      params.instanceId,
      params.message.channel,
      params.message.seq
    );
  }

  private wasMemberSubscribedAtSeq(
    swarmId: string,
    instanceId: string,
    channelName: string,
    seq: number
  ): boolean {
    const member = this.store.getMemberByInstanceId(swarmId, instanceId);
    if (!member) {
      return false;
    }
    const events = this.store
      .listChannelEvents(swarmId)
      .filter(
        (ev) =>
          ev.channelName === channelName &&
          (ev.op === "subscribe" || ev.op === "unsubscribe") &&
          ev.targetInstanceId === instanceId
      );

    const initialVisibleSeq = member.joinedAfterSeq ?? member.waitSince;
    if (events.length === 0) {
      // Subscribed at addMember time without subsequent channel_events
      return member.channels.includes(channelName) && initialVisibleSeq <= seq;
    }

    // Determine initial subscription state before the earliest subscribe/unsubscribe event
    let subscribed = events[0].op === "unsubscribe";
    if (subscribed && seq < initialVisibleSeq) {
      return false;
    }
    for (const ev of events) {
      if (ev.atSeq > seq) {
        break;
      }
      subscribed = ev.op === "subscribe";
    }
    return subscribed;
  }
}
