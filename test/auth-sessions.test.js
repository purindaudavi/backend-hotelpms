const assert = require("node:assert/strict");
const test = require("node:test");
const { once } = require("node:events");
const bcrypt = require("bcrypt");
const express = require("express");
const jwt = require("jsonwebtoken");
const User = require("../db_models/user.model");
const Session = require("../db_models/session.model");
const authRoutes = require("../routes/auth");

test("simultaneous logins for one account create independent refresh sessions", async (t) => {
  process.env.JWT_SECRET = "isolated-access-test-secret";
  process.env.JWT_SECRET_REFRESH = "isolated-refresh-test-secret";
  const credentials = { email: "staff@example.test", password: "test-password" };
  const user = new User({ email: credentials.email, password: await bcrypt.hash(credentials.password, 4) });
  t.mock.method(User, "findOne", async ({ email }) => email === user.email ? user : null);

  const sessions = new Map();
  t.mock.method(Session, "create", async (session) => {
    if (sessions.has(session.token_hash)) throw new Error("Duplicate session token hash");
    sessions.set(session.token_hash, session);
  });
  t.mock.method(Session, "findOne", async ({ token_hash }) => sessions.get(token_hash));
  t.mock.method(Session, "deleteOne", async ({ token_hash }) => sessions.delete(token_hash));

  const app = express();
  app.use(express.json());
  app.use("/auth", authRoutes);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}/auth/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  // Keep both JWT issue times identical even on a slow test runner.
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const responses = await Promise.all([post("login", credentials), post("login", credentials)]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  const [first, second] = await Promise.all(responses.map((response) => response.json()));
  assert.equal(sessions.size, 2);
  assert.notEqual(first.refreshToken, second.refreshToken);

  const refresh = (refreshToken) => post("refresh-token", { refreshToken });
  for (const { refreshToken } of [first, second]) {
    const renewed = await refresh(refreshToken);
    assert.equal(renewed.status, 200);
    assert.equal(jwt.verify((await renewed.json()).token, process.env.JWT_SECRET).id, String(user._id));
  }

  assert.equal((await post("logout", { refreshToken: first.refreshToken })).status, 200);
  assert.equal((await refresh(first.refreshToken)).status, 403);
  assert.equal((await refresh(second.refreshToken)).status, 200);
});
