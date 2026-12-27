/*
 * OPTIONAL one-time backfill: give accounts created before default
 * avatars existed a random default picture.
 *
 *   NOT run automatically and NOT run on production without the owner's
 *   approval. Without it those accounts simply show Avatar.png.
 *
 * Safe by construction:
 *   - dry run unless --apply is passed (prints what would change)
 *   - only touches users that have NO defaultAvatarId; the update itself
 *     is conditional on that, so a re-run or a concurrent sign-up never
 *     overwrites an assigned picture
 *   - never touches `avatar` (custom photos stay as they are) or any
 *     other field
 *
 * Usage (with Mongo_Uri in the environment):
 *   npx tsx scripts/backfill-default-avatars.ts          # dry run
 *   npx tsx scripts/backfill-default-avatars.ts --apply  # write
 */
import mongoose from "mongoose";

import User from "../utils/models/User.js";
import { pickDefaultAvatarId } from "../utils/avatars.js";

const apply = process.argv.includes("--apply");

const main = async () => {
  const uri = process.env.Mongo_Uri?.trim();
  if (!uri) throw new Error("Mongo_Uri is not set");
  await mongoose.connect(uri);

  const missing = await User.find({ defaultAvatarId: { $exists: false } })
    .select("_id")
    .lean();
  console.log(`${missing.length} account(s) without a default avatar.`);

  if (!apply) {
    console.log("Dry run: nothing written. Pass --apply to assign.");
    return;
  }

  let changed = 0;
  for (const u of missing) {
    const res = await User.updateOne(
      { _id: u._id, defaultAvatarId: { $exists: false } },
      { $set: { defaultAvatarId: pickDefaultAvatarId() } }
    );
    changed += res.modifiedCount;
  }
  console.log(`Assigned a default avatar to ${changed} account(s).`);
};

main()
  .catch((e) => {
    console.error("Backfill failed:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
