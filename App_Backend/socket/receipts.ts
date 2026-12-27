import type { Server as SocketIOServer, Socket } from "socket.io";
import mongoose from "mongoose";

import Conversation from "../utils/models/coversationSchema.js";
import Message from "../utils/models/Message.js";
import { logger } from "../utils/logger.js";
import { userRoom } from "./io.js";
import {
  boundaryFor,
  statusFor,
  listenedFor,
  toClientMessage,
  type StoredMessage,
} from "./messageView.js";

/*
 * ============================================================
 * Delivery + read receipts
 * ============================================================
 *
 *   pending   client-only, until the server acks the send
 *   sent      persisted; the "newMessage" ack returned
 *   delivered every recipient DEVICE acknowledged receipt
 *   read      every recipient opened the conversation
 *
 * Only the recipients frozen on the message (at send time) can move
 * it, only forward ("deliveredTo"/"readBy" entries are added once,
 * guarded by `user not present`), and timestamps are the server's.
 *
 * Events:
 *   client -> "message:delivered" { ids: string[] }  (ack: { success, count })
 *   client -> "message:sync" {}  (ack: { success, data: messages })
 *       messages addressed to me that none of my devices acknowledged —
 *       the reconnect / app-start catch-up
 *   server -> "message:status" { updates: [{ messageId, conversationId,
 *       clientMessageId, status }] }    (to the sender's devices)
 *
 * Voice messages also have a "listened" receipt, separate from read:
 *   client -> "message:listened" { messageId }  (ack: { success })
 *       sent by a recipient's player once real playback passed the
 *       listened threshold (see the client's voice player)
 *   server -> "message:listened" { messageId, conversationId, listened }
 *       to the listener's other devices, and to the sender's devices
 *       once EVERY recipient has listened
 * ============================================================
 */

const MAX_IDS = 500;

const isValidObjectId = (id: unknown): id is string =>
  typeof id === "string" && mongoose.Types.ObjectId.isValid(id);

const oid = (id: string) => new mongoose.Types.ObjectId(id);

/**
 * Re-reads `ids` and tells each sender the current status of theirs.
 * Status only ever moves forward, so repeating this is harmless.
 */
export const emitStatuses = async (
  io: SocketIOServer,
  ids: unknown[]
): Promise<void> => {
  if (ids.length === 0) return;

  const messages = await Message.find({ _id: { $in: ids } })
    .select(
      "conversationId senderId clientMessageId recipients deliveredTo readBy createdAt"
    )
    .lean<StoredMessage[]>();

  // legacy messages need the conversation read cursor
  const legacyConvIds = [
    ...new Set(
      messages
        .filter((m) => !Array.isArray(m.recipients))
        .map((m) => String(m.conversationId))
    ),
  ];
  const readStates = new Map<string, { user: unknown; lastReadAt: Date }[]>();
  if (legacyConvIds.length > 0) {
    const convs = await Conversation.find({ _id: { $in: legacyConvIds } })
      .select("readState")
      .lean();
    for (const c of convs) {
      readStates.set(String(c._id), (c as any).readState ?? []);
    }
  }

  const bySender = new Map<string, object[]>();
  for (const m of messages) {
    const sender = String(m.senderId);
    const list = bySender.get(sender) ?? [];
    list.push({
      messageId: String(m._id),
      conversationId: String(m.conversationId),
      clientMessageId: m.clientMessageId ?? null,
      status: statusFor(m, readStates.get(String(m.conversationId))),
    });
    bySender.set(sender, list);
  }

  for (const [sender, updates] of bySender) {
    io.to(userRoom(sender)).emit("message:status", { updates });
  }
};

/**
 * Records that `userId` read everything currently in the conversation
 * (called from "markRead"). A read implies delivery, so both receipts
 * are written. Returns the ids that changed.
 */
export const applyRead = async (
  io: SocketIOServer,
  conversationId: string,
  userId: string
): Promise<void> => {
  const me = oid(userId);
  const now = new Date();
  const base = {
    conversationId: oid(conversationId),
    recipients: me,
    createdAt: { $lte: now },
  };

  const changed = await Message.find({ ...base, "readBy.user": { $ne: me } })
    .select("_id")
    .limit(5_000)
    .lean();
  if (changed.length === 0) return;
  const ids = changed.map((m) => m._id);

  await Message.updateMany(
    { _id: { $in: ids }, "deliveredTo.user": { $ne: me } },
    { $push: { deliveredTo: { user: me, at: now } } }
  );
  await Message.updateMany(
    { _id: { $in: ids }, "readBy.user": { $ne: me } },
    { $push: { readBy: { user: me, at: now } } }
  );

  await emitStatuses(io, ids);
};

/**
 * Records device delivery for `ids` on behalf of `userId`. Ignores ids
 * the user is not a recipient of, ids in conversations they have left,
 * and ids already acknowledged. Returns how many were newly recorded.
 */
