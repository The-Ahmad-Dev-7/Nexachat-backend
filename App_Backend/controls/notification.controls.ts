import type { Response } from "express";

import User from "../utils/models/User.js";
import { logger } from "../utils/logger.js";
import type { AuthenticatedRequest } from "../middleware/auth.middleware.js";
import {
  DEFAULT_PREFS,
  isExpoPushToken,
  resolvePrefs,
  type NotificationPrefs,
} from "../services/push.js";

/*
 * Push tokens and notification preferences. The user is always the
 * one in the JWT — the client never sends a userId.
 *
 *   POST   /api/notifications/push-token   { pushToken }  register this device
 *   DELETE /api/notifications/push-token   { pushToken }  unregister (logout)
 *   GET    /api/notifications/preferences
 *   PUT    /api/notifications/preferences  { enabled?, direct?, group?,
 *                                            sound?, vibrate?, preview? }
 */

export const savePushToken = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    const userId = req.userId;

    if (!userId) {
      res.status(401).json({ success: false, msg: "Authentication required" });
      return;
    }

    const { pushToken } = req.body ?? {};

    if (!isExpoPushToken(pushToken)) {
      res.status(400).json({ success: false, msg: "Push token is required" });
      return;
    }

    // A device token belongs to whoever signed in on it last: drop it
    // from any other account so a previous user stops receiving that
    // account's notifications on this phone.
    await User.updateMany(
      { _id: { $ne: userId }, pushTokens: pushToken },
      { $pull: { pushTokens: pushToken } }
    );

    // $addToSet: re-registering the same device never duplicates it
    const user = await User.findByIdAndUpdate(
      userId,
      { $addToSet: { pushTokens: pushToken } },
      { returnDocument: "after" }
    );

    if (!user) {
      res.status(404).json({ success: false, msg: "User not found" });
      return;
    }

    logger.debug(`Push token saved for user: ${userId}`);

    res.json({ success: true, msg: "Push token saved successfully" });
  } catch (error) {
    logger.error("Failed to save push token:", error);
    res.status(500).json({ success: false, msg: "Server Error" });
  }
};

export const removePushToken = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    const userId = req.userId;

    if (!userId) {
      res.status(401).json({ success: false, msg: "Authentication required" });
      return;
    }

    const { pushToken } = req.body ?? {};

    if (!isExpoPushToken(pushToken)) {
      res.status(400).json({ success: false, msg: "Push token is required" });
      return;
    }

    await User.updateOne({ _id: userId }, { $pull: { pushTokens: pushToken } });

    res.json({ success: true, msg: "Push token removed" });
  } catch (error) {
    logger.error("Failed to remove push token:", error);
    res.status(500).json({ success: false, msg: "Server Error" });
  }
};

export const getPreferences = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    const user = await User.findById(req.userId)
      .select("notificationPrefs")
      .lean();

    if (!user) {
      res.status(404).json({ success: false, msg: "User not found" });
      return;
    }

    res.json({ success: true, data: resolvePrefs((user as any).notificationPrefs) });
  } catch (error) {
    logger.error("Failed to read notification preferences:", error);
    res.status(500).json({ success: false, msg: "Server Error" });
  }
};

const PREF_KEYS = Object.keys(DEFAULT_PREFS) as (keyof NotificationPrefs)[];

export const updatePreferences = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    const body = req.body ?? {};
    const $set: Record<string, boolean> = {};

    for (const key of PREF_KEYS) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "boolean") {
        res.status(400).json({ success: false, msg: `"${key}" must be true or false` });
        return;
      }
      $set[`notificationPrefs.${key}`] = body[key];
    }

    if (Object.keys($set).length === 0) {
      res.status(400).json({ success: false, msg: "No preferences given" });
      return;
    }

    // first write: start from the defaults so the subdocument is complete
    const current = await User.findById(req.userId).select("notificationPrefs").lean();
    if (!current) {
      res.status(404).json({ success: false, msg: "User not found" });
      return;
    }
    if (!(current as any).notificationPrefs) {
      await User.updateOne(
        { _id: req.userId },
        { $set: { notificationPrefs: { ...DEFAULT_PREFS } } }
      );
    }

    const user = await User.findByIdAndUpdate(req.userId, { $set }, { returnDocument: "after" })
      .select("notificationPrefs")
      .lean();

    res.json({ success: true, data: resolvePrefs((user as any)?.notificationPrefs) });
  } catch (error) {
    logger.error("Failed to update notification preferences:", error);
    res.status(500).json({ success: false, msg: "Server Error" });
  }
};
