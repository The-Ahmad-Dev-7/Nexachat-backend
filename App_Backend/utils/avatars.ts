import { randomInt } from "node:crypto";

/*
 * Default profile pictures.
 *
 * The images themselves are bundled in the app (assets/images/Image1-4);
 * the server only stores which one an account got, as a stable id. One
 * is picked at random (uniformly, crypto RNG) when an account is
 * created, and never again: logins, refreshes and profile edits leave
 * it alone. A custom photo (`avatar`) is shown instead when present;
 * removing it brings this one back.
 *
 * To add a picture: add its id here and its image to the app's
 * constants/avatars.ts.
 */

export const DEFAULT_AVATAR_IDS = ["avatar_1", "avatar_2", "avatar_3", "avatar_4"] as const;
export type DefaultAvatarId = (typeof DEFAULT_AVATAR_IDS)[number];

export const pickDefaultAvatarId = (): DefaultAvatarId =>
  DEFAULT_AVATAR_IDS[randomInt(0, DEFAULT_AVATAR_IDS.length)]!;

export const isDefaultAvatarId = (v: unknown): v is DefaultAvatarId =>
  typeof v === "string" && (DEFAULT_AVATAR_IDS as readonly string[]).includes(v);
