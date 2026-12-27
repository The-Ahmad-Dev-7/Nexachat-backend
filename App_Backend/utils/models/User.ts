import mongoose, { type Model } from "mongoose";
import type { UserProps } from "../../types.js";
import { DEFAULT_AVATAR_IDS } from "../avatars.js";

const { Schema, model, models } = mongoose;

const UserSchema = new Schema<UserProps>({
  email: {
    type: String,
    required: true,
    trim: true,
    unique: true,
    lowercase: true,
  },
  password: {
    type: String,
    required: true,
  },
  name: {
    type: String,
    required: true,
    trim: true,
  },
  avatar: {
    type: String,
    default: "",
  },
  // Which bundled default picture this account got at sign-up (random,
  // once). Accounts from before this field have none: the app shows
  // Avatar.png for them.
  defaultAvatarId: {
    type: String,
    enum: [...DEFAULT_AVATAR_IDS],
    default: undefined,
  },
  created: {
    type: Date,
    default: Date.now,
  },
  pushTokens: {
  type: [String],
  default: [],
},
  // Settings > Notifications. Missing fields mean "on" (see services/push.ts).
  notificationPrefs: {
    type: {
      _id: false,
      enabled: Boolean,
      direct: Boolean,
      group: Boolean,
      sound: Boolean,
      vibrate: Boolean,
      preview: Boolean,
    },
    default: undefined,
  },
});

const User =
  (models.User as Model<UserProps> | undefined) ??
  model<UserProps>("User", UserSchema);

export default User;
