import { Server as SocketIOServer, Socket } from "socket.io";
import mongoose from "mongoose";
import Conversation from "../utils/models/coversationSchema.js";
import Message from "../utils/models/Message.js";
import { logger } from "../utils/logger.js";
import { sendMessagePush } from "../services/push.js";
import {
  isAllowedAudioUrl,
  parseVoiceMeta,
  verifyAudioUpload,
  type VoiceMeta,
} from "../services/voice.js";
import { userRoom } from "./io.js";
import {
  boundaryFor,
  toClientMessage,
  visibleTo,
  type StoredMessage,
} from "./messageView.js";
import {
  attachUnreadCounts,
  initialReadState,
  markConversationRead,
  notifyUnread,
} from "./unreadPresence.js";

type ConversationType = "direct" | "group";

interface NewConversationData {
  type: ConversationType;
  participants: string[];
  name?: string;
  avatar?: string;
}

interface NewMessageData {
  conversationId: string;
  content?: string;
  attachment?: string | null;
  attachmentType?: string | null;
  // sender-generated id; a retry with the same id never duplicates
  clientMessageId?: string;
  // voice messages (attachmentType "audio")
  voice?: unknown;
  // forwarding: the message whose media is reused. The server copies the
  // media from that message (never from the client) after checking that
  // the forwarding user can still see it.
  forwardOf?: string | null;
}

type Ack = (response: object) => void;

const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_CONTENT = 10_000;

const isValidObjectId = (id: unknown): id is string => {
  return (
    typeof id === "string" &&
    mongoose.Types.ObjectId.isValid(id)
  );
};

const getUniqueParticipants = (
  participants: string[]
): string[] => {
  return [...new Set(participants)];
};

// Populate fields shared by every conversation response.
const PARTICIPANT_FIELDS = "name email avatar defaultAvatarId";
const LAST_MESSAGE_FIELDS =
  "content senderId attachment attachmentType voice forwarded createdAt clientMessageId recipients deliveredTo readBy listenedBy deletedFor deletedForEveryone";

type LeanConversation = {
  _id: unknown;
  lastMessage?: StoredMessage | null;
  readState?: { user: unknown; lastReadAt: Date }[];
  clearedState?: { user: unknown; at: Date }[];
  [key: string]: unknown;
};

/**
 * The conversation as `userId` sees it: lastMessage is the newest message
 * still visible to them (after their "Delete chat" boundary, not deleted
 * for them, placeholder if deleted for everyone). Returns null for a
 * conversation they cleared that has had no message since.
 */
const viewConversation = async (
  conversation: LeanConversation,
  userId: string
): Promise<LeanConversation | null> => {
  const boundary = boundaryFor(conversation as any, userId);
  let last = conversation.lastMessage ?? null;

  const hidden =
    !last ||
    (boundary !== null && new Date(last.createdAt) <= boundary) ||
    (last.deletedFor ?? []).some((u) => String(u) === userId);

  if (hidden && (last || boundary)) {
    last = await Message.findOne(
      visibleTo(String(conversation._id), userId, boundary)
    )
      .sort({ createdAt: -1 })
      .select(LAST_MESSAGE_FIELDS)
      .populate("senderId", "name")
      .lean<StoredMessage>();
  } else if (hidden) {
    last = null;
  }

  if (boundary && !last) return null;

  return {
    ...conversation,
    lastMessage: last
      ? (toClientMessage(last, userId, conversation.readState) as any)
      : null,
  };
};

/**
 * The one tail shared by direct and group creation: populate,
 * join the room, and emit the conversation (as this user sees it).
 */
const joinAndSendConversation = async (
  socket: Socket,
  conversationId: string
): Promise<void> => {
  const userId = socket.data.userId as string;
  const populatedConversation = await Conversation.findById(
    conversationId
  )
    .populate("participants", PARTICIPANT_FIELDS)
    .populate({
      path: "lastMessage",
      select: LAST_MESSAGE_FIELDS,
      populate: { path: "senderId", select: "name" },
    })
    .lean();

  if (!populatedConversation) {
    socket.emit("newConversation", {
      success: false,
      msg: "Failed to retrieve conversation",
    });

    return;
  }

  socket.join(String(populatedConversation._id));

  // a chat the user cleared is still the same record: it comes back
  // empty (no preview), never with the old history
  const viewed =
    (await viewConversation(populatedConversation as any, userId)) ??
    { ...(populatedConversation as any), lastMessage: null };
  const [withUnread] = await attachUnreadCounts([viewed as any], userId);

  socket.emit("newConversation", {
    success: true,
    data: withUnread,
  });
};