export const applyDelivered = async (
  io: SocketIOServer,
  userId: string,
  rawIds: unknown
): Promise<number> => {
  if (!Array.isArray(rawIds)) return 0;
  const ids = [...new Set(rawIds.slice(0, MAX_IDS).filter(isValidObjectId))];
  if (ids.length === 0) return 0;

  const me = oid(userId);

  const candidates = await Message.find({
    _id: { $in: ids.map(oid) },
    recipients: me,
    "deliveredTo.user": { $ne: me },
  })
    .select("_id conversationId")
    .lean();
  if (candidates.length === 0) return 0;

  // still a member of those conversations?
  const convIds = [...new Set(candidates.map((c) => String(c.conversationId)))];
  const memberOf = new Set(
    (
      await Conversation.find({ _id: { $in: convIds }, participants: me })
        .select("_id")
        .lean()
    ).map((c) => String(c._id))
  );
  const allowed = candidates
    .filter((c) => memberOf.has(String(c.conversationId)))
    .map((c) => c._id);
  if (allowed.length === 0) return 0;

  const result = await Message.updateMany(
    { _id: { $in: allowed }, "deliveredTo.user": { $ne: me } },
    { $push: { deliveredTo: { user: me, at: new Date() } } }
  );

  await emitStatuses(io, allowed);
  return result.modifiedCount;
};

/** Messages addressed to `userId` that none of their devices acknowledged. */
export const undeliveredFor = async (userId: string) => {
  const me = oid(userId);

  const conversations = await Conversation.find({ participants: me })
    .select("_id clearedState")
    .lean();
  if (conversations.length === 0) return [];

  const clauses = conversations.map((c) => {
    const boundary = boundaryFor(c as any, userId);
    return {
      conversationId: c._id,
      ...(boundary ? { createdAt: { $gt: boundary } } : {}),
    };
  });

  const messages = await Message.find({
    $or: clauses,
    recipients: me,
    "deliveredTo.user": { $ne: me },
    deletedFor: { $ne: me },
    deletedForEveryone: { $ne: true },
  })
    .sort({ createdAt: 1 })
    .limit(MAX_IDS)
    .populate("senderId", "name avatar defaultAvatarId")
    .lean<StoredMessage[]>();

  return messages.map((m) => toClientMessage(m, userId));
};

/**
 * Records that `userId` listened to voice message `messageId`. Only a
 * recipient of that message, still a member, may do this, and only for
 * a voice message that is not deleted. Listening implies delivered and
 * read. Returns false when the request is not allowed.
 */
export const applyListened = async (
  io: SocketIOServer,
  userId: string,
  messageId: unknown
): Promise<boolean> => {
  if (!isValidObjectId(messageId)) return false;
  const me = oid(userId);

  const message = await Message.findOne({
    _id: oid(messageId),
    attachmentType: "audio",
    recipients: me,
    deletedForEveryone: { $ne: true },
    deletedFor: { $ne: me },
  })
    .select("conversationId")
    .lean();
  if (!message) return false;

  const member = await Conversation.exists({
    _id: message.conversationId,
    participants: me,
  });
  if (!member) return false;

  const now = new Date();
  const id = message._id;
  await Message.updateOne(
    { _id: id, "listenedBy.user": { $ne: me } },
    { $push: { listenedBy: { user: me, at: now } } }
  );
  await Message.updateOne(
    { _id: id, "deliveredTo.user": { $ne: me } },
    { $push: { deliveredTo: { user: me, at: now } } }
  );
  await Message.updateOne(
    { _id: id, "readBy.user": { $ne: me } },
    { $push: { readBy: { user: me, at: now } } }
  );

  const fresh = await Message.findById(id)
    .select("senderId conversationId recipients listenedBy")
    .lean<StoredMessage>();
  if (!fresh) return true;

  const conversationId = String(fresh.conversationId);
  io.to(userRoom(userId)).emit("message:listened", {
    messageId: String(id),
    conversationId,
    listened: true,
  });
  if (listenedFor(fresh, String(fresh.senderId), true)) {
    io.to(userRoom(String(fresh.senderId))).emit("message:listened", {
      messageId: String(id),
      conversationId,
      listened: true,
    });
  }
  await emitStatuses(io, [id]);
  return true;
};

export const registerReceiptEvents = (
  io: SocketIOServer,
  socket: Socket
): void => {
  const userId = socket.data.userId as string;

  socket.on(
    "message:delivered",
    async (data: { ids?: unknown }, ack?: (res: object) => void) => {
      try {
        const count = await applyDelivered(io, userId, data?.ids);
        if (typeof ack === "function") ack({ success: true, count });
      } catch (error) {
        logger.error("message:delivered error:", error);
        if (typeof ack === "function") ack({ success: false, count: 0 });
      }
    }
  );

  socket.on(
    "message:listened",
    async (data: { messageId?: unknown }, ack?: (res: object) => void) => {
      try {
        const ok = await applyListened(io, userId, data?.messageId);
        if (typeof ack === "function") ack({ success: ok });
      } catch (error) {
        logger.error("message:listened error:", error);
        if (typeof ack === "function") ack({ success: false });
      }
    }
  );

  socket.on("message:sync", async (_data: unknown, ack?: (res: object) => void) => {
    if (typeof ack !== "function") return;
    try {
      ack({ success: true, data: await undeliveredFor(userId) });
    } catch (error) {
      logger.error("message:sync error:", error);
      ack({ success: false, data: [] });
    }
  });
};
