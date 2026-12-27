import type { Response } from "express";
import mongoose from "mongoose";

import Conversation from "../utils/models/coversationSchema.js";
import type { AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { logger } from "../utils/logger.js";
import { getIO, userRoom } from "../socket/io.js";

/*
 * DELETE /api/conversations/:conversationId  ("Delete chat")
 *
 * Per user: sets this user's history boundary to now and resets their
 * unread cursor. Every message at or before the boundary disappears for
 * them from the list, history, unread counts and reconnect sync (all
 * server-side queries apply it). Other participants keep their history;
 * group membership is untouched. The conversation record is kept, so
 * opening a chat with the same person again reuses it — empty — and a
 * new message brings it back to the list.
 *
 * Emits "conversationDeleted" { conversationId } to the user's devices.
 */
export const deleteConversation = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    const userId = req.userId;
    const conversationId = req.params.conversationId;

    if (!userId) {
      res.status(401).json({ success: false, message: "Authentication required" });
      return;
    }

    if (
      typeof conversationId !== "string" ||
      !mongoose.Types.ObjectId.isValid(conversationId)
    ) {
      res.status(400).json({ success: false, message: "Invalid conversation ID" });
      return;
    }

    const member = await Conversation.exists({
      _id: conversationId,
      participants: userId,
    });

    if (!member) {
      res.status(404).json({ success: false, message: "Conversation not found" });
      return;
    }

    const now = new Date();
    const me = new mongoose.Types.ObjectId(userId);

    // boundary: update this user's entry, or add it
    const updated = await Conversation.updateOne(
      { _id: conversationId, "clearedState.user": me },
      { $set: { "clearedState.$.at": now } },
      { timestamps: false }
    );
    if (updated.matchedCount === 0) {
      await Conversation.updateOne(
        { _id: conversationId, "clearedState.user": { $ne: me } },
        { $push: { clearedState: { user: me, at: now } } },
        { timestamps: false }
      );
    }

    // unread cursor
    const read = await Conversation.updateOne(
      { _id: conversationId, "readState.user": me },
      { $set: { "readState.$.lastReadAt": now } },
      { timestamps: false }
    );
    if (read.matchedCount === 0) {
      await Conversation.updateOne(
        { _id: conversationId, "readState.user": { $ne: me } },
        { $push: { readState: { user: me, lastReadAt: now } } },
        { timestamps: false }
      );
    }

    const io = getIO();
    io?.to(userRoom(userId)).emit("conversationDeleted", { conversationId });
    io?.to(userRoom(userId)).emit("unreadUpdate", { conversationId, unreadCount: 0 });

    res.status(200).json({ success: true, message: "Chat deleted" });
  } catch (error) {
    logger.error("Delete conversation error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};