export function RegisterChatEvents(
  io: SocketIOServer,
  socket: Socket
): void {
  // =========================================================
  // GET CONVERSATIONS
  // =========================================================

  socket.on("getconversation", async () => {
    try {
      const userId = socket.data.userId;

      if (!userId || !isValidObjectId(userId)) {
        socket.emit("getconversation", {
          success: false,
          msg: "Authentication Failed",
        });

        return;
      }

      const conversations = await Conversation.find({
        participants: userId,
      })
        .sort({ updatedAt: -1 })
        .populate({
          path: "lastMessage",
          select: LAST_MESSAGE_FIELDS,
          populate: { path: "senderId", select: "name" },
        })
        .populate({
          path: "participants",
          select: PARTICIPANT_FIELDS,
        })
        .lean();

      const visible = (
        await Promise.all(
          conversations.map((c) => viewConversation(c as any, userId))
        )
      ).filter((c): c is LeanConversation => c !== null);

      socket.emit("getconversation", {
        success: true,
        data: await attachUnreadCounts(visible as any[], userId),
      });
    } catch (error) {
      logger.error(
        "Get Conversation Error:",
        error
      );

      socket.emit("getconversation", {
        success: false,
        msg: "Failed to get conversations",
      });
    }
  });

  // =========================================================
  // CREATE / GET CONVERSATION
  // =========================================================

  socket.on(
    "newConversation",
    async (data: NewConversationData) => {
      try {
        const userId = socket.data.userId;

        if (!userId || !isValidObjectId(userId)) {
          socket.emit("newConversation", {
            success: false,
            msg: "Authentication Failed",
          });

          return;
        }

        // -----------------------------------------------------
        // Validate request
        // -----------------------------------------------------

        if (!data || !data.type) {
          socket.emit("newConversation", {
            success: false,
            msg: "Invalid conversation data",
          });

          return;
        }

        if (
          data.type !== "direct" &&
          data.type !== "group"
        ) {
          socket.emit("newConversation", {
            success: false,
            msg: "Invalid conversation type",
          });

          return;
        }

        if (!Array.isArray(data.participants)) {
          socket.emit("newConversation", {
            success: false,
            msg: "Participants must be an array",
          });

          return;
        }

        // -----------------------------------------------------
        // Remove duplicate participants
        // -----------------------------------------------------

        const participants =
          getUniqueParticipants(
            data.participants
          );

        // -----------------------------------------------------
        // Make sure current authenticated user
        // is included
        // -----------------------------------------------------

        if (!participants.includes(userId)) {
          participants.push(userId);
        }

        // -----------------------------------------------------
        // Validate participant IDs
        // -----------------------------------------------------

        const invalidParticipant =
          participants.some(
            (participantId) =>
              !isValidObjectId(participantId)
          );

        if (invalidParticipant) {
          socket.emit("newConversation", {
            success: false,
            msg: "Invalid participant ID",
          });

          return;
        }

        // =====================================================
        // DIRECT CHAT
        // =====================================================

        if (data.type === "direct") {
          if (participants.length !== 2) {
            socket.emit("newConversation", {
              success: false,
              msg: "Direct conversation must contain exactly 2 users",
            });

            return;
          }

          let conversation =
            await Conversation.findOne({
              type: "direct",
              participants: {
                $all: participants,
                $size: 2,
              },
            });

          // ---------------------------------------------------
          // Create conversation if it doesn't exist
          // ---------------------------------------------------

          if (!conversation) {
            conversation =
              await Conversation.create({
                type: "direct",
                participants,
                readState: initialReadState(participants),
              });
          }

          await joinAndSendConversation(
            socket,
            String(conversation._id)
          );

          return;
        }

        // =====================================================
        // GROUP CHAT
        // =====================================================

        if (data.type === "group") {
          if (participants.length < 2) {
            socket.emit("newConversation", {
              success: false,
              msg: "Group conversation must contain at least 2 users",
            });

            return;
          }

          // ---------------------------------------------------
          // Create group
          // ---------------------------------------------------

          let conversation =
            await Conversation.create({
              type: "group",

              ...(data.name
                ? {
                    name: data.name.trim(),
                  }
                : {}),

              avatar: data.avatar ?? "",

              participants,

              readState: initialReadState(participants),
            });

          await joinAndSendConversation(
            socket,
            String(conversation._id)
          );

          return;
        }
      } catch (error) {
        logger.error(
          "New Conversation Error:",
          error
        );

        socket.emit("newConversation", {
          success: false,
          msg: "Failed to create conversation",
        });
      }
    }
  );

  // =========================================================
  // JOIN CONVERSATION
  // =========================================================

  socket.on(
    "joinConversation",
    async (conversationId: string) => {
      try {
        const userId = socket.data.userId;

        if (
          !userId ||
          !isValidObjectId(userId) ||
          !isValidObjectId(conversationId)
        ) {
          socket.emit("joinConversation", {
            success: false,
            msg: "Invalid request",
          });

          return;
        }

        // -----------------------------------------------------
        // Check conversation membership
        // -----------------------------------------------------

        const conversation =
          await Conversation.findOne({
            _id: conversationId,
            participants: userId,
          });

        if (!conversation) {
          socket.emit("joinConversation", {
            success: false,
            msg: "You are not a member of this conversation",
          });

          return;
        }

        socket.join(conversationId);

        logger.debug(
          `User ${userId} joined room ${conversationId}`
        );

        socket.emit("joinConversation", {
          success: true,
          conversationId,
        });
      } catch (error) {
        logger.error(
          "Join Conversation Error:",
          error
        );

        socket.emit("joinConversation", {
          success: false,
          msg: "Failed to join conversation",
        });
      }
    }
  );

  // =========================================================
  // LEAVE CONVERSATION
  // =========================================================

  socket.on(
    "leaveConversation",
    async (conversationId: string) => {
      try {
        const userId = socket.data.userId;

        if (
          !userId ||
          !isValidObjectId(userId) ||
          !isValidObjectId(conversationId)
        ) {
          return;
        }

        const conversation =
          await Conversation.findOne({
            _id: conversationId,
            participants: userId,
          });

        if (!conversation) {
          return;
        }

        socket.leave(conversationId);

        logger.debug(
          `User ${userId} left room ${conversationId}`
        );
      } catch (error) {
        logger.error(
          "Leave Conversation Error:",
          error
        );
      }
    }
  );

  // =========================================================
  // SEND MESSAGE
  //
  // Clients that pass an ack callback get the stored message
  // (status "sent") back on it — that ack, not the broadcast, is what
  // turns the clock into a single tick. Errors go to the ack too.
  // Clients without a callback keep the old contract (errors as a
  // "newMessage" event, the message via the room broadcast).
  // =========================================================

  socket.on(
    "newMessage",
    async (data: NewMessageData, ack?: Ack) => {
      // retryable: a temporary problem (e.g. the upload check could not
      // reach media storage); the client keeps the message pending
      const fail = (msg: string, retryable = false) => {
        const body = retryable ? { success: false, msg, retryable: true } : { success: false, msg };
        if (typeof ack === "function") ack(body);
        else socket.emit("newMessage", body);
      };

      try {
        const userId = socket.data.userId as string;

        if (!userId || !isValidObjectId(userId)) {
          fail("Authentication Failed");
          return;
        }

        if (!data || !isValidObjectId(data.conversationId)) {
          fail("Invalid conversation ID");
          return;
        }

        const clientMessageId =
          data.clientMessageId === undefined || data.clientMessageId === null
            ? null
            : data.clientMessageId;

        if (
          clientMessageId !== null &&
          (typeof clientMessageId !== "string" ||
            !CLIENT_ID_PATTERN.test(clientMessageId))
        ) {
          fail("Invalid client message id");
          return;
        }

        // -----------------------------------------------------
        // Check conversation membership
        // -----------------------------------------------------

        const conversation = await Conversation.findOne({
          _id: data.conversationId,
          participants: userId,
        });

        if (!conversation) {
          fail("You are not a member of this conversation");
          return;
        }

        // -----------------------------------------------------
        // Idempotency: a retry of a message we already stored
        // -----------------------------------------------------

        const replyWithExisting = async (): Promise<boolean> => {
          if (!clientMessageId) return false;
          const existing = await Message.findOne({
            senderId: userId,
            clientMessageId,
          })
            .populate("senderId", "name avatar defaultAvatarId")
            .lean<StoredMessage>();
          if (!existing) return false;

          if (String(existing.conversationId) !== data.conversationId) {
            fail("Duplicate client message id");
            return true;
          }

          const payload = {
            success: true,
            duplicate: true,
            data: toClientMessage(
              existing,
              userId,
              (conversation as any).readState
            ),
          };
          if (typeof ack === "function") ack(payload);
          else socket.emit("newMessage", payload);
          return true;
        };

        if (await replyWithExisting()) return;

        // -----------------------------------------------------
        // Validate content
        // -----------------------------------------------------

        const content =
          typeof data.content === "string"
            ? data.content.trim()
            : "";

        if (content.length > MAX_CONTENT) {
          fail("Message is too long");
          return;
        }

        let attachment: string | null = null;
        let attachmentType: "image" | "video" | "audio" | null = null;
        let voice: VoiceMeta | null = null;
        let forwarded = false;

        if (data.forwardOf !== undefined && data.forwardOf !== null) {
          // -------------------------------------------------
          // Forward: reuse the original's stored media
          // -------------------------------------------------
          if (!isValidObjectId(data.forwardOf)) {
            fail("Invalid message to forward");
            return;
          }
          const original = await Message.findById(data.forwardOf)
            .select("conversationId attachment attachmentType voice deletedFor deletedForEveryone createdAt")
            .lean<StoredMessage>();
          const origin = original
            ? await Conversation.findOne({
                _id: String(original.conversationId),
                participants: userId,
              })
                .select("clearedState")
                .lean()
            : null;
          const originBoundary = origin ? boundaryFor(origin as any, userId) : null;
          const canSee =
            !!original &&
            !!origin &&
            original.deletedForEveryone !== true &&
            !(original.deletedFor ?? []).some((u) => String(u) === userId) &&
            (!originBoundary || new Date(original.createdAt) > originBoundary);
          if (!canSee || !original?.attachment) {
            fail("This message can no longer be forwarded");
            return;
          }
          attachment = original.attachment;
          attachmentType = (original.attachmentType as typeof attachmentType) ?? null;
          voice = attachmentType === "audio" ? (original.voice as VoiceMeta) ?? null : null;
          forwarded = true;
          if (!attachmentType || (attachmentType === "audio" && !voice)) {
            fail("This message can no longer be forwarded");
            return;
          }
        } else {
          attachment =
            typeof data.attachment === "string" && data.attachment
              ? data.attachment
              : null;

          attachmentType =
            data.attachmentType === "image" ||
            data.attachmentType === "video" ||
            data.attachmentType === "audio"
              ? data.attachmentType
              : null;

          if (attachment && !attachmentType) {
            fail("Invalid attachment type");
            return;
          }

          if (attachmentType === "audio") {
            if (!attachment || !isAllowedAudioUrl(attachment)) {
              fail("Invalid voice message file");
              return;
            }
            const parsed = parseVoiceMeta(data.voice);
            if (!parsed.ok) {
              fail(parsed.msg);
              return;
            }
            voice = parsed.voice;
          }
        }

        if (attachmentType === "audio" && content) {
          fail("Voice messages cannot have text");
          return;
        }

        if (!content && !attachment) {
          fail("Message cannot be empty");
          return;
        }

        // the uploaded file itself: real audio, within the size limit
        if (attachmentType === "audio" && !forwarded && attachment) {
          const problem = await verifyAudioUpload(attachment);
          if (problem === "unavailable") {
            fail("Couldn't check the voice message upload, try again", true);
            return;
          }
          if (problem) {
            fail(problem);
            return;
          }
        }

        // -----------------------------------------------------
        // The authenticated socket user is the sender; the
        // recipients are the other members right now (never
        // supplied by the client).
        // -----------------------------------------------------

        const recipients = conversation.participants
          .map(String)
          .filter((id) => id !== userId);

        let created;
        try {
          created = await Message.create({
            conversationId: data.conversationId,
            senderId: userId,
            content,
            attachment,
            attachmentType,
            ...(voice ? { voice } : {}),
            ...(forwarded ? { forwarded: true } : {}),
            recipients,
            ...(clientMessageId ? { clientMessageId } : {}),
          });
        } catch (error: any) {
          // two concurrent retries: the unique index let one win
          if (error?.code === 11000 && (await replyWithExisting())) return;
          throw error;
        }

        await Conversation.findByIdAndUpdate(data.conversationId, {
          lastMessage: created._id,
          updatedAt: new Date(),
        });

        const stored = await Message.findById(created._id)
          .populate("senderId", "name avatar defaultAvatarId")
          .lean<StoredMessage>();

        if (!stored) {
          fail("Failed to retrieve created message");
          return;
        }

        const forSender = toClientMessage(stored, userId);
        const forOthers = toClientMessage(stored, "");

        // recipients' devices: the message (they ack delivery)
        io.to(data.conversationId)
          .except(userRoom(userId))
          .emit("newMessage", { success: true, data: forOthers });
        // every device of the sender, including this one
        io.to(userRoom(userId)).emit("newMessage", {
          success: true,
          data: forSender,
        });

        if (typeof ack === "function") {
          ack({ success: true, data: forSender });
        }

        // the sender has, by definition, read up to here; everyone else gets a new count
        await markConversationRead(data.conversationId, userId);
        await notifyUnread(
          io,
          data.conversationId,
          conversation.participants.map(String),
          userId
        );

        // push after persistence; failures never affect the send
        void sendMessagePush({
          conversationId: data.conversationId,
          conversationType: conversation.type as "direct" | "group",
          groupName: conversation.name ?? null,
          messageId: String(stored._id),
          senderName: String(socket.data.name ?? forSender.sender.name ?? "NexaChat"),
          content,
          attachmentType,
          voiceDurationMs: voice?.durationMs ?? null,
          recipientIds: recipients,
        });
      } catch (error) {
        logger.error(
          "New Message Error:",
          error
        );

        fail("Failed to send message");
      }
    }
  );

  // =========================================================
  // GET MESSAGES
  //
  // Only what this user may still see: after their "Delete chat"
  // boundary, minus "Delete for me"; "Delete for everyone" arrives as a
  // placeholder without content or media.
  // =========================================================

  socket.on(
    "getMessages",
    async (data: {
      conversationId: string;
    }) => {
      try {
        const userId =
          socket.data.userId as string;

        if (
          !userId ||
          !isValidObjectId(userId)
        ) {
          socket.emit("getMessages", {
            success: false,
            msg: "Authentication Failed",
          });

          return;
        }

        if (
          !data ||
          !isValidObjectId(
            data.conversationId
          )
        ) {
          socket.emit("getMessages", {
            success: false,
            msg: "Invalid conversation ID",
          });

          return;
        }

        const conversation =
          await Conversation.findOne({
            _id: data.conversationId,
            participants: userId,
          }).lean();

        if (!conversation) {
          socket.emit("getMessages", {
            success: false,
            msg: "You are not a member of this conversation",
          });

          return;
        }

        const boundary = boundaryFor(conversation as any, userId);

        const messages =
          await Message.find(
            visibleTo(data.conversationId, userId, boundary)
          )
            .sort({
              createdAt: -1,
            })
            .populate(
              "senderId",
              "name avatar defaultAvatarId"
            )
            .lean<StoredMessage[]>();

        socket.emit(
          "getMessages",
          {
            success: true,
            conversationId: data.conversationId,
            data: messages.map((m) =>
              toClientMessage(m, userId, (conversation as any).readState)
            ),
          }
        );
      } catch (error) {
        logger.error(
          "Get Messages Error:",
          error
        );

        socket.emit(
          "getMessages",
          {
            success: false,
            msg: "Failed to fetch messages",
          }
        );
      }
    }
  );
}
