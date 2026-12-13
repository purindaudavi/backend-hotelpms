const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const Property = require("../db_models/property.model");
const User = require("../db_models/user.model");
const Reservation = require("../db_models/booking.model");
const Guest = require("../db_models/guest.model");
const Invoice = require("../db_models/invoice.model");
const RoomType = require("../db_models/rooms.model");

const id = () => new mongoose.Types.ObjectId();
function values(record, parts) {
  if (!parts.length) return [record];
  if (Array.isArray(record)) return record.flatMap(item => values(item, parts));
  return values(record?.[parts[0]], parts.slice(1));
}
function matches(record, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some(item => matches(record, item));
    const actual = values(record, key.split("."));
    if (expected instanceof RegExp) return actual.some(value => expected.test(String(value || "")));
    if (expected && typeof expected === "object" && !(expected instanceof mongoose.Types.ObjectId)) {
      if ("$exists" in expected) return actual.some(value => value !== undefined) === expected.$exists;
      if (expected.$in) return actual.some(value => expected.$in.some(item => String(value) === String(item)));
    }
    return actual.some(value => String(value) === String(expected));
  });
}
function query(records) {
  return { select() { return this; }, sort() { return this; }, limit(count) { if (Array.isArray(records)) records = records.slice(0, count); return this; },
    lean() { return this; }, then(resolve, reject) { return Promise.resolve(records).then(resolve, reject); } };
}

