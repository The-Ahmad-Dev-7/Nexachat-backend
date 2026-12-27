/*
 * ============================================================
 * Voice message contract (Phase 21)
 * ============================================================
 * Real server, real sockets, real database (in-memory mongod).
 *   - validation: storage URL, duration, waveform, MIME type, size,
 *     no text on voice; the uploaded file is checked (injected
 *     verifier: proves the server asks, not Cloudinary's answer)
 *   - send: ack after persistence, voice metadata stored + returned,
 *     idempotent retry, real-time delivery to the recipient
 *   - listened receipt: only recipients, separate from read, group =
 *     everyone, idempotent
 *   - forward: media copied from the original on the server, access
 *     checked, "forwarded" flag, survives deleting the original
 *   - unread counts, chat-list preview, push text
 * ============================================================
 */

import assert from "node:assert/strict";
import axios from "axios";
import { io, Socket as ClientSocket } from "socket.io-client";

import { bootServer, stopTestDb, usingAtlasFallback } from "./setup.js";
import type { PushMessage } from "../services/push.js";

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
  ms = 700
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

const URL_1 = "https://res.cloudinary.com/demo/video/upload/v1/message-attachment/voice-1.m4a";
const URL_2 = "https://res.cloudinary.com/demo/video/upload/v1/message-attachment/voice-2.m4a";
const WAVE = Array.from({ length: 40 }, (_, i) => Math.abs(Math.sin(i / 3)));
const VOICE = { durationMs: 45_000, waveform: WAVE, mimeType: "audio/mp4", size: 182_400 };

