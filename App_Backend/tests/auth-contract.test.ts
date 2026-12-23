import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import jwt from "jsonwebtoken";

process.env.Mongo_Uri = "mongodb://localhost:27017/nexachat_unit_test";
process.env.JWT_SECRET = "unit-test-access-only";
process.env.JWT_REFRESH_SECRET = "unit-test-refresh-only";
process.env.ACCESS_TOKEN_TTL = "15m";
process.env.REFRESH_TOKEN_TTL = "30d";
delete process.env.GOOGLE_CLIENT_ID;
delete process.env.GOOGLE_ANDROID_CLIENT_ID;
delete process.env.GOOGLE_IOS_CLIENT_ID;

const { buildAuthSession, verifyAccessToken, verifyRefreshToken } = await import("../utils/token.js");
const { refreshAccessToken } = await import("../controls/refresh.controls.js");
const { googleAuth } = await import("../controls/google.controls.js");
const { authenticate } = await import("../middleware/auth.middleware.js");
const { default: User } = await import("../utils/models/User.js");
const { OAuth2Client } = await import("google-auth-library");
const user = { id: "507f1f77bcf86cd799439011", email: "unit@example.invalid", name: "Unit", avatar: "" };

function makeResponse() {
  let status = 200;
  let body: unknown;
  const res = { status(code: number) { status = code; return this; }, json(value: unknown) { body = value; return this; } } as unknown as Response;
  return { res, getStatus: () => status, getBody: () => body };
}

test("login session contains separate valid tokens with correct lifetimes", () => {
  const s = buildAuthSession(user);
  assert.equal(verifyAccessToken(s.token)?.user.id, user.id);
  assert.equal(verifyRefreshToken(s.refreshToken), user.id);
  const access = jwt.decode(s.token) as { iat: number; exp: number };
  const refresh = jwt.decode(s.refreshToken) as { iat: number; exp: number };
  assert.equal(access.exp - access.iat, 900);
  assert.equal(refresh.exp - refresh.iat, 2592000);
});
test("access and refresh tokens cannot be exchanged or tampered with", () => {
  const s = buildAuthSession(user);
  assert.equal(verifyAccessToken(s.refreshToken), null);
  assert.equal(verifyRefreshToken(s.token), null);
  assert.equal(verifyRefreshToken(s.refreshToken + "x"), null);
  const wrongType = jwt.sign({ typ: "refresh", userId: user.id, user }, process.env.JWT_SECRET!, { expiresIn: "1h" });
  assert.equal(verifyAccessToken(wrongType), null);
});
test("expired and malformed refresh claims are rejected", () => {
  const expired = jwt.sign({ typ: "refresh", userId: user.id }, process.env.JWT_REFRESH_SECRET!, { expiresIn: -1 });
  const malformed = jwt.sign({ typ: "refresh", userId: "not-an-object-id" }, process.env.JWT_REFRESH_SECRET!, { expiresIn: "1h" });
  assert.equal(verifyRefreshToken(expired), null);
  assert.equal(verifyRefreshToken(malformed), null);
});
test("refresh endpoint validates required and invalid tokens", async () => {
  const empty = makeResponse();
  await refreshAccessToken({ body: {} } as Request, empty.res);
  assert.equal(empty.getStatus(), 400);
  const invalid = makeResponse();
  await refreshAccessToken({ body: { refreshToken: "invalid" } } as Request, invalid.res);
  assert.equal(invalid.getStatus(), 401);
});
test("refresh returns fresh user claims and preserves original refresh expiry", async (t) => {
  const s = buildAuthSession(user);
  t.mock.method(User, "findById", async () => ({ ...user, name: "Updated" }));
  const reply = makeResponse();
  await refreshAccessToken({ body: { refreshToken: s.refreshToken } } as Request, reply.res);
  assert.equal(reply.getStatus(), 200);
  const payload = reply.getBody() as { token: string; refreshToken: string };
  assert.equal(payload.refreshToken, s.refreshToken);
  assert.equal(verifyAccessToken(payload.token)?.user.name, "Updated");
});
test("HTTP authentication rejects refresh tokens as bearer access tokens", () => {
  const s = buildAuthSession(user);
  const reply = makeResponse();
  let passed = false;
  authenticate({ headers: { authorization: "Bearer " + s.refreshToken } } as Request, reply.res, () => { passed = true; });
  assert.equal(reply.getStatus(), 401);
  assert.equal(passed, false);
});
test("Google endpoint rejects missing tokens and refuses unconfigured OAuth", async () => {
  const empty = makeResponse();
  await googleAuth({ body: {} } as Request, empty.res);
  assert.equal(empty.getStatus(), 400);
  const unconfigured = makeResponse();
  await googleAuth({ body: { idToken: "fake" } } as Request, unconfigured.res);
  assert.equal(unconfigured.getStatus(), 501);
});
test("Google endpoint rejects failed token verification", async (t) => {
  process.env.GOOGLE_CLIENT_ID = "test-client.apps.googleusercontent.com";
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => { throw new Error("invalid"); });
  try {
    const invalid = makeResponse();
    await googleAuth({ body: { idToken: "invalid" } } as Request, invalid.res);
    assert.equal(invalid.getStatus(), 401);
  } finally { delete process.env.GOOGLE_CLIENT_ID; }
});
test("Google existing subject signs in, unlinked email collision stays blocked", async (t) => {
  process.env.GOOGLE_CLIENT_ID = "test-client.apps.googleusercontent.com";
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
    getPayload: () => ({ sub: "123", email: user.email, email_verified: true, aud: process.env.GOOGLE_CLIENT_ID, azp: process.env.GOOGLE_CLIENT_ID })
  }));
  let linked = true;
  t.mock.method(User, "findOne", async (filter: Record<string, unknown>) => filter.googleSubject ? (linked ? user : null) : user);
  try {
    const valid = makeResponse();
    await googleAuth({ body: { idToken: "mocked" } } as Request, valid.res);
    assert.equal(valid.getStatus(), 200);
    const payload = valid.getBody() as { token: string; refreshToken: string };
    assert.equal(verifyAccessToken(payload.token)?.user.id, user.id);
    linked = false;
    const collision = makeResponse();
    await googleAuth({ body: { idToken: "mocked" } } as Request, collision.res);
    assert.equal(collision.getStatus(), 409);
  } finally { delete process.env.GOOGLE_CLIENT_ID; }
});
