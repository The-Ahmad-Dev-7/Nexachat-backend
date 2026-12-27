import type { Types } from "mongoose";

export interface UserProps {
  name: string;
  password: string;
  email: string;
  avatar?: string;
  defaultAvatarId?: string;
  created?: Date;


  // * A user can have multiple devices, so we store
   // * multiple tokens instead of just one.
   
  pushTokens?: string[];

  // notification preferences (Settings > Notifications)
  notificationPrefs?: {
    enabled?: boolean;
    direct?: boolean;
    group?: boolean;
    sound?: boolean;
    vibrate?: boolean;
    preview?: boolean;
  };

}

export interface ConversationProps {
  type: "direct" | "group";
  _id: Types.ObjectId;
  name?: string;
  participants: Types.ObjectId[];
  lastMessage?: Types.ObjectId;
  readState?: { user: Types.ObjectId; lastReadAt: Date }[];
  clearedState?: { user: Types.ObjectId; at: Date }[];
  createBy?: Types.ObjectId;
  avatar?: string;
  UpdatedAt?: Date;
  createdAt?: Date;
}

