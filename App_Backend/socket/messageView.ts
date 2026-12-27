import mongoose from "mongoose";

/*
 * ============================================================
 * How a stored message looks to one particular viewer
 * ============================================================
 *
 * One place decides:
 *   - visibility: history-clear boundary ("Delete chat") and
 *     "Delete for me" are per user, applied in every query
 *   - "Delete for everyone": content + media are never sent again,
 *     only a placeholder
 *   - delivery status of the viewer's OWN messages, derived from
 *     server-recorded receipts (never from the client's claims)
 *   - receipt / deletion bookkeeping (who read, who deleted) is
 *     stripped from what clients receive
 * ============================================================
 */

export const DELETED_PLACEHOLDER = "This message was deleted.";

export type DeliveryStatus = "sent" | "delivered" | "read";

type Ref = unknown;
type Receipt = { user: Ref; at?: Date };

export interface StoredMessage {
  _id: Ref;
  conversationId: Ref;
  senderId: Ref;
  content?: string;
  attachment?: string | null;
  attachmentType?: string | null;
  voice?: { durationMs: number; waveform: number[]; mimeType: string; size: number } | null;
  forwarded?: boolean | null;
  listenedBy?: Receipt[];
  clientMessageId?: string | null;
  recipients?: Ref[] | null;
  deliveredTo?: Receipt[];
  readBy?: Receipt[];
  deletedFor?: Ref[];
  deletedForEveryone?: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt?: Date;
}

type ReadEntry = { user: Ref; lastReadAt: Date };
type ClearedEntry = { user: Ref; at: Date };

const idOf = (ref: Ref): string => {
  if (ref && typeof ref === "object" && "_id" in (ref as object)) {
    return String((ref as { _id: unknown })._id);
  }
  return String(ref);
};

/** The user's "Delete chat" boundary, or null. */
export const boundaryFor = (
  conversation: { clearedState?: ClearedEntry[] } | null | undefined,
  userId: string
): Date | null => {
  const entry = conversation?.clearedState?.find(
    (e) => String(e.user) === userId
  );
  return entry ? new Date(entry.at) : null;
};

/** Mongo filter: messages of a conversation this user may still see. */
export const visibleTo = (
  conversationId: string,
  userId: string,
  boundary: Date | null
): Record<string, unknown> => ({
  conversationId: new mongoose.Types.ObjectId(conversationId),
  deletedFor: { $ne: new mongoose.Types.ObjectId(userId) },
  ...(boundary ? { createdAt: { $gt: boundary } } : {}),
});

/**
 * Status of a message, for its sender.
 *
 * New messages carry `recipients` frozen at send time: delivered once
 * EVERY recipient's device acknowledged it, read once every recipient
 * opened it (a read also counts as delivered).
 *
 * Messages stored before receipts existed have no `recipients`; for
 * those the only real evidence is the conversation read cursor, so
 * they are "read" when every other participant's lastReadAt has passed
 * them, otherwise "sent".
 */
export const statusFor = (
  message: StoredMessage,
  readState?: ReadEntry[]
): DeliveryStatus => {
  const sender = idOf(message.senderId);

  if (!Array.isArray(message.recipients)) {
    const others = (readState ?? []).filter((e) => String(e.user) !== sender);
    const created = new Date(message.createdAt).getTime();
    if (
      others.length > 0 &&
      others.every((e) => new Date(e.lastReadAt).getTime() >= created)
    ) {
      return "read";
    }
    return "sent";
  }

  const recipients = message.recipients.map(idOf);
  if (recipients.length === 0) return "sent";

  const read = new Set((message.readBy ?? []).map((r) => idOf(r.user)));
  if (recipients.every((r) => read.has(r))) return "read";

  const delivered = new Set(
    (message.deliveredTo ?? []).map((r) => idOf(r.user))
  );
  if (recipients.every((r) => delivered.has(r) || read.has(r))) {
    return "delivered";
  }

  return "sent";
};

const STATUS_RANK: Record<DeliveryStatus, number> = {
  sent: 1,
  delivered: 2,
  read: 3,
};

export const statusRank = (s: DeliveryStatus): number => STATUS_RANK[s];

/** Voice: has the message been listened to, from this viewer's side. */
export const listenedFor = (
  message: StoredMessage,
  viewerId: string,
  own: boolean
): boolean => {
  const heard = new Set((message.listenedBy ?? []).map((r) => idOf(r.user)));
  if (!own) return heard.has(viewerId);
  const recipients = Array.isArray(message.recipients) ? message.recipients.map(idOf) : [];
  return recipients.length > 0 && recipients.every((r) => heard.has(r));
};

type Sender = { _id: Ref; name?: string; avatar?: string; defaultAvatarId?: string } | null;

/**
 * The client shape of a message for `viewerId`. `senderId` may be
 * populated ({ _id, name, avatar }) or a bare id.
 */
export const toClientMessage = (
  message: StoredMessage,
  viewerId: string,
  readState?: ReadEntry[]
) => {
  const populated =
    message.senderId && typeof message.senderId === "object" &&
    "name" in (message.senderId as object)
      ? (message.senderId as Sender)
      : null;
  const senderId = idOf(message.senderId);
  const own = senderId === viewerId;
  const deleted = message.deletedForEveryone === true;

  return {
    _id: message._id,
    id: message._id,
    conversationId: message.conversationId,
    senderId: populated ?? message.senderId,
    sender: {
      id: senderId,
      name: populated?.name ?? "",
      avatar: populated?.avatar ?? "",
      defaultAvatarId: populated?.defaultAvatarId ?? null,
    },
    content: deleted ? DELETED_PLACEHOLDER : message.content ?? "",
    attachment: deleted ? null : message.attachment ?? null,
    attachmentType: deleted ? null : message.attachmentType ?? null,
    voice:
      !deleted && message.attachmentType === "audio" && message.voice
        ? {
            durationMs: message.voice.durationMs,
            waveform: message.voice.waveform ?? [],
            mimeType: message.voice.mimeType,
            size: message.voice.size,
          }
        : null,
    forwarded: message.forwarded === true,
    // voice: for the sender, every recipient played it; for anyone
    // else, whether they themselves played it
    ...(message.attachmentType === "audio" && !deleted
      ? { listened: listenedFor(message, viewerId, own) }
      : {}),
    deleted,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
    // only the sender learns its own client id and delivery state
    ...(own
      ? {
          clientMessageId: message.clientMessageId ?? null,
          status: statusFor(message, readState),
        }
      : {}),
  };
};
