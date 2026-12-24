import type { Server as SocketIOServer, Socket } from "socket.io";
import mongoose from "mongoose";

import Conversation from "../utils/models/coversationSchema.js";
import Message from "../utils/models/Message.js";
import { logger } from "../utils/logger.js";

/*
 * ============================================================
 * Unread counts + online presence
 * ============================================================
 *
 * Unread: each conversation keeps `readState: [{ user, lastReadAt }]`.
 * A user's unread count = messages from OTHER people created after
 * their lastReadAt. Counts are computed (never stored), so they cannot
 * drift. Events:
 *   client -> "markRead" { conversationId }
 *   server -> "unreadUpdate" { conversationId, unreadCount }   (to that user's devices)
 *
 * Presence: every socket joins its personal room `user:<id>`. A user
 * is online while that room has >= 1 socket, which makes several
 * devices, reconnects and disconnects correct. Events:
 *   client -> "getPresence" { userIds?: string[] }
 *   server -> "getPresence" { success, data: string[] online ids, checked: string[] ids evaluated }
 *   (no userIds = the people you share a conversation with; with userIds = those users, max 500)
 *   server -> "presence" { userId, online }  (to the rooms of the user's conversations)
 * ============================================================
 */

export const userRoom = (userId: string): string => `user:${userId}`;

const isValidObjectId = (id: unknown): id is string =>
  typeof id === "string" && mongoose.Types.ObjectId.isValid(id);

type ReadEntry = { user: unknown; lastReadAt: Date };

export const initialReadState = (participants: string[]) => {
  const now = new Date();
  return participants.map((user) => ({ user, lastReadAt: now }));
};

/** Sets the user's lastReadAt to now (adds the entry if it does not exist yet). */
export const markConversationRead = async (
  conversationId: string,
  userId: string
): Promise<void> => {
  const now = new Date();

  const updated = await Conversation.updateOne(
    { _id: conversationId, "readState.user": userId },
    { $set: { "readState.$.lastReadAt": now } }
  );

  if (updated.matchedCount === 0) {
    await Conversation.updateOne(
      { _id: conversationId, "readState.user": { $ne: userId } },
      { $push: { readState: { user: userId, lastReadAt: now } } }
    );
  }
};

export const countUnread = (
  conversationId: unknown,
  userId: string,
  since: Date
): Promise<number> =>
  Message.countDocuments({
    conversationId: String(conversationId),
    senderId: { $ne: userId },
    createdAt: { $gt: since },
  });

/**
 * Adds `unreadCount` to lean conversations and strips `readState`
 * (other people's read times are not the client's business).
 * Conversations that predate this feature get their entry created now.
 */
export const attachUnreadCounts = async <
  T extends { _id: unknown; readState?: ReadEntry[] }
>(
  conversations: T[],
  userId: string
): Promise<(Omit<T, "readState"> & { unreadCount: number })[]> =>
  Promise.all(
    conversations.map(async (conversation) => {
      const { readState, ...rest } = conversation;
      const entry = readState?.find((e) => String(e.user) === userId);
      let unreadCount = 0;

      if (!entry) {
        await markConversationRead(String(conversation._id), userId);
      } else {
        unreadCount = await countUnread(
          conversation._id,
          userId,
          entry.lastReadAt
        );
      }

      return { ...rest, unreadCount };
    })
  );

/** Tells every other participant's devices their new unread count. */
export const notifyUnread = async (
  io: SocketIOServer,
  conversationId: string,
  participantIds: string[],
  senderId: string
): Promise<void> => {
  const conversation = await Conversation.findById(conversationId)
    .select("readState")
    .lean<{ readState?: ReadEntry[] }>();

  await Promise.all(
    participantIds
      .filter((id) => id !== senderId)
      .map(async (id) => {
        const entry = conversation?.readState?.find(
          (e) => String(e.user) === id
        );
        if (!entry) return;
        const unreadCount = await countUnread(
          conversationId,
          id,
          entry.lastReadAt
        );
        io.to(userRoom(id)).emit("unreadUpdate", {
          conversationId,
          unreadCount,
        });
      })
  );
};

const isOnline = async (
  io: SocketIOServer,
  userId: string
): Promise<boolean> => (await io.in(userRoom(userId)).fetchSockets()).length > 0;

const announcePresence = async (
  io: SocketIOServer,
  userId: string,
  online: boolean
): Promise<void> => {
  const conversations = await Conversation.find({ participants: userId })
    .select("_id")
    .lean();
  const rooms = conversations.map((c) => String(c._id));
  if (rooms.length === 0) return;
  io.to(rooms).emit("presence", { userId, online });
};

/** Call once per connection, right after the handshake succeeded. */
export const registerUnreadPresence = async (
  io: SocketIOServer,
  socket: Socket
): Promise<void> => {
  const userId = socket.data.userId as string;

  // join first, synchronously, so concurrent connects count correctly
  socket.join(userRoom(userId));

  socket.on("markRead", async (data: { conversationId?: string }) => {
    try {
      if (!data || !isValidObjectId(data.conversationId)) return;

      const member = await Conversation.exists({
        _id: data.conversationId,
        participants: userId,
      });
      if (!member) return;

      await markConversationRead(data.conversationId, userId);
      io.to(userRoom(userId)).emit("unreadUpdate", {
        conversationId: data.conversationId,
        unreadCount: 0,
      });
    } catch (error) {
      logger.error("markRead error:", error);
    }
  });

  socket.on("getPresence", async (data?: { userIds?: unknown }) => {
    try {
      const others = new Set<string>();

      if (data && Array.isArray(data.userIds)) {
        for (const id of data.userIds.slice(0, 500)) {
          if (isValidObjectId(id) && id !== userId) others.add(id);
        }
      } else {
        const conversations = await Conversation.find({ participants: userId })
          .select("participants")
          .lean();
        for (const c of conversations) {
          for (const p of c.participants) {
            if (String(p) !== userId) others.add(String(p));
          }
        }
      }

      const online: string[] = [];
      await Promise.all(
        [...others].map(async (id) => {
          if (await isOnline(io, id)) online.push(id);
        })
      );

      socket.emit("getPresence", { success: true, data: online, checked: [...others] });
    } catch (error) {
      logger.error("getPresence error:", error);
      socket.emit("getPresence", { success: false, msg: "Failed to get presence" });
    }
  });

  socket.on("disconnect", async () => {
    try {
      if (!(await isOnline(io, userId))) {
        await announcePresence(io, userId, false);
      }
    } catch (error) {
      logger.error("presence disconnect error:", error);
    }
  });

  try {
    const count = (await io.in(userRoom(userId)).fetchSockets()).length;
    if (count === 1) await announcePresence(io, userId, true);
  } catch (error) {
    logger.error("presence connect error:", error);
  }
};
