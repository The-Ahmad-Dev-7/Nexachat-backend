import { model, Schema } from "mongoose";
import { type ConversationProps } from "../../types.js";

const ConversationSchema = new Schema(
  {
    type: {
      type: String,
      enum: ["direct", "group"],
      required: true,
    },
    name: String,
    participants: [
      {
        type: Schema.Types.ObjectId,
        ref: "User",
        required: true,
      },
    ],
    avatar: {
      type: String,
      default: "",
    },
    lastMessage: {
      type: Schema.Types.ObjectId,
      ref: "Message",
    },
    // per-user read tracking (see socket/unreadPresence.ts)
    readState: {
      type: [
        {
          _id: false,
          user: { type: Schema.Types.ObjectId, ref: "User", required: true },
          lastReadAt: { type: Date, required: true },
        },
      ],
      default: [],
    },
    // per-user "Delete chat": messages at or before `at` are gone for that
    // user only (other participants keep their history). The conversation
    // reappears in their list when a newer message arrives.
    clearedState: {
      type: [
        {
          _id: false,
          user: { type: Schema.Types.ObjectId, ref: "User", required: true },
          at: { type: Date, required: true },
        },
      ],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

export default model<ConversationProps>("Conversation"  , ConversationSchema);