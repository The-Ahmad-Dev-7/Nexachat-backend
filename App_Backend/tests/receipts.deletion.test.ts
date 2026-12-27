/*
 * ============================================================
 * Receipts, deletion and push-payload contract
 * ============================================================
 * Real server, real sockets, real database (in-memory mongod).
 *   - send: ack after persistence, status "sent", idempotent by
 *     clientMessageId, recipients frozen server-side
 *   - delivered: only by a recipient device ack; duplicate, foreign
 *     and self acks change nothing; offline catch-up via message:sync
 *   - read: markRead -> "read" (implies delivered); group = all
 *   - delete for me / for everyone (ownership, membership, idempotent,
 *     live broadcast, placeholder, unread + preview correct)
 *   - delete chat: per-user boundary, other side untouched, reopening
 *     is empty, new messages bring it back
 *   - push payloads (via an injected transport — this proves what we
 *     hand to the push service, NOT device delivery)
 * ============================================================
 */

import assert from "node:assert/strict";
import axios, { type AxiosInstance } from "axios";
import { io, Socket as ClientSocket } from "socket.io-client";

import { bootServer, stopTestDb, usingAtlasFallback } from "./setup.js";
import type { PushMessage } from "../services/push.js";

const PLACEHOLDER = "This message was deleted.";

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

