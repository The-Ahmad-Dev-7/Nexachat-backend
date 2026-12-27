import mongoose from "mongoose";

/*
 * Message. Fields added for receipts and deletion are all optional with
 * defaults, so documents written before them keep working unchanged.
 */

const receiptSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // server time, never the client's
    at: { type: Date, required: true },
  },
  { _id: false }
);

const messageSchema = new mongoose.Schema(
  {
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: "Conversation",
    },

    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: "User",
    },

    attachment: {
      type: String,
      default: null,
    },

    // "image" | "video" | "audio" — how clients should render `attachment`.
    attachmentType: {
      type: String,
      enum: ["image", "video", "audio", null],
      default: null,
    },

    // Voice messages only (attachmentType "audio"): validated metadata.
    // The waveform is a short normalised array (<= 64 values, 0..1) taken
    // from the real microphone levels while recording, so sender and
    // recipients draw the same bars. The audio file itself stays in
    // media storage; only its URL is in `attachment`.
    voice: {
      type: new mongoose.Schema(
        {
          durationMs: { type: Number, required: true },
          waveform: { type: [Number], default: [] },
          mimeType: { type: String, required: true },
          size: { type: Number, required: true },
        },
        { _id: false }
      ),
      default: undefined,
    },

    // Set on a message created by forwarding another one.
    forwarded: { type: Boolean, default: undefined },

    content: {
      type: String,
      default: "",
    },

    // Sender-generated id that makes "send" idempotent: a retried send
    // with the same id returns the stored message instead of a duplicate.
    clientMessageId: {
      type: String,
      default: undefined,
    },

    // The intended recipients, frozen when the message is sent (everyone
    // but the sender). Members who join later are not expected to ack it.
    // Absent on legacy messages, which then fall back to the current
    // participants.
    recipients: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: undefined,
    },

    // Recipient-side acknowledgements. Entries are only ever added, and
    // only when the user is not present yet, so a status can never move
    // backwards and repeated acks are no-ops.
    deliveredTo: { type: [receiptSchema], default: [] },
    readBy: { type: [receiptSchema], default: [] },
    // Voice messages: recipients who actually played it (separate from
    // read: opening the chat is not listening).
    listenedBy: { type: [receiptSchema], default: [] },

    // "Delete for me": hidden only for these users.
    deletedFor: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },

    // "Delete for everyone": content and attachment are wiped; the
    // document stays so every client shows "This message was deleted."
    deletedForEveryone: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
  }
);

// history: one conversation, newest first
messageSchema.index({ conversationId: 1, createdAt: -1 });
// idempotent send lookup (only for messages that carry a client id)
messageSchema.index(
  { senderId: 1, clientMessageId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientMessageId: { $type: "string" } },
  }
);
// reconnect sync: messages addressed to me
messageSchema.index({ recipients: 1, createdAt: -1 });

const Message = mongoose.model("Message", messageSchema);

export default Message;