const main = async (): Promise<void> => {
  const origin = await bootServer();
  // after boot: these modules read the server env on import
  const { setPushTransport } = await import("../services/push.js");
  const { setAudioVerifier } = await import("../services/voice.js");
  const Message = (await import("../utils/models/Message.js")).default;

  const pushes: PushMessage[] = [];
  setPushTransport(async (messages) => {
    pushes.push(...messages);
    return messages.map(() => ({ status: "ok" as const, id: "ticket" }));
  });

  // the upload check: records each URL it was asked about
  let verifyMode: "ok" | "not-audio" | "unavailable" = "ok";
  const verified: string[] = [];
  setAudioVerifier(async (url) => {
    verified.push(url);
    if (verifyMode === "not-audio") return "Uploaded file is not audio";
    if (verifyMode === "unavailable") return "unavailable";
    return null;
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

  const alice = await register("Alice", "alice@voice.test");
  const bob = await register("Bob", "bob@voice.test");
  const carol = await register("Carol", "carol@voice.test");
  const dave = await register("Dave", "dave@voice.test");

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

  const BOB_TOKEN = "ExponentPushToken[bob-voice-1]";
  const CAROL_TOKEN = "ExponentPushToken[carol-voice-1]";
  const bobApi = axios.create({
    baseURL: origin,
    headers: { Authorization: `Bearer ${bob.token}` },
    validateStatus: () => true,
  });
  const carolApi = axios.create({
    baseURL: origin,
    headers: { Authorization: `Bearer ${carol.token}` },
    validateStatus: () => true,
  });
  assert.equal((await bobApi.post("/api/notifications/push-token", { pushToken: BOB_TOKEN })).status, 200);
  assert.equal((await carolApi.post("/api/notifications/push-token", { pushToken: CAROL_TOKEN })).status, 200);

  const bobSocket = await connect(origin, bob.token);
  const carolSocket = await connect(origin, carol.token);
  const daveSocket = await connect(origin, dave.token);

  const sendVoice = (socket: ClientSocket, data: Record<string, unknown>) =>
    ack(socket, "newMessage", {
      conversationId: direct,
      attachment: URL_1,
      attachmentType: "audio",
      voice: VOICE,
      ...data,
    });

  await check("validation: bad storage URL, duration, waveform, type, size and text are rejected", async () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ attachment: "https://evil.example.com/x.m4a" }, /Invalid voice message file/],
      [{ attachment: URL_1.replace("https:", "http:") }, /Invalid voice message file/],
      [{ attachment: URL_1.replace("/video/upload/", "/image/upload/") }, /Invalid voice message file/],
      [{ attachment: URL_1.replace(".m4a", ".exe") }, /Invalid voice message file/],
      [{ voice: undefined }, /details are missing/],
      [{ voice: { ...VOICE, durationMs: 300 } }, /too short/],
      [{ voice: { ...VOICE, durationMs: 16 * 60 * 1000 } }, /too long/],
      [{ voice: { ...VOICE, waveform: [0.1, 0.2] } }, /waveform/],
      [{ voice: { ...VOICE, waveform: WAVE.map(() => "x") } }, /waveform/],
      [{ voice: { ...VOICE, mimeType: "application/x-msdownload" } }, /Unsupported audio format/],
      [{ voice: { ...VOICE, size: 50 * 1024 * 1024 } }, /too large/],
      [{ content: "hello" }, /cannot have text/],
    ];
    for (const [patch, msg] of bad) {
      const res = await sendVoice(aliceSocket, patch);
      assert.equal(res.success, false, JSON.stringify(patch));
      assert.match(res.msg, msg);
    }
    assert.equal(verified.length, 0, "invalid requests never reach the upload check");
    assert.equal((await getMessages(aliceSocket, direct)).length, 0, "nothing was stored");
  });

  await check("upload check: a non-audio file is rejected; an unreachable check is retryable", async () => {
    verifyMode = "not-audio";
    const res = await sendVoice(aliceSocket, { clientMessageId: "voice-cid-bad-1" });
    assert.equal(res.success, false);
    assert.match(res.msg, /not audio/);
    assert.equal(res.retryable, undefined);

    verifyMode = "unavailable";
    const res2 = await sendVoice(aliceSocket, { clientMessageId: "voice-cid-bad-2" });
    assert.equal(res2.success, false);
    assert.equal(res2.retryable, true);
    verifyMode = "ok";
    assert.equal((await getMessages(aliceSocket, direct)).length, 0);
  });

  let v1 = "";
  await check("send: persisted with its metadata, sender acked 'sent', recipient gets it live", async () => {
    const live = waitFor<any>(bobSocket, "newMessage", (p) => p.data?.attachmentType === "audio");
    verified.length = 0;
    const res = await sendVoice(aliceSocket, {
      clientMessageId: "voice-cid-0001",
      voice: { ...VOICE, waveform: [1.234, -0.5, 0.333, ...WAVE.slice(3)] },
    });
    assert.equal(res.success, true, res.msg);
    assert.deepEqual(verified, [URL_1], "the uploaded file was checked once");
    v1 = String(res.data._id);
    assert.equal(res.data.status, "sent");
    assert.equal(res.data.attachmentType, "audio");
    assert.equal(res.data.attachment, URL_1);
    assert.equal(res.data.voice.durationMs, 45_000);
    assert.equal(res.data.voice.mimeType, "audio/mp4");
    assert.equal(res.data.voice.size, 182_400);
    assert.deepEqual(res.data.voice.waveform.slice(0, 3), [1, 0, 0.33], "clamped and rounded");
    assert.equal(res.data.voice.waveform.length, 40);
    assert.equal(res.data.listened, false);
    assert.equal(res.data.forwarded, false);

    const got = await live;
    assert.equal(String(got.data._id), v1);
    assert.deepEqual(got.data.voice.waveform, res.data.voice.waveform, "same waveform for both sides");
    assert.equal(got.data.status, undefined, "no ticks on the recipient side");
  });

  await check("send: a retry with the same client id returns the stored message, no second check", async () => {
    verified.length = 0;
    const res = await sendVoice(aliceSocket, { clientMessageId: "voice-cid-0001" });
    assert.equal(res.success, true);
    assert.equal(res.duplicate, true);
    assert.equal(String(res.data._id), v1);
    assert.equal(verified.length, 0);
    assert.equal(
      (await getMessages(aliceSocket, direct)).filter((m) => m.attachmentType === "audio").length,
      1
    );
  });

  await check("push: 'Voice message (0:45)' for a direct chat, never the file URL", async () => {
    await until(() => pushes.some((p) => p.to === BOB_TOKEN));
    const p = pushes.find((x) => x.to === BOB_TOKEN)!;
    assert.equal(p.title, "Alice");
    assert.equal(p.body, "🎤 Voice message (0:45)");
    assert.equal(JSON.stringify(p).includes("cloudinary"), false);
  });

  await check("delivered: the recipient device ack moves it to 'delivered' (same receipts as text)", async () => {
    const status = waitFor<any>(aliceSocket, "message:status", (p) =>
      p.updates.some((u: any) => u.messageId === v1 && u.status === "delivered")
    );
    const res = await ack(bobSocket, "message:delivered", { ids: [v1] });
    assert.equal(res.count, 1);
    await status;
  });

  await check("listened: the sender, a stranger, or a text message cannot be marked listened", async () => {
    assert.equal((await ack(aliceSocket, "message:listened", { messageId: v1 })).success, false);
    assert.equal((await ack(daveSocket, "message:listened", { messageId: v1 })).success, false);
    assert.equal((await ack(bobSocket, "message:listened", { messageId: "nope" })).success, false);
    const text = await ack(aliceSocket, "newMessage", { conversationId: direct, content: "text" });
    assert.equal((await ack(bobSocket, "message:listened", { messageId: String(text.data._id) })).success, false);
    const stored = await Message.findById(v1).lean();
    assert.equal(stored?.listenedBy?.length ?? 0, 0);
  });

  await check("listened: opening the chat is 'read', not 'listened'", async () => {
    const read = waitFor<any>(aliceSocket, "message:status", (p) =>
      p.updates.some((u: any) => u.messageId === v1 && u.status === "read")
    );
    bobSocket.emit("markRead", { conversationId: direct });
    await read;
    const mine = (await getMessages(aliceSocket, direct)).find((m) => String(m._id) === v1);
    assert.equal(mine.status, "read");
    assert.equal(mine.listened, false);
  });

  await check("listened: the recipient's playback marks it, the sender is told, repeats are no-ops", async () => {
    const toAlice = waitFor<any>(aliceSocket, "message:listened", (p) => p.messageId === v1);
    assert.equal((await ack(bobSocket, "message:listened", { messageId: v1 })).success, true);
    const evt = await toAlice;
    assert.equal(evt.listened, true);
    assert.equal(evt.conversationId, direct);
    assert.equal((await ack(bobSocket, "message:listened", { messageId: v1 })).success, true);
    const stored = await Message.findById(v1).lean();
    assert.equal(stored?.listenedBy?.length, 1, "one receipt per listener");
    const forBob = (await getMessages(bobSocket, direct)).find((m) => String(m._id) === v1);
    const forAlice = (await getMessages(aliceSocket, direct)).find((m) => String(m._id) === v1);
    assert.equal(forBob.listened, true);
    assert.equal(forAlice.listened, true);
  });

  let g1 = "";
  await check("group: listened reaches the sender only when every recipient listened", async () => {
    const res = await ack(aliceSocket, "newMessage", {
      conversationId: group,
      attachment: URL_2,
      attachmentType: "audio",
      voice: { ...VOICE, durationMs: 32_000 },
      clientMessageId: "voice-cid-group-1",
    });
    assert.equal(res.success, true, res.msg);
    g1 = String(res.data._id);
    const silent = expectSilence(aliceSocket, "message:listened", (p) => p.messageId === g1);
    await ack(bobSocket, "message:listened", { messageId: g1 });
    await silent;
    const done = waitFor<any>(aliceSocket, "message:listened", (p) => p.messageId === g1);
    await ack(carolSocket, "message:listened", { messageId: g1 });
    await done;
  });

  await check("push: group text is 'Alice: 🎤 Voice message' under the group name", async () => {
    await until(() => pushes.some((p) => p.to === CAROL_TOKEN));
    const p = pushes.filter((x) => x.to === CAROL_TOKEN).pop()!;
    assert.equal(p.title, "Project Team");
    assert.equal(p.body, "Alice: 🎤 Voice message");
  });

  await check("unread + preview: each voice message counts once; the chat list shows it", async () => {
    // Carol has read nothing in the group yet: 2 texts + this voice + the earlier one
    await ack(aliceSocket, "newMessage", { conversationId: group, content: "one" });
    await ack(aliceSocket, "newMessage", { conversationId: group, content: "two" });
    const voice = await ack(aliceSocket, "newMessage", {
      conversationId: group,
      attachment: URL_2,
      attachmentType: "audio",
      voice: VOICE,
    });
    assert.equal(voice.success, true);
    const conv = (await getConversations(carolSocket)).find((c) => String(c._id) === group);
    assert.equal(conv.unreadCount, 4);
    assert.equal(conv.lastMessage.attachmentType, "audio");
    assert.equal(conv.lastMessage.voice.durationMs, 45_000);
  });

  let f1 = "";
  await check("forward: the server copies the original's audio + waveform, marks it forwarded", async () => {
    const live = waitFor<any>(carolSocket, "newMessage", (p) => p.data?.forwarded === true);
    verified.length = 0;
    const res = await ack(bobSocket, "newMessage", {
      conversationId: group,
      forwardOf: v1,
      // a client cannot swap in another file or metadata
      attachment: "https://res.cloudinary.com/demo/video/upload/other.m4a",
      attachmentType: "audio",
      voice: { ...VOICE, durationMs: 1_000 },
      clientMessageId: "voice-cid-fwd-1",
    });
    assert.equal(res.success, true, res.msg);
    f1 = String(res.data._id);
    assert.equal(res.data.forwarded, true);
    assert.equal(res.data.attachment, URL_1);
    assert.equal(res.data.voice.durationMs, 45_000);
    assert.equal(res.data.status, "sent", "its own receipts");
    assert.equal(String(res.data.sender.id), bob.user.id, "the forwarder is the sender");
    assert.equal(verified.length, 0, "no re-upload, no re-check");
    const got = await live;
    assert.equal(String(got.data._id), f1);
  });

  await check("forward: someone who cannot see the original cannot forward it", async () => {
    const daveGroup = String(
      (await create(daveSocket, { type: "direct", participants: [carol.user.id] }))._id
    );
    const res = await ack(daveSocket, "newMessage", { conversationId: daveGroup, forwardOf: v1 });
    assert.equal(res.success, false);
    assert.match(res.msg, /can no longer be forwarded/);

    // deleted for me -> no longer forwardable by me
    const del = await bobApi.delete(`/api/messages/${g1}?scope=me`);
    assert.equal(del.status, 200, JSON.stringify(del.data));
    const res2 = await ack(bobSocket, "newMessage", { conversationId: direct, forwardOf: g1 });
    assert.equal(res2.success, false);
  });

  await check("delete for everyone: the original goes, the forwarded copy keeps playing", async () => {
    const aliceApi = axios.create({
      baseURL: origin,
      headers: { Authorization: `Bearer ${alice.token}` },
      validateStatus: () => true,
    });
    const del = await aliceApi.delete(`/api/messages/${v1}?scope=everyone`);
    assert.equal(del.status, 200, JSON.stringify(del.data));
    const original = (await getMessages(bobSocket, direct)).find((m) => String(m._id) === v1);
    assert.equal(original.deleted, true);
    assert.equal(original.attachment, null);
    assert.equal(original.voice, null);
    const stored = await Message.findById(v1).lean();
    assert.equal(stored?.voice, undefined, "voice metadata wiped");
    const copy = (await getMessages(carolSocket, group)).find((m) => String(m._id) === f1);
    assert.equal(copy.attachment, URL_1);
    assert.equal(copy.voice.durationMs, 45_000);
    // and a deleted message can no longer be listened to or forwarded
    assert.equal((await ack(bobSocket, "message:listened", { messageId: v1 })).success, false);
    const res = await ack(bobSocket, "newMessage", { conversationId: group, forwardOf: v1 });
    assert.equal(res.success, false);
  });

  await check("persistence: a fresh connection (app restart) gets the voice message back", async () => {
    carolSocket.disconnect();
    const again = await connect(origin, carol.token);
    const copy = (await getMessages(again, group)).find((m) => String(m._id) === f1);
    assert.equal(copy.attachmentType, "audio");
    assert.equal(copy.voice.waveform.length, 40);
    again.disconnect();
  });

  aliceSocket.disconnect();
  bobSocket.disconnect();
  daveSocket.disconnect();
  await sleep(400); // let disconnect handlers finish before the DB stops
};

main()
  .then(() => {
    console.log(`[test] voice messages: ${passed} checks PASSED ✔`);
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