const waitFor = <T = any>(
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

const expectSilence = async (
  socket: ClientSocket,
  event: string,
  match: (payload: any) => boolean,
  ms = 800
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const until = async (check: () => boolean, ms = 3_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await sleep(25);
  }
};

const ack = (socket: ClientSocket, event: string, data: object): Promise<any> =>
  socket.timeout(5_000).emitWithAck(event, data);

/** a status update for `messageId` with `status` */
const statusIs =
  (messageId: string, status: string) =>
  (p: { updates: { messageId: string; status: string }[] }) =>
    p.updates.some((u) => u.messageId === messageId && u.status === status);

const getMessages = async (socket: ClientSocket, conversationId: string) => {
  const reply = waitFor<any>(socket, "getMessages", (p) => !p.success || p.conversationId === conversationId);
  socket.emit("getMessages", { conversationId });
  const res = await reply;
  assert.equal(res.success, true, res.msg);
  return res.data as any[];
};

const getConversations = async (socket: ClientSocket) => {
  const reply = waitFor<any>(socket, "getconversation");
  socket.emit("getconversation");
  const res = await reply;
  assert.equal(res.success, true);
  return res.data as any[];
};

let passed = 0;
const check = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

const main = async (): Promise<void> => {
  const origin = await bootServer();
  // after boot: the module reads the server env on import
  const { setPushTransport } = await import("../services/push.js");

  const pushes: PushMessage[] = [];
  let ticketError: string | null = null;
  setPushTransport(async (messages) => {
    pushes.push(...messages);
    return messages.map(() =>
      ticketError
        ? { status: "error" as const, details: { error: ticketError } }
        : { status: "ok" as const, id: "ticket" }
    );
  });

  const register = async (name: string, email: string) =>
    (
      await axios.post(`${origin}/auth/register`, {
        name,
        email,
        password: "secret123",
        avatar: "",
      })
    ).data as { token: string; user: { id: string } };

  const alice = await register("Alice", "alice@receipts.test");
  const bob = await register("Bob", "bob@receipts.test");
  const carol = await register("Carol", "carol@receipts.test");
  const dave = await register("Dave", "dave@receipts.test");

  const api = (token: string): AxiosInstance =>
    axios.create({
      baseURL: origin,
      headers: { Authorization: `Bearer ${token}` },
      validateStatus: () => true,
    });
  const aliceApi = api(alice.token);
  const bobApi = api(bob.token);
  const carolApi = api(carol.token);
  const daveApi = api(dave.token);

  const aliceSocket = await connect(origin, alice.token);

  const create = async (socket: ClientSocket, data: object): Promise<any> => {
    const reply = waitFor<any>(socket, "newConversation");
    socket.emit("newConversation", data);
    const res = await reply;
    assert.equal(res.success, true, res.msg);
    return res.data;
  };

  const direct = String(
    (await create(aliceSocket, { type: "direct", participants: [bob.user.id] }))._id
  );
  const group = String(
    (
      await create(aliceSocket, {
        type: "group",
        name: "Project Team",
        participants: [bob.user.id, carol.user.id],
      })
    )._id
  );

  // Bob and Carol register push tokens while still offline
  const BOB_TOKEN = "ExponentPushToken[bob-device-1]";
  const CAROL_TOKEN = "ExponentPushToken[carol-device-1]";
  assert.equal((await bobApi.post("/api/notifications/push-token", { pushToken: BOB_TOKEN })).status, 200);
  assert.equal((await carolApi.post("/api/notifications/push-token", { pushToken: CAROL_TOKEN })).status, 200);

  let m1 = "";

  await check("A: offline recipient — send is acked as 'sent' after persistence", async () => {
    const res = await ack(aliceSocket, "newMessage", {
      conversationId: direct,
      content: "hello bob",
      clientMessageId: "cid-alice-0001",
    });
    assert.equal(res.success, true, res.msg);
    assert.equal(res.data.status, "sent");
    assert.equal(res.data.clientMessageId, "cid-alice-0001");
    assert.equal(res.data.deleted, false);
    m1 = String(res.data._id);
  });

  await check("idempotent: a retry with the same clientMessageId never duplicates", async () => {
    await until(() => pushes.length >= 1); // the first send's push is async
    const pushesBefore = pushes.length;
    const res = await ack(aliceSocket, "newMessage", {
      conversationId: direct,
      content: "hello bob",
      clientMessageId: "cid-alice-0001",
    });
    assert.equal(res.success, true);
    assert.equal(res.duplicate, true);
    assert.equal(String(res.data._id), m1);
    const all = await getMessages(aliceSocket, direct);
    assert.equal(all.length, 1);
    await sleep(200);
    assert.equal(pushes.length, pushesBefore, "a retry must not push again");
  });

  await check("push: one notification to the recipient, WhatsApp-style, no sender push", async () => {
    await until(() => pushes.length >= 1);
    const toBob = pushes.filter((p) => p.to === BOB_TOKEN);
    assert.equal(toBob.length, 1);
    assert.equal(toBob[0]!.title, "Alice");
    assert.equal(toBob[0]!.body, "hello bob");
    assert.deepEqual(toBob[0]!.data, { type: "message", conversationId: direct, messageId: m1 });
    assert.equal(toBob[0]!.channelId, "messages");
    assert.equal(pushes.length, 1, "only Bob is a recipient");
  });

  await check("invalid clientMessageId is rejected on the ack", async () => {
    const res = await ack(aliceSocket, "newMessage", {
      conversationId: direct,
      content: "x",
      clientMessageId: "bad id!",
    });
    assert.equal(res.success, false);
  });

  // ---- Bob comes online
  const bobSocket = await connect(origin, bob.token);

  await check("sync on reconnect returns what Bob's devices never acknowledged", async () => {
    const res = await ack(bobSocket, "message:sync", {});
    assert.equal(res.success, true);
    assert.deepEqual(res.data.map((m: any) => String(m._id)), [m1]);
    // recipients never learn the sender's client id or status
    assert.equal(res.data[0].clientMessageId, undefined);
    assert.equal(res.data[0].status, undefined);
  });

  await check("delivered only after the recipient device acks -> sender sees 'delivered'", async () => {
    const statusEvt = waitFor(aliceSocket, "message:status", statusIs(m1, "delivered"));
    const res = await ack(bobSocket, "message:delivered", { ids: [m1] });
    assert.deepEqual(res, { success: true, count: 1 });
    await statusEvt;
    const [mine] = await getMessages(aliceSocket, direct);
    assert.equal(mine.status, "delivered");
  });

  await check("duplicate, foreign, outsider and self acks change nothing", async () => {
    assert.equal((await ack(bobSocket, "message:delivered", { ids: [m1] })).count, 0);
    const carolSocket = await connect(origin, carol.token);
    const daveSocket = await connect(origin, dave.token);
    assert.equal((await ack(carolSocket, "message:delivered", { ids: [m1] })).count, 0);
    assert.equal((await ack(daveSocket, "message:delivered", { ids: [m1, "nope", 42] })).count, 0);
    assert.equal((await ack(aliceSocket, "message:delivered", { ids: [m1] })).count, 0);
    // outsiders cannot mark read either
    daveSocket.emit("markRead", { conversationId: direct });
    carolSocket.emit("markRead", { conversationId: direct });
    await sleep(300);
    const [mine] = await getMessages(aliceSocket, direct);
    assert.equal(mine.status, "delivered");
    carolSocket.disconnect();
    daveSocket.disconnect();
    const again = await ack(bobSocket, "message:sync", {});
    assert.equal(again.data.length, 0, "nothing left to sync");
  });

  let m2 = "";

  await check("B: online recipient gets it live; markRead -> 'read' (implies delivered)", async () => {
    const live = waitFor<any>(bobSocket, "newMessage", (p) => p.data?.content === "second");
    const res = await ack(aliceSocket, "newMessage", {
      conversationId: direct,
      content: "second",
      clientMessageId: "cid-alice-0002",
    });
    m2 = String(res.data._id);
    const got = await live;
    assert.equal(got.data.clientMessageId, undefined);
    assert.equal(got.data.status, undefined);

    const read = waitFor(aliceSocket, "message:status", statusIs(m2, "read"));
    bobSocket.emit("markRead", { conversationId: direct });
    await read;
    const mine = await getMessages(aliceSocket, direct);
    assert.deepEqual(mine.map((m) => m.status), ["read", "read"]);
    // receipts never leak to clients
    assert.equal(mine[0].readBy, undefined);
    assert.equal(mine[0].recipients, undefined);
  });

  await check("ticks only on own messages: Bob's view of Alice's messages has no status", async () => {
    const theirs = await getMessages(bobSocket, direct);
    assert.ok(theirs.every((m) => m.status === undefined));
  });

  const carolSocket = await connect(origin, carol.token);

  await check("group: delivered/read only when ALL recipients did", async () => {
    const res = await ack(aliceSocket, "newMessage", {
      conversationId: group,
      content: "Are we meeting today?",
      clientMessageId: "cid-alice-0003",
    });
    const g1 = String(res.data._id);

    const afterBob = waitFor(aliceSocket, "message:status", statusIs(g1, "sent"));
    await ack(bobSocket, "message:delivered", { ids: [g1] });
    await afterBob;

    const afterCarol = waitFor(aliceSocket, "message:status", statusIs(g1, "delivered"));
    await ack(carolSocket, "message:delivered", { ids: [g1] });
    await afterCarol;

    const bobRead = waitFor(aliceSocket, "message:status", statusIs(g1, "delivered"));
    bobSocket.emit("markRead", { conversationId: group });
    await bobRead;

    const allRead = waitFor(aliceSocket, "message:status", statusIs(g1, "read"));
    carolSocket.emit("markRead", { conversationId: group });
    await allRead;
  });

  await check("push: group payload names the group and the sender", async () => {
    await until(() => pushes.some((p) => p.to === CAROL_TOKEN));
    const toCarol = pushes.filter((p) => p.to === CAROL_TOKEN);
    assert.equal(toCarol.length, 1);
    assert.equal(toCarol[0]!.title, "Project Team");
    assert.equal(toCarol[0]!.body, "Alice: Are we meeting today?");
  });

  await check("preferences: preview off hides the text; settings persist", async () => {
    const put = await bobApi.put("/api/notifications/preferences", { preview: false });
    assert.equal(put.status, 200);
    const got = await bobApi.get("/api/notifications/preferences");
    assert.deepEqual(got.data.data, {
      enabled: true, direct: true, group: true, sound: true, vibrate: true, preview: false,
    });
    assert.equal((await bobApi.put("/api/notifications/preferences", { preview: "no" })).status, 400);

    const before = pushes.length;
    await ack(aliceSocket, "newMessage", {
      conversationId: direct,
      content: "secret plans",
      clientMessageId: "cid-alice-0004",
    });
    await until(() => pushes.length > before);
    const hidden = pushes[pushes.length - 1]!;
    assert.equal(hidden.to, BOB_TOKEN);
    assert.equal(hidden.title, "NexaChat");
    assert.equal(hidden.body, "You received a new message.");
    assert.ok(!JSON.stringify(hidden).includes("secret"), "no content in the payload");
    await bobApi.put("/api/notifications/preferences", { preview: true });
  });

  await check("push: media notifications never carry the media URL", async () => {
    const before = pushes.length;
    await ack(aliceSocket, "newMessage", {
      conversationId: direct,
      attachment: "https://res.cloudinary.com/demo/video/upload/v1/clip.mp4",
      attachmentType: "video",
      clientMessageId: "cid-alice-0005",
    });
    await until(() => pushes.length > before);
    const p = pushes[pushes.length - 1]!;
    assert.equal(p.body, "🎥 Video");
    assert.ok(!JSON.stringify(p).includes("cloudinary"));
  });

  await check("preferences: direct off / sound off pick the right behaviour", async () => {
    await bobApi.put("/api/notifications/preferences", { sound: false });
    let before = pushes.length;
    await ack(aliceSocket, "newMessage", { conversationId: direct, content: "quiet", clientMessageId: "cid-alice-0006" });
    await until(() => pushes.length > before);
    assert.equal(pushes[pushes.length - 1]!.sound, null);
    assert.equal(pushes[pushes.length - 1]!.channelId, "messages_vibrate");

    await bobApi.put("/api/notifications/preferences", { direct: false, sound: true });
    before = pushes.length;
    await ack(aliceSocket, "newMessage", { conversationId: direct, content: "muted", clientMessageId: "cid-alice-0007" });
    await sleep(300);
    assert.equal(pushes.length, before, "direct notifications are off for Bob");
    await bobApi.put("/api/notifications/preferences", { direct: true });
  });

  await check("tokens: one account per device, logout unregisters, dead tokens pruned", async () => {
    assert.equal((await bobApi.post("/api/notifications/push-token", { pushToken: "not-a-token" })).status, 400);

    // Carol signs in on Bob's phone -> the token moves to Carol
    await carolApi.post("/api/notifications/push-token", { pushToken: BOB_TOKEN });
    let before = pushes.length;
    await ack(aliceSocket, "newMessage", { conversationId: direct, content: "for bob", clientMessageId: "cid-alice-0008" });
    await sleep(300);
    assert.equal(pushes.slice(before).filter((p) => p.to === BOB_TOKEN).length, 0);

    // Carol logs out on that phone
    assert.equal((await carolApi.delete("/api/notifications/push-token", { data: { pushToken: BOB_TOKEN } })).status, 200);

    // Bob back on his phone; the push service then reports it unregistered
    await bobApi.post("/api/notifications/push-token", { pushToken: BOB_TOKEN });
    ticketError = "DeviceNotRegistered";
    before = pushes.length;
    await ack(aliceSocket, "newMessage", { conversationId: direct, content: "one", clientMessageId: "cid-alice-0009" });
    await until(() => pushes.length > before);
    ticketError = null;
    await sleep(200);
    before = pushes.length;
    await ack(aliceSocket, "newMessage", { conversationId: direct, content: "two", clientMessageId: "cid-alice-0010" });
    await sleep(300);
    assert.equal(pushes.length, before, "pruned token is not used again");
  });

  // Bob reads everything so far
  bobSocket.emit("markRead", { conversationId: direct });
  await sleep(300);

  let bobOwn = "";

  await check("delete for me: only the requester loses it", async () => {
    const res = await ack(bobSocket, "newMessage", { conversationId: direct, content: "bob-1", clientMessageId: "cid-bob-000001" });
    bobOwn = String(res.data._id);

    const own = waitFor<any>(bobSocket, "messageDeleted", (p) => p.messageId === m1 && p.scope === "me");
    const del = await bobApi.delete(`/api/messages/${m1}?scope=me`);
    assert.equal(del.status, 200);
    await own;
    const again = await bobApi.delete(`/api/messages/${m1}?scope=me`);
    assert.equal(again.status, 200, "idempotent");

    assert.ok(!(await getMessages(bobSocket, direct)).some((m) => String(m._id) === m1));
    assert.ok((await getMessages(aliceSocket, direct)).some((m) => String(m._id) === m1));
  });

  await check("unauthorised deletes are rejected", async () => {
    assert.equal((await bobApi.delete(`/api/messages/${m2}?scope=everyone`)).status, 403);
    assert.equal((await daveApi.delete(`/api/messages/${m2}?scope=me`)).status, 404);
    assert.equal((await daveApi.delete(`/api/messages/${m2}`)).status, 404);
    assert.equal((await aliceApi.delete(`/api/messages/${m2}?scope=all`)).status, 400);
    assert.equal((await aliceApi.delete(`/api/messages/not-an-id`)).status, 400);
    const still = await getMessages(aliceSocket, direct);
    assert.equal(still.find((m) => String(m._id) === m2)?.content, "second");
  });

  await check("delete for everyone: live, placeholder, media gone, unread + preview fixed", async () => {
    const img = await ack(aliceSocket, "newMessage", {
      conversationId: direct,
      attachment: "https://res.cloudinary.com/demo/image/upload/v1/photo.jpg",
      attachmentType: "image",
      clientMessageId: "cid-alice-0011",
    });
    const imgId = String(img.data._id);
    await sleep(200);
    const list = await getConversations(bobSocket);
    assert.equal(list.find((c) => c._id === direct)?.unreadCount, 1);

    const live = waitFor<any>(bobSocket, "messageDeleted", (p) => p.messageId === imgId && p.scope === "everyone");
    const unread = waitFor<any>(bobSocket, "unreadUpdate", (p) => p.conversationId === direct && p.unreadCount === 0);
    const del = await aliceApi.delete(`/api/messages/${imgId}?scope=everyone`);
    assert.equal(del.status, 200);
    await live;
    await unread;
    assert.equal((await aliceApi.delete(`/api/messages/${imgId}?scope=everyone`)).status, 200, "idempotent");

    for (const socket of [bobSocket, aliceSocket]) {
      const shown = (await getMessages(socket, direct)).find((m) => String(m._id) === imgId);
      assert.equal(shown.content, PLACEHOLDER);
      assert.equal(shown.attachment, null);
      assert.equal(shown.attachmentType, null);
      assert.equal(shown.deleted, true);
    }
    const preview = (await getConversations(bobSocket)).find((c) => c._id === direct);
    assert.equal(preview.lastMessage.content, PLACEHOLDER);
    assert.equal(preview.lastMessage.attachment, null);
    assert.equal(preview.unreadCount, 0);
    const sync = await ack(bobSocket, "message:sync", {});
    assert.ok(!sync.data.some((m: any) => String(m._id) === imgId));
  });

  await check("delete for me of the last message: preview falls back to the previous one", async () => {
    const res = await ack(aliceSocket, "newMessage", { conversationId: direct, content: "latest", clientMessageId: "cid-alice-0012" });
    await bobApi.delete(`/api/messages/${res.data._id}?scope=me`);
    const preview = (await getConversations(bobSocket)).find((c) => c._id === direct);
    assert.notEqual(preview.lastMessage.content, "latest");
    assert.equal(preview.unreadCount, 0, "a message deleted for me is not unread");
    const alicePreview = (await getConversations(aliceSocket)).find((c) => c._id === direct);
    assert.equal(alicePreview.lastMessage.content, "latest");
  });

  await check("delete chat: gone for Bob only, persistent, reopen is empty", async () => {
    const aliceCountBefore = (await getMessages(aliceSocket, direct)).length;

    const gone = waitFor<any>(bobSocket, "conversationDeleted", (p) => p.conversationId === direct);
    const del = await bobApi.delete(`/api/conversations/${direct}`);
    assert.equal(del.status, 200);
    await gone;

    assert.ok(!(await getConversations(bobSocket)).some((c) => c._id === direct));
    assert.equal((await getMessages(bobSocket, direct)).length, 0);
    assert.equal((await getMessages(aliceSocket, direct)).length, aliceCountBefore, "Alice keeps her history");
    assert.ok((await getConversations(aliceSocket)).some((c) => c._id === direct));

    // a fresh connection (restart / other device) sees the same
    const bobPhone2 = await connect(origin, bob.token);
    assert.ok(!(await getConversations(bobPhone2)).some((c) => c._id === direct));
    bobPhone2.disconnect();

    // starting a chat with Alice again reuses the record, empty
    const reopened = await create(bobSocket, { type: "direct", participants: [alice.user.id] });
    assert.equal(String(reopened._id), direct, "no duplicate conversation");
    assert.equal(reopened.lastMessage, null);
    assert.equal(reopened.unreadCount, 0);
    assert.equal(reopened.readState, undefined);
    assert.equal(reopened.clearedState, undefined);
  });

  await check("after delete chat: a new message brings it back with only new history", async () => {
    const res = await ack(aliceSocket, "newMessage", { conversationId: direct, content: "after-clear", clientMessageId: "cid-alice-0013" });
    await sleep(200);
    const entry = (await getConversations(bobSocket)).find((c) => c._id === direct);
    assert.ok(entry, "conversation is back");
    assert.equal(entry.lastMessage.content, "after-clear");
    assert.equal(entry.unreadCount, 1);
    const history = await getMessages(bobSocket, direct);
    assert.deepEqual(history.map((m) => String(m._id)), [String(res.data._id)]);
    // Bob's own old message is gone for him too
    assert.ok(!history.some((m) => String(m._id) === bobOwn));
  });

  await check("delete chat: outsiders and bad ids are rejected; group membership kept", async () => {
    assert.equal((await daveApi.delete(`/api/conversations/${direct}`)).status, 404);
    assert.equal((await bobApi.delete(`/api/conversations/xyz`)).status, 400);

    assert.equal((await carolApi.delete(`/api/conversations/${group}`)).status, 200);
    const res = await ack(carolSocket, "newMessage", { conversationId: group, content: "still here", clientMessageId: "cid-carol-00001" });
    assert.equal(res.success, true, "Carol is still a group member");
    const carolView = await getMessages(carolSocket, group);
    assert.deepEqual(carolView.map((m) => m.content), ["still here"]);
    assert.ok((await getMessages(aliceSocket, group)).length >= 2, "others keep the group history");
  });

  await check("legacy clients (no ack callback) keep working", async () => {
    const live = waitFor<any>(aliceSocket, "newMessage", (p) => p.success && p.data?.content === "legacy");
    aliceSocket.emit("newMessage", { conversationId: direct, content: "legacy" });
    const got = await live;
    assert.equal(got.data.status, "sent");
    const err = waitFor<any>(aliceSocket, "newMessage", (p) => p.success === false);
    aliceSocket.emit("newMessage", { conversationId: direct, content: "" });
    await err;
  });

  await check("no status events leak to non-senders", async () => {
    const res = await ack(aliceSocket, "newMessage", { conversationId: direct, content: "private", clientMessageId: "cid-alice-0014" });
    const silent = expectSilence(carolSocket, "message:status", () => true);
    await ack(bobSocket, "message:delivered", { ids: [String(res.data._id)] });
    await silent;
  });

  aliceSocket.disconnect();
  bobSocket.disconnect();
  carolSocket.disconnect();
  await sleep(400); // let disconnect handlers finish before the DB stops
};

main()
  .then(() => {
    console.log(`[test] receipts + deletion + push payloads: ${passed} checks PASSED ✔`);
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
