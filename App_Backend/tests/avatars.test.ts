/*
 * ============================================================
 * Default avatar contract (Phase 20)
 * ============================================================
 * Real server, real sockets, real database (in-memory mongod).
 *   - registration assigns one of avatar_1..4, stored in MongoDB,
 *     returned in the session and inside the access token
 *   - it never changes: login, token refresh, a repeated registration,
 *     concurrent duplicate registrations, profile edits
 *   - the pick is uniform random (not sequential, not always the first)
 *   - other users see it: contacts, conversation participants, message
 *     senders
 *   - custom photo overrides; removing it keeps the assigned id
 *   - profile update replies never contain the password hash
 *   - an old account without an id works (null, no crash)
 * ============================================================
 */

import assert from "node:assert/strict";
import axios from "axios";
import jwt from "jsonwebtoken";
import { io, Socket as ClientSocket } from "socket.io-client";

import { bootServer, stopTestDb, usingAtlasFallback } from "./setup.js";

const jwtDecode = <T>(t: string) => jwt.decode(t) as T;

const IDS = ["avatar_1", "avatar_2", "avatar_3", "avatar_4"];

const connect = (url: string, token: string): Promise<ClientSocket> =>
  new Promise((resolve, reject) => {
    const socket = io(url, {
      auth: { token },
      transports: ["websocket"],
      reconnection: false,
      timeout: 5_000,
    });
    socket.on("connect", () => resolve(socket));
    socket.on("connect_error", (e) => reject(new Error(e.message)));
  });

