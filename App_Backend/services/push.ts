import axios from "axios";

import User from "../utils/models/User.js";
import { logger } from "../utils/logger.js";
import { formatVoiceDuration } from "./voice.js";

/*
 * ============================================================
 * Remote push notifications (Expo push service -> FCM / APNs)
 * ============================================================
 *
 * Called after a message is persisted. Never throws: a push failure
 * must not fail the send. Payloads never contain media URLs; with
 * "Message preview" off they contain no message text either.
 *
 * Credentials: EXPO_ACCESS_TOKEN (optional, only if "enhanced push
 * security" is enabled on the Expo project) is read from the server
 * environment. FCM credentials live in EAS, never in this repo or the
 * app bundle.
 *
 * Tickets with DeviceNotRegistered prune the token from the user.
 * ============================================================
 */

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const HIDDEN_BODY = "You received a new message.";
const MAX_BODY = 180;

export interface NotificationPrefs {
  enabled: boolean;
  direct: boolean;
  group: boolean;
  sound: boolean;
  vibrate: boolean;
  preview: boolean;
}

export const DEFAULT_PREFS: NotificationPrefs = {
  enabled: true,
  direct: true,
  group: true,
  sound: true,
  vibrate: true,
  preview: true,
};

export const resolvePrefs = (
  stored: Partial<NotificationPrefs> | null | undefined
): NotificationPrefs => ({ ...DEFAULT_PREFS, ...(stored ?? {}) });

/** Android channel per sound/vibration choice (the app creates all four). */
export const channelFor = (prefs: NotificationPrefs): string =>
  prefs.sound && prefs.vibrate
    ? "messages"
    : prefs.sound
      ? "messages_sound"
      : prefs.vibrate
        ? "messages_vibrate"
        : "messages_silent";

export const isExpoPushToken = (token: unknown): token is string =>
  typeof token === "string" &&
  token.length <= 200 &&
  /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_\-:.]+\]$/.test(token);

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data: { type: "message"; conversationId: string; messageId: string };
  sound: "default" | null;
  channelId: string;
  priority: "high";
}

export type PushTicket =
  | { status: "ok"; id?: string }
  | { status: "error"; message?: string; details?: { error?: string } };

export type PushTransport = (messages: PushMessage[]) => Promise<PushTicket[]>;

const expoTransport: PushTransport = async (messages) => {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (process.env.EXPO_ACCESS_TOKEN) {
    headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
  }
  const res = await axios.post(EXPO_PUSH_URL, messages, {
    headers,
    timeout: 10_000,
  });
  return (res.data?.data ?? []) as PushTicket[];
};

let transport: PushTransport | null =
  process.env.NODE_ENV === "test" || process.env.PUSH_DISABLED === "true"
    ? null
    : expoTransport;

/** Tests inject a recorder; null disables sending. */
export const setPushTransport = (t: PushTransport | null): void => {
  transport = t;
};

const preview = (
  content: string,
  attachmentType: string | null,
  voiceDurationMs?: number | null,
  withDuration = true
): string => {
  const text = content.trim();
  if (text) return text.length > MAX_BODY ? `${text.slice(0, MAX_BODY - 1)}…` : text;
  if (attachmentType === "image") return "📷 Photo";
  if (attachmentType === "video") return "🎥 Video";
  if (attachmentType === "audio") {
    return withDuration && voiceDurationMs
      ? `🎤 Voice message (${formatVoiceDuration(voiceDurationMs)})`
      : "🎤 Voice message";
  }
  return "New message";
};

/** Builds the title/body one recipient sees (pure; exported for tests). */
export const buildNotification = (input: {
  conversationType: "direct" | "group";
  groupName?: string | null | undefined;
  senderName: string;
  content: string;
  attachmentType: string | null;
  voiceDurationMs?: number | null | undefined;
  showPreview: boolean;
}): { title: string; body: string } => {
  if (!input.showPreview) return { title: "NexaChat", body: HIDDEN_BODY };

  if (input.conversationType === "group") {
    // group: "Sara Khan: 🎤 Voice message" (no duration, keeps it short)
    const body = preview(input.content, input.attachmentType, input.voiceDurationMs, false);
    return {
      title: input.groupName?.trim() || "Group",
      body: `${input.senderName}: ${body}`,
    };
  }
  const body = preview(input.content, input.attachmentType, input.voiceDurationMs);
  return { title: input.senderName, body };
};

export interface MessagePushInput {
  conversationId: string;
  conversationType: "direct" | "group";
  groupName?: string | null | undefined;
  messageId: string;
  senderName: string;
  content: string;
  attachmentType: string | null;
  voiceDurationMs?: number | null;
  recipientIds: string[];
}

/** Fire-and-forget; returns the number of push messages handed to the service. */
export const sendMessagePush = async (input: MessagePushInput): Promise<number> => {
  if (!transport || input.recipientIds.length === 0) return 0;

  try {
    const users = await User.find({
      _id: { $in: input.recipientIds },
      "pushTokens.0": { $exists: true },
    })
      .select("pushTokens notificationPrefs")
      .lean();

    const outgoing: { userId: string; message: PushMessage }[] = [];

    for (const user of users) {
      const prefs = resolvePrefs((user as any).notificationPrefs);
      if (!prefs.enabled) continue;
      if (input.conversationType === "direct" && !prefs.direct) continue;
      if (input.conversationType === "group" && !prefs.group) continue;

      const { title, body } = buildNotification({
        conversationType: input.conversationType,
        groupName: input.groupName,
        senderName: input.senderName,
        content: input.content,
        attachmentType: input.attachmentType,
        voiceDurationMs: input.voiceDurationMs ?? null,
        showPreview: prefs.preview,
      });

      for (const token of new Set((user.pushTokens ?? []).filter(isExpoPushToken))) {
        outgoing.push({
          userId: String(user._id),
          message: {
            to: token,
            title,
            body,
            data: {
              type: "message",
              conversationId: input.conversationId,
              messageId: input.messageId,
            },
            sound: prefs.sound ? "default" : null,
            channelId: channelFor(prefs),
            priority: "high",
          },
        });
      }
    }

    if (outgoing.length === 0) return 0;

    // Expo accepts up to 100 messages per request
    for (let i = 0; i < outgoing.length; i += 100) {
      const chunk = outgoing.slice(i, i + 100);
      const tickets = await transport(chunk.map((o) => o.message));

      await Promise.all(
        tickets.map(async (ticket, index) => {
          if (ticket.status !== "error") return;
          const target = chunk[index];
          if (!target) return;
          if (ticket.details?.error === "DeviceNotRegistered") {
            await User.updateOne(
              { _id: target.userId },
              { $pull: { pushTokens: target.message.to } }
            );
            logger.info("push: pruned an unregistered device token");
          } else {
            logger.warn(`push: ticket error ${ticket.details?.error ?? "unknown"}`);
          }
        })
      );
    }

    return outgoing.length;
  } catch (error) {
    logger.warn(
      "push: send failed:",
      error instanceof Error ? error.message : "unknown error"
    );
    return 0;
  }
};
