/*
 * ============================================================
 * Unread counts + online presence contract
 * ============================================================
 *   - unread counts are per user, exclude your own messages
 *   - "unreadUpdate" is pushed live; "markRead" clears it
 *   - only members can mark a conversation read
 *   - lastMessage carries the sender's name (group previews)
 *   - presence: getPresence snapshot + live "presence" events,
 *     correct with several devices, disconnects and reconnects
 * ============================================================
 */

import assert from "node:assert/strict";
import axios from "axios";
import { io, Socket as ClientSocket } from "socket.io-client";

import { bootServer, stopTestDb, usingAtlasFallback } from "./setup.js";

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

/** Resolves with the first event payload that satisfies `match`. */
const waitFor = <T>(
  socket: ClientSocket,
  event: string,
  match: (payload: T) => boolean = () => true,
  ms = 5_000
): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timed out waiting for "${event}"`));
    }, ms);
    const handler = (payload: T) => {
      if (match(payload)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(payload);
      }
    };
    socket.on(event, handler);
  });

/** Asserts no matching event arrives within `ms`. */
const expectSilence = async (
  socket: ClientSocket,
  event: string,
  match: (payload: any) => boolean,
  ms = 1_000
): Promise<void> => {
  let seen = false;
  const handler = (payload: any) => {
    if (match(payload)) seen = true;
  };
  socket.on(event, handler);
  await new Promise((r) => setTimeout(r, ms));
  socket.off(event, handler);
  assert.equal(seen, false, `unexpected "${event}" event`);
};

type Conv = {
  _id: string;
  unreadCount: number;
  lastMessage?: { senderId?: { name?: string } };
};

const getConversations = async (socket: ClientSocket): Promise<Conv[]> => {
  const reply = waitFor<{ success: boolean; data: Conv[] }>(socket, "getconversation");
  socket.emit("getconversation");
  const res = await reply;
  assert.equal(res.success, true);
  return res.data;
};

const unreadOf = async (socket: ClientSocket, id: string): Promise<number> => {
  const found = (await getConversations(socket)).find((c) => c._id === id);
  assert.ok(found, "conversation missing from list");
  return found.unreadCount;
};

const main = async (): Promise<void> => {
  const origin = await bootServer();

  const register = async (name: string, email: string) =>
    (
      await axios.post(`${origin}/auth/register`, {
        name,
        email,
        password: "secret123",
        avatar: "",
      })
    ).data as { token: string; user: { id: string } };

  const alice = await register("Alice", "alice@unread.test");
  const bob = await register("Bob", "bob@unread.test");
  const carol = await register("Carol", "carol@unread.test");

  // --- create conversations BEFORE bob connects (he joins rooms on connect)
  const aliceSocket = await connect(origin, alice.token);
  const created = async (data: object): Promise<string> => {
    const reply = waitFor<{ success: boolean; data: { _id: string } }>(
      aliceSocket,
      "newConversation",
      (p) => p.success === true
    );
    aliceSocket.emit("newConversation", data);
    return (await reply).data._id;
  };
  const direct = await created({
    type: "direct",
    participants: [alice.user.id, bob.user.id],
  });
  const group = await created({
    type: "group",
    name: "Crew",
    participants: [alice.user.id, bob.user.id, carol.user.id],
  });

  const bobSocket = await connect(origin, bob.token);
  const carolSocket = await connect(origin, carol.token);

  // ---------------- UNREAD ----------------
  assert.equal(await unreadOf(bobSocket, direct), 0, "fresh conversation starts at 0");

  const send = (socket: ClientSocket, conversationId: string, extra: object = {}) =>
    socket.emit("newMessage", { conversationId, content: "hi", ...extra });

  const first = waitFor<{ conversationId: string; unreadCount: number }>(
    bobSocket,
    "unreadUpdate",
    (p) => p.conversationId === direct && p.unreadCount === 1
  );
  send(aliceSocket, direct);
  await first;

  const second = waitFor<{ unreadCount: number }>(
    bobSocket,
    "unreadUpdate",
    (p) => p.unreadCount === 2
  );
  send(aliceSocket, direct, { content: "", attachment: "https://x/y.jpg", attachmentType: "image" });
  await second;

  assert.equal(await unreadOf(bobSocket, direct), 2, "bob sees 2 unread");
  assert.equal(await unreadOf(aliceSocket, direct), 0, "sender never has unread for own messages");
  assert.equal(await unreadOf(carolSocket, group), 0, "other conversations unaffected");

  const list = await getConversations(bobSocket);
  assert.equal(
    list.find((c) => c._id === direct)?.lastMessage?.senderId?.name,
    "Alice",
    "lastMessage exposes the sender name for group previews"
  );
  assert.equal(
    (list[0] as any).readState,
    undefined,
    "readState must not leak to clients"
  );

  // a non-member cannot clear someone else's unread (carol is not in `direct`)
  carolSocket.emit("markRead", { conversationId: direct });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await unreadOf(bobSocket, direct), 2, "non-member markRead is ignored");

  // markRead clears it and tells ALL of bob's devices
  const bobPhone = await connect(origin, bob.token);
  const clearedOnPhone = waitFor<{ conversationId: string; unreadCount: number }>(
    bobPhone,
    "unreadUpdate",
    (p) => p.conversationId === direct && p.unreadCount === 0
  );
  bobSocket.emit("markRead", { conversationId: direct });
  await clearedOnPhone;
  assert.equal(await unreadOf(bobSocket, direct), 0, "cleared after markRead");

  // group: counts per user
  const carolGroup = waitFor<{ conversationId: string; unreadCount: number }>(
    carolSocket,
    "unreadUpdate",
    (p) => p.conversationId === group && p.unreadCount === 1
  );
  send(bobSocket, group);
  await carolGroup;
  assert.equal(await unreadOf(aliceSocket, group), 1);
  assert.equal(await unreadOf(bobSocket, group), 0, "bob sent it");
  bobPhone.close();

  // ---------------- PRESENCE ----------------
  const snapshot = waitFor<{ success: boolean; data: string[] }>(bobSocket, "getPresence");
  bobSocket.emit("getPresence");
  const online = (await snapshot).data;
  assert.ok(online.includes(alice.user.id), "alice is online in bob's snapshot");
  assert.ok(online.includes(carol.user.id), "carol is online in bob's snapshot");
  assert.ok(!online.includes(bob.user.id), "snapshot never lists yourself");

  // explicit id list (New Chat contacts): works for users you share no chat with
  const dave = await register("Dave", "dave@unread.test");
  const daveSocket = await connect(origin, dave.token);
  const listed = waitFor<{ data: string[]; checked: string[] }>(bobSocket, "getPresence");
  bobSocket.emit("getPresence", { userIds: [dave.user.id, "not-an-id"] });
  const listedRes = await listed;
  assert.deepEqual(listedRes.data, [dave.user.id], "listed user is online");
  assert.deepEqual(listedRes.checked, [dave.user.id], "invalid ids are ignored");
  daveSocket.close();

  // second device for alice, then close the first: she is STILL online
  const aliceTablet = await connect(origin, alice.token);
  aliceSocket.close();
  await expectSilence(
    bobSocket,
    "presence",
    (p) => p.userId === alice.user.id && p.online === false
  );

  // last device closes: offline is broadcast
  const offline = waitFor<{ userId: string; online: boolean }>(
    bobSocket,
    "presence",
    (p) => p.userId === alice.user.id && p.online === false
  );
  aliceTablet.close();
  await offline;

  const snapshot2 = waitFor<{ data: string[] }>(bobSocket, "getPresence");
  bobSocket.emit("getPresence");
  assert.ok(!(await snapshot2).data.includes(alice.user.id), "alice offline in snapshot");

  // reconnect: online is broadcast again
  const backOnline = waitFor<{ userId: string; online: boolean }>(
    bobSocket,
    "presence",
    (p) => p.userId === alice.user.id && p.online === true
  );
  const aliceAgain = await connect(origin, alice.token);
  await backOnline;

  aliceAgain.close();
  bobSocket.close();
  carolSocket.close();
  // let the server finish its disconnect handlers before the DB is torn down
  await new Promise((r) => setTimeout(r, 600));
  console.log("[test] unread + presence contract PASSED ✔");
};

const run = async (): Promise<void> => {
  let exitCode = 0;
  try {
    await main();
  } catch (error) {
    console.error("[test] FAILED:", error);
    exitCode = 1;
  } finally {
    try {
      await stopTestDb();
    } catch (error) {
      console.warn("[test] cleanup issue:", error);
    }
    console.log(
      `[test] database mode: ${usingAtlasFallback() ? "Atlas throwaway DB" : "in-memory mongod"}`
    );
    process.exit(exitCode);
  }
};

void run();