test("Owner/Admin search authenticates and scopes searches, recent references and record previews", async t => {
  process.env.JWT_SECRET = "isolated-workspace-search-test";
  const users = ["owner", "admin", "front_desk", "housekeeping", "finance", "outsider"].map(name => ({ _id: id(), name, role: name === "outsider" ? "admin" : "user" }));
  const [owner, admin, frontDesk, housekeeping, finance, outsider] = users;
  const property = { property_id: "search-one", status: "active", owner_id: owner._id,
    member_ids: [admin._id, frontDesk._id, housekeeping._id, finance._id], administrator_ids: [admin._id],
    staff_roles: [{ user_id: frontDesk._id, role: "front_desk" }, { user_id: housekeeping._id, role: "housekeeping" }, { user_id: finance._id, role: "finance" }] };
  const properties = [property, { property_id: "search-two", status: "active", owner_id: outsider._id, member_ids: [], administrator_ids: [], staff_roles: [] },
    { property_id: "demo", status: "active", member_ids: [], administrator_ids: [], staff_roles: [] }];
  const booking = { _id: id(), property_id: "search-one", reservation_no: "RES-001", booking_reference: "OTA-ABC",
    booker: { name: "Asha Perera", email: "asha@example.test", phone: "0771234567" }, rooms: [{ room_number: "201" }],
    check_in: new Date("2026-12-09"), check_out: new Date("2026-12-11"), status: "checked_in", internal_remarks: "PRIVATE_NOTE", occupants: [{ passport: "PRIVATE_DOCUMENT" }] };
  const foreignBooking = { ...booking, _id: id(), property_id: "search-two", reservation_no: "RES-FOREIGN" };
  const deletedBooking = { ...booking, _id: id(), reservation_no: "RES-DELETED", deleted_at: new Date() };
  const extraBookings = Array.from({ length: 8 }, (_, i) => ({ ...booking, _id: id(), reservation_no: `RES-EXTRA-${i}` }));
  const bookings = [booking, foreignBooking, deletedBooking, ...extraBookings];
  const guest = { _id: id(), property_id: "search-one", name: "Asha Perera", email: "asha@example.test", phone: "0771234567", country: "Sri Lanka", documents: "PRIVATE_DOCUMENT" };
  const foreignGuest = { ...guest, _id: id(), property_id: "search-two" };
  const guests = [guest, foreignGuest, { ...guest, _id: id(), name: "Dot .* Guest", email: "dot@example.test" }];
  const invoice = { _id: id(), property_id: "search-one", invoice_no: "INV-001", reservation_no: "RES-001", billing_snapshot: { name: "Asha Perera", email: "asha@example.test" },
    currency: "LKR", grand_total: 150, paid_amount: 50, credited_amount: 20, status: "partially_paid", notes: "PRIVATE_NOTE" };
  const foreignInvoice = { ...invoice, _id: id(), property_id: "search-two" };
  const invoices = [invoice, foreignInvoice];
  const room = { _id: id(), room_number: "201", operational_status: "occupied", housekeeping_status: "dirty", active: true, notes: "PRIVATE_NOTE" };
  const inactiveRoom = { ...room, _id: id(), room_number: "209", active: false };
  const foreignRoom = { ...room, _id: id() };
  const roomTypes = [{ _id: id(), property_id: "search-one", name: "Deluxe", active: true, physical_rooms: [room, inactiveRoom] },
    { _id: id(), property_id: "search-two", name: "Deluxe", active: true, physical_rooms: [foreignRoom] }];
  const queries = [];
  t.mock.method(User, "findById", userId => query(users.find(user => String(user._id) === String(userId))));
  t.mock.method(Property, "findOne", filter => query(properties.find(record => record.property_id === filter.property_id)));
  for (const [model, records] of [[Reservation, bookings], [Guest, guests], [Invoice, invoices]]) {
    t.mock.method(model, "find", filter => {
      assert.ok(filter.property_id, "every search query requires a hotel");
      queries.push(filter);
      return query(records.filter(record => matches(record, filter)));
    });
  }
  t.mock.method(RoomType, "aggregate", async pipeline => {
    assert.ok(pipeline[0].$match.property_id, "room aggregation is property scoped before unwind");
    const flat = roomTypes.filter(type => matches(type, pipeline[0].$match)).flatMap(type => type.physical_rooms.map(physical => ({ name: type.name, physical_rooms: physical })));
    return flat.filter(record => matches(record, pipeline[2].$match)).slice(0, pipeline[4].$limit).map(record => ({
      _id: record.physical_rooms._id, name: record.name, ...record.physical_rooms
    }));
  });
  const { app } = require("../app");
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/search`;
  function request(actor, params = {}, extraHeaders = {}) {
    return fetch(`${base}?${new URLSearchParams({ property_id: "search-one", ...params })}`, { headers: {
      ...(actor ? { Authorization: `Bearer ${jwt.sign({ id: String(actor._id) }, process.env.JWT_SECRET)}` } : {}), ...extraHeaders
    } });
  }
  await t.test("only actual property owners and administrators can search", async () => {
    assert.equal((await request(null, { q: "Asha" })).status, 401);
    for (const actor of [frontDesk, housekeeping, finance, outsider]) assert.equal((await request(actor, { q: "Asha", role: "owner" })).status, 403);
    const demo = await request(null, { property_id: "demo", q: "Asha" }, { "x-demo-workspace": "1" });
    assert.equal(demo.status, 403);
    for (const actor of [owner, admin]) {
      const response = await request(actor, { q: "Asha" });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const payload = await response.json();
      assert.deepEqual(payload.groups.map(group => group.key), ["reservation", "guest", "invoice"]);
      assert.equal(payload.groups[0].items.length, 5, "results are bounded per category");
      const raw = JSON.stringify(payload);
      for (const privateValue of ["PRIVATE_NOTE", "PRIVATE_DOCUMENT", "RES-FOREIGN", "RES-DELETED", String(foreignInvoice._id), String(foreignGuest._id)]) assert.ok(!raw.includes(privateValue), privateValue);
      const preview = payload.groups[2].items[0];
      assert.equal(preview.meta, "LKR 80.00 outstanding");
      assert.equal(preview.path, `financials/invoices/INV-001?open=${invoice._id}`);
    }
  });
  await t.test("matches references, contacts and physical rooms without exposing inactive rooms", async () => {
    for (const q of ["OTA-ABC", "0771234567", "asha@example.test"]) {
      const data = await (await request(owner, { q })).json();
      assert.ok(data.groups.some(group => group.key === "reservation" && group.items.some(item => item.id === String(booking._id))), q);
    }
    for (const q of ["201", "Deluxe"]) {
      const data = await (await request(admin, { q })).json();
      const rooms = data.groups.find(group => group.key === "room").items;
      assert.equal(rooms.length, 1);
      assert.equal(rooms[0].id, String(room._id));
      assert.equal(rooms[0].badge, "Occupied");
      assert.equal(rooms[0].meta, "Dirty");
    }
  });
  await t.test("reopening an empty search after four or eight selections preserves history order", async () => {
    const history = extraBookings.map(record => `reservation:${record._id}`).reverse();
    for (const [actor, count] of [[owner, 4], [admin, 8]]) {
      const recent = history.slice(0, count);
      const response = await request(actor, { q: "", latest: "1", recent: recent.join(",") });
      assert.equal(response.status, 200);
      const { groups } = await response.json();
      assert.deepEqual(groups.map(group => group.key), ["recent", "latest-reservation", "latest-invoice"]);
      assert.deepEqual(groups[0].items.map(item => `${item.kind}:${item.id}`), recent);
      const keys = groups.flatMap(group => group.items.map(item => `${item.kind}:${item.id}`));
      assert.equal(new Set(keys).size, keys.length, "latest suggestions must not repeat opened records");
    }
    const repeated = await request(owner, { recent: [...history, history[0]].join(",") });
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json()).groups[0].items.length, 8);
    const tooMany = [...history, `reservation:${booking._id}`];
    assert.equal((await request(owner, { recent: tooMany.join(",") })).status, 400);
  });
  await t.test("recent references are rechecked for property scope, deletion and requested order", async () => {
    const recent = [`invoice:${invoice._id}`, `reservation:${booking._id}`, `guest:${guest._id}`, `room:${room._id}`,
      `reservation:${deletedBooking._id}`, `reservation:${foreignBooking._id}`, `room:${foreignRoom._id}`, `room:${inactiveRoom._id}`];
    const response = await request(owner, { recent: recent.join(",") });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.groups[0].key, "recent");
    assert.deepEqual(payload.groups[0].items.map(item => `${item.kind}:${item.id}`), recent.slice(0, 4));
  });
  await t.test("latest=1 adds this hotel's newest reservations and invoices without repeats or private fields", async () => {
    const payload = await (await request(owner, { latest: "1", recent: `reservation:${booking._id}` })).json();
    assert.deepEqual(payload.groups.map(group => group.key), ["recent", "latest-reservation", "latest-invoice"]);
    const latestReservations = payload.groups[1].items;
    assert.equal(latestReservations.length, 5, "latest lists are bounded");
    assert.ok(!latestReservations.some(item => item.id === String(booking._id)), "a recently opened record is not listed twice");
    assert.deepEqual(payload.groups[2].items.map(item => item.id), [String(invoice._id)]);
    const raw = JSON.stringify(payload);
    for (const privateValue of ["PRIVATE_NOTE", "PRIVATE_DOCUMENT", "RES-FOREIGN", "RES-DELETED", String(foreignInvoice._id)]) assert.ok(!raw.includes(privateValue), privateValue);
    const withoutRecent = await (await request(admin, { latest: "1" })).json();
    assert.deepEqual(withoutRecent.groups.map(group => group.key), ["latest-reservation", "latest-invoice"]);
    assert.ok(withoutRecent.groups[0].items.some(item => item.id === String(booking._id)));
    for (const latest of ["yes", "0"]) assert.equal((await request(owner, { latest })).status, 400);
    for (const actor of [frontDesk, outsider]) assert.equal((await request(actor, { latest: "1" })).status, 403);
  });
  await t.test("empty and one-character requests avoid scanning records; patterns are literal", async () => {
    const before = queries.length;
    for (const q of ["", "A"]) assert.deepEqual(await (await request(owner, { q })).json(), { groups: [] });
    assert.equal(queries.length, before);
    const payload = await (await request(owner, { q: ".*" })).json();
    assert.deepEqual(payload.groups.map(group => group.key), ["guest"]);
    assert.equal(payload.groups[0].items[0].title, "Dot .* Guest");
  });
  await t.test("rejects malformed search/recent parameters and conflicting property claims", async () => {
    for (const params of [{ q: "x".repeat(101) }, { "q[$ne]": "" }, { "q[]": "Asha" }, { recent: "guest:wrong" }, { recent: "x".repeat(451) }]) {
      // Express's simple query parser preserves bracketed keys; they cannot
      // become Mongo operators and must not return a broad record listing.
      const response = await request(owner, params);
      if (Object.keys(params).some(key => key.includes("["))) assert.deepEqual(await response.json(), { groups: [] });
      else assert.equal(response.status, 400);
    }
    assert.equal((await request(owner, { q: "Asha" }, { "x-property-id": "search-two" })).status, 400);
    assert.equal((await request(owner, { property_id: "search-two", q: "Asha" })).status, 403);
    const repeated = await fetch(`${base}?property_id=search-one&q=one&q=two`, { headers: { Authorization: `Bearer ${jwt.sign({ id: String(owner._id) }, process.env.JWT_SECRET)}` } });
    assert.equal(repeated.status, 400);
  });
  await t.test("demotion and revocation apply to search and recent lookups with the same login", async () => {
    property.administrator_ids = [];
    property.staff_roles.push({ user_id: admin._id, role: "front_desk" });
    assert.equal((await request(admin, { q: "Asha" })).status, 403);
    assert.equal((await request(admin, { recent: `invoice:${invoice._id}` })).status, 403);
    property.member_ids = property.member_ids.filter(value => String(value) !== String(admin._id));
    assert.equal((await request(admin, { q: "Asha" })).status, 403);
  });
});
