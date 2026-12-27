import type { Response } from "express";
import mongoose from "mongoose";
import Message from "../utils/models/Message.js";
import Conversation from "../utils/models/coversationSchema.js";
import type { AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { logger } from "../utils/logger.js";
import { getIO, userRoom } from "../socket/io.js";
import { notifyUnread } from "../socket/unreadPresence.js";

/*
 * DELETE /api/messages/:messageId?scope=me|everyone
 *
 *   me        any participant; hides the message for this user only
 *   everyone  the sender only; content + media reference are wiped,
 *             everyone sees "This message was deleted." (default when
 *             no scope is given, which is what older clients send)
 *
 * Both are idempotent (repeating returns 200 and changes nothing) and
 * are broadcast live:
 *   "messageDeleted" { conversationId, messageId, scope }
 *     scope "everyone" -> the conversation room (all participants)
 *     scope "me"       -> the requester's own devices
 *
 * The Cloudinary object is not destroyed: this server has no Cloudinary
 * API credentials (uploads are unsigned, from the app), and the same
 * URL can be referenced by forwarded copies. The URL is removed from
 * every API response. Copies already saved to someone's gallery cannot
 * be removed remotely.
 */
export const deleteMessage = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    const messageId = req.params.messageId;
    const userId = req.userId;

    if (!userId) {
      res.status(401).json({ success: false, message: "Authentication required" });
      return;
    }

    if (
      typeof messageId !== "string" ||
      !mongoose.Types.ObjectId.isValid(messageId)
    ) {
      res.status(400).json({ success: false, message: "Invalid message ID" });
      return;
    }

    const rawScope = req.query.scope;
    const scope =
      rawScope === undefined ? "everyone" : rawScope === "me" || rawScope === "everyone" ? rawScope : null;

    if (!scope) {
      res.status(400).json({ success: false, message: "Invalid scope" });
      return;
    }

    const message = await Message.findById(messageId)
      .select("conversationId senderId deletedFor deletedForEveryone")
      .lean();

    // not a member -> indistinguishable from "does not exist"
    const member =
      message &&
      (await Conversation.findOne({
        _id: message.conversationId,
        participants: userId,
      })
        .select("participants")
        .lean());

    if (!message || !member) {
      res.status(404).json({ success: false, message: "Message not found" });
      return;
    }

    const conversationId = String(message.conversationId);
    const io = getIO();

    if (scope === "me") {
      await Message.updateOne(
        { _id: messageId },
        { $addToSet: { deletedFor: new mongoose.Types.ObjectId(userId) } }
      );

      io?.to(userRoom(userId)).emit("messageDeleted", {
        conversationId,
        messageId,
        scope: "me",
      });
      if (io) {
        await notifyUnread(io, conversationId, [userId], null);
      }

      res.status(200).json({ success: true, scope, message: "Message deleted for you" });
      return;
    }

    if (String(message.senderId) !== String(userId)) {
      res.status(403).json({
        success: false,
        message: "You can only delete your own messages for everyone",
      });
      return;
    }

    // conditional update: simultaneous requests wipe once
    const result = await Message.updateOne(
      { _id: messageId, deletedForEveryone: { $ne: true } },
      {
        $set: {
          deletedForEveryone: true,
          deletedAt: new Date(),
          content: "",
          attachment: null,
          attachmentType: null,
        },
        // voice metadata goes too; forwarded copies keep their own
        $unset: { voice: 1 },
      }
    );

    if (result.modifiedCount > 0 && io) {
      io.to(conversationId).emit("messageDeleted", {
        conversationId,
        messageId,
        scope: "everyone",
      });
      // also devices that have not joined the room yet
      for (const p of member.participants.map(String)) {
        io.to(userRoom(p)).except(conversationId).emit("messageDeleted", {
          conversationId,
          messageId,
          scope: "everyone",
        });
      }
      await notifyUnread(io, conversationId, member.participants.map(String), userId);
    }

    res.status(200).json({ success: true, scope, message: "Message deleted for everyone" });
  } catch (error) {
    logger.error("Delete message error:", error);

    res.status(500).json({ success: false, message: "Server error" });
  }
};
