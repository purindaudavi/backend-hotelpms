const assert = require("node:assert/strict");
const test = require("node:test");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const Property = require("../db_models/property.model");
const User = require("../db_models/user.model");
const RoomType = require("../db_models/rooms.model");
const AuditLog = require("../db_models/booking-log.model");

function query(value) {
  return { session() { return this; }, select() { return this; }, lean() { return this; },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } };
}

test("property room indicator colors persist, audit, validate and respect property roles", async (t) => {
  process.env.JWT_SECRET = "isolated-property-theme-test";
  const users = ["owner", "administrator", "front_desk", "housekeeping", "finance", "outsider"].map(role => ({
    _id: new mongoose.Types.ObjectId(), name: role, email: `${role}@example.test`, role: "user"
  }));
  const [owner, admin, desk, housekeeping, finance, outsider] = users;
  const legacy = new Property({ property_id: "theme-hotel", version: 0, owner_id: owner._id,
    member_ids: [admin._id, desk._id, housekeeping._id, finance._id], administrator_ids: [admin._id],
    staff_roles: [desk, housekeeping, finance].map(user => ({ user_id: user._id, role: user.name,
      ...(user === housekeeping ? { attendant_id: new mongoose.Types.ObjectId() } : {}) })),
    info: { hotel_name: "Theme Hotel", address: "Test Street", country_code: "LK", email: "hotel@example.test" },
    theme: { accent_color: "#123456", reservation_status_colors: { confirmed: "#654321" } }
  }).toObject();
  delete legacy.theme.room_status_colors; // A saved property from before room colors existed.
  let stored = legacy;
  const audits = [];
  t.mock.method(User, "findById", id => query(users.find(user => String(user._id) === String(id))));
  t.mock.method(Property, "findOne", filter => query(filter.property_id === stored.property_id ? new Property(stored) : null));
  t.mock.method(Property.prototype, "save", async function () {
    await this.validate(); this.version += 1; stored = this.toObject(); return this;
  });
  t.mock.method(RoomType, "find", () => query([]));
  t.mock.method(AuditLog, "create", async values => { audits.push(...values); return values; });
  t.mock.method(mongoose, "startSession", async () => ({ withTransaction: work => work(), endSession: async () => {} }));
  const { app } = require("../app");
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (user, method = "GET", body, property = "theme-hotel", suffix = "/theme") => fetch(
    `http://127.0.0.1:${server.address().port}/api/properties/${property}${suffix}`, {
      method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET)}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });

  await t.test("legacy properties get defaults and all staff can read them", async () => {
    for (const user of [owner, admin, desk, housekeeping, finance]) {
      const response = await request(user);
      assert.equal(response.status, 200);
      const { theme } = await response.json();
      assert.equal(theme.room_status_colors.dirty, "#ef4444");
      assert.equal(theme.room_status_colors.available, "#22c55e");
      assert.equal(theme.reservation_status_colors.confirmed, "#654321");
    }
  });

  await t.test("only property Owner/Admin can save; outsiders cannot read", async () => {
    assert.equal((await request(outsider)).status, 403);
    assert.equal((await request(owner, "GET", undefined, "another-hotel")).status, 403);
    for (const user of [desk, housekeeping, finance, outsider]) {
      assert.equal((await request(user, "PATCH", { theme: { room_status_colors: { dirty: "#aabbcc" } } })).status, 403);
    }
    assert.equal(audits.length, 0);
  });

  await t.test("partial room colors persist and are audited without changing reservation colors", async () => {
    for (const [user, field, color] of [[owner, "dirty", "#aabbcc"], [admin, "occupied", "#112233"]]) {
      const version = stored.version;
      const response = await request(user, "PATCH", { version, theme: { room_status_colors: { [field]: color } } });
      const saved = await response.json();
      assert.equal(response.status, 200, JSON.stringify(saved));
      assert.equal(saved.theme.room_status_colors[field], color);
      assert.equal(saved.version, version + 1);
      assert.equal(saved.theme.accent_color, "#123456");
      assert.equal(saved.theme.reservation_status_colors.confirmed, "#654321");
      const read = await (await request(desk)).json();
      assert.equal(read.theme.room_status_colors[field], color);
      assert.ok(audits.at(-1).changes.some(change => change.field === `theme.room_status_colors.${field}` && change.to === color));
      assert.equal(audits.at(-1).actor.user_id, String(user._id));
    }
    assert.equal(stored.theme.room_status_colors.dirty, "#aabbcc");
    const full = await (await request(owner, "GET", undefined, "theme-hotel", "")).json();
    assert.equal(full.property.theme.room_status_colors.occupied, "#112233");
  });

  await t.test("invalid and stale saves leave saved colors and audit history unchanged", async () => {
    const before = JSON.stringify(stored), auditCount = audits.length;
    assert.equal((await request(owner, "PATCH", { version: 0, theme: { room_status_colors: { dirty: "#ffffff" } } })).status, 409);
    for (const dirty of ["red", "#123", "var(--color)", "", null]) {
      assert.equal((await request(owner, "PATCH", { theme: { room_status_colors: { dirty } } })).status, 400);
    }
    assert.equal(JSON.stringify(stored), before);
    assert.equal(audits.length, auditCount);
  });

  await t.test("older theme payloads preserve saved room indicator colors", async () => {
    const response = await request(admin, "PATCH", { theme: { accent_color: "#abcdef", reservation_status_colors: { tentative: "#fedcba" } } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).theme.room_status_colors.dirty, "#aabbcc");
  });
});