const waitFor = <T = any>(socket: ClientSocket, event: string, ms = 5_000): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for "${event}"`)), ms);
    socket.once(event, (p: T) => {
      clearTimeout(timer);
      resolve(p);
    });
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const check = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

const main = async (): Promise<void> => {
  const origin = await bootServer();
  const User = (await import("../utils/models/User.js")).default;
  const { pickDefaultAvatarId } = await import("../utils/avatars.js");

  const http = axios.create({ baseURL: origin, validateStatus: () => true });
  const register = (name: string, email: string) =>
    http.post("/auth/register", { name, email, password: "secret123", avatar: "" });

  const accounts: { email: string; id: string; avatarId: string; token: string; refresh: string }[] = [];

  await check("registration assigns one of the four ids, saved in MongoDB, in the session and token", async () => {
    for (let i = 0; i < 12; i++) {
      const email = `user${i}@avatars.test`;
      const res = await register(`User ${i}`, email);
      assert.equal(res.status, 201, JSON.stringify(res.data));
      const avatarId = res.data.user.defaultAvatarId;
      assert.ok(IDS.includes(avatarId), `got ${avatarId}`);
      const decoded = jwtDecode<any>(res.data.token);
      assert.equal(decoded.user.defaultAvatarId, avatarId);
      const stored = await User.findOne({ email }).lean();
      assert.equal(stored?.defaultAvatarId, avatarId);
      assert.equal(stored?.avatar, "", "no custom photo, no uploaded copy of the default");
      accounts.push({ email, id: res.data.user.id, avatarId, token: res.data.token, refresh: res.data.refreshToken });
    }
  });

  await check("the pick is uniform random: every id appears, none dominates, not a fixed sequence", async () => {
    const counts: Record<string, number> = {};
    const seq: string[] = [];
    for (let i = 0; i < 8_000; i++) {
      const id = pickDefaultAvatarId();
      counts[id] = (counts[id] ?? 0) + 1;
      if (i < 40) seq.push(id);
    }
    for (const id of IDS) {
      // expected 2000 each; +-8% is > 6 standard deviations
      assert.ok(counts[id]! > 1840 && counts[id]! < 2160, `${id}: ${counts[id]}`);
    }
    const cyclic = seq.every((id, i) => id === IDS[i % 4]);
    assert.equal(cyclic, false, "not assigned in order");
    assert.ok(new Set(seq.slice(0, 40)).size > 1, "not always the same one");
  });

  const a = accounts[0]!;
  const b = accounts[1]!;

  await check("login and token refresh return the same id", async () => {
    const login = await http.post("/auth/login", { email: a.email, password: "secret123" });
    assert.equal(login.status, 200);
    assert.equal(login.data.user.defaultAvatarId, a.avatarId);
    const refreshed = await http.post("/auth/refresh", { refreshToken: a.refresh });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
    assert.equal(jwtDecode<any>(refreshed.data.token).user.defaultAvatarId, a.avatarId);
  });

  await check("registering again (retry / duplicate) never changes the assigned id", async () => {
    const again = await register("User 0", a.email);
    assert.equal(again.status, 409);
    const both = await Promise.all([register("Twin", "twin@avatars.test"), register("Twin", "twin@avatars.test")]);
    const statuses = both.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 409], "exactly one account is created");
    const winner = both.find((r) => r.status === 201)!;
    const stored = await User.findOne({ email: "twin@avatars.test" }).lean();
    assert.equal(stored?.defaultAvatarId, winner.data.user.defaultAvatarId);
    assert.equal((await User.findOne({ email: a.email }).lean())?.defaultAvatarId, a.avatarId);
  });

  const aSocket = await connect(origin, a.token);
  let bSocket = await connect(origin, b.token);

  await check("other users see it: contacts, conversation participants, message sender", async () => {
    const contactsReply = waitFor<any>(bSocket, "getcontacts");
    bSocket.emit("getcontacts");
    const contacts = (await contactsReply).data as any[];
    assert.equal(contacts.find((c) => c.id === a.id)?.defaultAvatarId, a.avatarId);
    assert.equal(JSON.stringify(contacts).includes("password"), false);

    const created = waitFor<any>(aSocket, "newConversation");
    aSocket.emit("newConversation", { type: "direct", participants: [b.id] });
    const conv = (await created).data;
    const pa = conv.participants.find((p: any) => String(p._id) === a.id);
    const pb = conv.participants.find((p: any) => String(p._id) === b.id);
    assert.equal(pa.defaultAvatarId, a.avatarId);
    assert.equal(pb.defaultAvatarId, b.avatarId);

    // rooms are joined on connect
    bSocket.disconnect();
    bSocket = await connect(origin, b.token);
    const live = waitFor<any>(bSocket, "newMessage");
    const res = await aSocket.timeout(5_000).emitWithAck("newMessage", {
      conversationId: String(conv._id),
      content: "hi",
    });
    assert.equal(res.success, true);
    assert.equal(res.data.sender.defaultAvatarId, a.avatarId);
    assert.equal((await live).data.sender.defaultAvatarId, a.avatarId);

    const history = waitFor<any>(bSocket, "getMessages");
    bSocket.emit("getMessages", { conversationId: String(conv._id) });
    const msgs = (await history).data as any[];
    assert.equal(msgs[0].sender.defaultAvatarId, a.avatarId);
  });

  const PHOTO = "https://res.cloudinary.com/demo/image/upload/v1/profiles/me.jpg";

  await check("a custom photo overrides; removing it restores the same assigned id", async () => {
    const updated = waitFor<any>(aSocket, "UpdatedProfile");
    aSocket.emit("Update Profile", { avatar: PHOTO });
    const res = await updated;
    assert.equal(res.success, true, res.msg);
    assert.equal(res.user.avatar, PHOTO);
    assert.equal(res.user.defaultAvatarId, a.avatarId);
    assert.equal(res.user.password, undefined, "never the password hash");
    assert.equal(jwtDecode<any>(res.data.token).user.avatar, PHOTO);

    const removed = waitFor<any>(aSocket, "UpdatedProfile");
    aSocket.emit("Update Profile", { removeAvatar: true });
    const res2 = await removed;
    assert.equal(res2.success, true);
    assert.equal(res2.user.avatar, "");
    assert.equal(res2.user.defaultAvatarId, a.avatarId, "not re-picked");
    const token = jwtDecode<any>(res2.data.token);
    assert.equal(token.user.avatar, "");
    assert.equal(token.user.defaultAvatarId, a.avatarId);

    const renamed = waitFor<any>(aSocket, "UpdatedProfile");
    aSocket.emit("Update Profile", { name: "Renamed" });
    assert.equal((await renamed).user.defaultAvatarId, a.avatarId);
  });

  await check("an account from before this feature (no id) still logs in, with null", async () => {
    const bcrypt = (await import("bcryptjs")).default;
    await User.collection.insertOne({
      email: "legacy@avatars.test",
      name: "Legacy",
      password: await bcrypt.hash("secret123", 4),
      avatar: "",
      created: new Date(),
    });
    const login = await http.post("/auth/login", { email: "legacy@avatars.test", password: "secret123" });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    assert.equal(login.data.user.defaultAvatarId, null);
    assert.equal(jwtDecode<any>(login.data.token).user.defaultAvatarId, null);
  });

  aSocket.disconnect();
  bSocket.disconnect();
  await sleep(400);
};

main()
  .then(() => {
    console.log(`[test] default avatars: ${passed} checks PASSED ✔`);
    return 0;
  })
  .catch((error) => {
    console.error(`[test] FAILED after ${passed} checks:`, error);
    return 1;
  })
  .then(async (exitCode) => {
    try {
      await stopTestDb();
    } catch (error) {
      console.warn("[test] cleanup issue:", error);
    }
    console.log(
      `[test] database mode: ${usingAtlasFallback() ? "Atlas throwaway DB" : "in-memory mongod"}`
    );
    process.exit(exitCode);
  });
