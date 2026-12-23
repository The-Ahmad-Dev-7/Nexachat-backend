import type { Request, Response } from "express";
import { OAuth2Client } from "google-auth-library";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import User from "../utils/models/User.js";
import { buildAuthSession } from "../utils/token.js";

const googleClient = new OAuth2Client();
const getAudiences = (): string[] =>
  [process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_ANDROID_CLIENT_ID, process.env.GOOGLE_IOS_CLIENT_ID]
    .map((id) => id?.trim())
    .filter((id): id is string => Boolean(id));

export const googleAuth = async (request: Request, response: Response): Promise<void> => {
  const idToken = (request.body as { idToken?: unknown } | undefined)?.idToken;
  if (typeof idToken !== "string" || !idToken.trim()) {
    response.status(400).json({ success: false, msg: "Google ID token is required" });
    return;
  }
  const audiences = getAudiences();
  if (audiences.length === 0) {
    response.status(501).json({ success: false, msg: "Google sign-in is not configured on the server" });
    return;
  }

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken, audience: audiences });
    payload = ticket.getPayload();
  } catch {
    response.status(401).json({ success: false, msg: "Google sign-in could not be verified" });
    return;
  }
  if (!payload?.sub || !payload.email || !payload.email_verified ||
      (payload.azp && !audiences.includes(payload.azp))) {
    response.status(401).json({ success: false, msg: "Google account or client could not be verified" });
    return;
  }

  const email = payload.email.trim().toLowerCase();
  try {
    // Google subject is stable; do not automatically link an existing password
    // account based solely on an email claim.
    let account = await User.findOne({ googleSubject: payload.sub });
    if (!account) {
      if (await User.findOne({ email })) {
        response.status(409).json({ success: false, msg: "Use your existing password sign-in. Google account linking is not enabled." });
        return;
      }
      const unusablePassword = await bcrypt.hash(randomBytes(32).toString("hex"), 12);
      try {
        account = await User.create({
          email, name: payload.name || email.split("@")[0] || email,
          avatar: payload.picture ?? "", password: unusablePassword,
          googleSubject: payload.sub,
        });
      } catch (error) {
        if (typeof error !== "object" || error === null || !("code" in error) || error.code !== 11000) throw error;
        account = await User.findOne({ googleSubject: payload.sub });
        if (!account) {
          response.status(409).json({ success: false, msg: "Account already exists. Use your existing sign-in." });
          return;
        }
      }
    }
    response.status(200).json(buildAuthSession(account));
  } catch {
    console.error("Google account lookup or creation failed");
    response.status(500).json({ success: false, msg: "Server error" });
  }
};
