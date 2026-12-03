const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const Property = require("../db_models/property.model");
const User = require("../db_models/user.model");
const Reservation = require("../db_models/booking.model");
const RoomType = require("../db_models/rooms.model");
const Invoice = require("../db_models/invoice.model");
const Payment = require("../db_models/reservation-payment.model");
const Credit = require("../db_models/credit-note.model");
const Refund = require("../db_models/refund.model");
const { overviewDate, buildFrontDeskOverview, getFrontDeskOverview } = require("../services/front-desk-overview.service");

const property = { property_id: "overview-hotel", business_date: "2026-12-03", info: { timezone: "Asia/Colombo", check_out_time_to: "12:00" } };
const line = { adults: 2, children: 1 };
const reservation = changes => ({ _id: new mongoose.Types.ObjectId(), status: "confirmed", check_in: "2026-12-03", check_out: "2026-12-04", rooms: [line], currency: "LKR", financial_summary: { grand_total: 100 }, ...changes });
const query = value => ({ select() { return this; }, lean() { return this; }, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } });

test("daily overview uses local today even when Night Audit is still on October 31", () => {
  const stale = { ...property, business_date: new Date("2026-10-31T00:00:00Z") };
  const before = JSON.stringify(stale);
  assert.equal(overviewDate(stale, new Date("2026-12-03T06:00:00Z")), "2026-12-03");
  assert.equal(overviewDate(stale, new Date("2026-12-02T20:00:00Z")), "2026-12-03");
  assert.equal(JSON.stringify(stale), before, "reading an overview must never advance Night Audit");
});

test("overview date rolls over in the property's timezone, including DST and invalid legacy settings", () => {
  assert.equal(overviewDate(property, new Date("2026-12-03T18:29:59Z")), "2026-12-03");
  assert.equal(overviewDate(property, new Date("2026-12-03T18:30:00Z")), "2026-12-04");
  const london = { info: { timezone: "Europe/London" } };
  assert.equal(overviewDate(london, new Date("2026-07-01T23:30:00Z")), "2026-07-02");
  assert.equal(overviewDate(london, new Date("2026-12-01T23:30:00Z")), "2026-12-01");
  assert.equal(overviewDate({ info: { timezone: "Invalid/Legacy" } }, new Date("2026-12-02T20:00:00Z")), "2026-12-03");
});

test("room progress, in-house guests and readiness use live statuses and multi-room counts", () => {
  const bookings = [reservation({ rooms: [line, line] }), reservation({ status: "checked_in" }),
    reservation({ status: "checked_out", check_out: "2026-12-03" }),
    reservation({ status: "checked_in", check_in: "2026-12-01", check_out: "2026-12-03", rooms: [line, line] }),
    ...["cancelled", "no_show", "blocked"].map(status => reservation({ status, check_out: "2026-12-03" }))];
  const statuses = [["available", "clean"], ["available", "inspected"], ["available", "dirty"], ["available", "dirty"],
    ["available", "in_progress"], ["occupied", "dirty"], ["out_of_order", "clean"], ["maintenance", "clean"]];
  const result = buildFrontDeskOverview({ property, date: "2026-12-03", reservations: bookings, roomTypes: [
    { physical_rooms: statuses.map(([operational_status, housekeeping_status]) => ({ active: true, operational_status, housekeeping_status })) },
    { active: false, physical_rooms: [{ operational_status: "available", housekeeping_status: "clean" }] },
    { physical_rooms: [{ active: false, operational_status: "available", housekeeping_status: "clean" }] }
  ], unpaidBills: 1 });
  assert.deepEqual(result.arrivals, { total: 4, completed: 2, guests: 12 });
  assert.deepEqual(result.checkouts, { total: 3, completed: 1, deadline: "12:00", unpaid_bills: 1 });
  assert.deepEqual(result.in_house, { rooms: 1, total: 6, guests: 9 });
  assert.deepEqual(result.rooms_ready, { ready: 2, total: 8, dirty: 2, cleaning: 1, out_of_order: 1, maintenance: 1 });
  assert.ok(!JSON.stringify(result).includes("grand_total"));
});

test("empty property returns real zero counts and does not invent a checkout deadline", () => {
  const result = buildFrontDeskOverview({ property: { property_id: "empty" }, date: "2026-12-03" });
  assert.equal(result.arrivals.total, 0); assert.equal(result.rooms_ready.ready, 0);
  assert.equal(result.in_house.rooms, 0); assert.equal(result.checkouts.deadline, null);
  assert.deepEqual(result.rooms_now, []);
});

test("Rooms now exposes active room codes in numeric order with one authoritative status per room", () => {
  const room = (code, operational_status, housekeeping_status, extra = {}) => ({ _id: `id-${code}`, room_number: code, operational_status, housekeeping_status, ...extra });
  const rooms = [room("T10", "available", "clean"), room("T2", "available", "inspected"), room("T11", "available", "dirty"),
    room("T12", "available", "in_progress"), room("T13", "occupied", "dirty"), room("T14", "out_of_order", "dirty"),
    room("T15", "maintenance", "in_progress"), room("T16", "available", "clean", { active: false })];
  const before = JSON.stringify(rooms);
  const result = buildFrontDeskOverview({ property, date: "2026-12-03", roomTypes: [
    { physical_rooms: rooms }, { active: false, physical_rooms: [room("T17", "available", "dirty")] }
  ] });
  assert.deepEqual(result.rooms_now, [
    { id: "id-T2", code: "T2", status: "available" }, { id: "id-T10", code: "T10", status: "available" },
    { id: "id-T11", code: "T11", status: "dirty" }, { id: "id-T12", code: "T12", status: "in_progress" },
    { id: "id-T13", code: "T13", status: "occupied" }, { id: "id-T14", code: "T14", status: "out_of_order" },
    { id: "id-T15", code: "T15", status: "maintenance" }
  ]);
  assert.equal(result.rooms_now.length, result.rooms_ready.total);
  assert.equal(result.rooms_now.filter(room => room.status === "available").length, result.rooms_ready.ready);
  assert.equal(result.rooms_now.filter(room => room.status === "dirty").length, result.rooms_ready.dirty);
  assert.equal(result.rooms_now.filter(room => room.status === "occupied").length, result.in_house.rooms);
  assert.equal(JSON.stringify(rooms), before);
});

test("December 3 screenshot regression: stale audit does not hide today's checked-in arrival or departure bills", async t => {
  const stale = { ...property, business_date: new Date("2026-10-31T00:00:00Z") };
  const now = new Date("2026-12-03T06:00:00Z");
  const arriving = reservation({ status: "checked_in", rooms: [{ adults: 2, children: 0 }], check_in: new Date("2026-12-03"), check_out: new Date("2026-12-04") });
  const departing = [reservation({ check_in: new Date("2026-12-02"), check_out: new Date("2026-12-03") }), reservation({ check_in: new Date("2026-12-02"), check_out: new Date("2026-12-03") })];
  t.mock.method(Reservation, "find", filter => {
    assert.equal(filter.property_id, stale.property_id);
    assert.deepEqual(filter.$or[0].check_in, { $gte: new Date("2026-12-03"), $lt: new Date("2026-12-04") });
    assert.deepEqual(filter.$or[1].check_out, { $gte: new Date("2026-12-03"), $lt: new Date("2026-12-04") });
    return query([arriving, ...departing]);
  });
  t.mock.method(RoomType, "find", () => query([{ physical_rooms: [
    { operational_status: "occupied", housekeeping_status: "clean" },
    { operational_status: "available", housekeeping_status: "clean" },
    { operational_status: "available", housekeeping_status: "dirty" },
    { operational_status: "available", housekeeping_status: "dirty" }
  ] }]));
  t.mock.method(Invoice, "find", filter => {
    assert.deepEqual(filter.reservation_id.$in, departing.map(record => record._id));
    return query([{ _id: new mongoose.Types.ObjectId(), reservation_id: departing[0]._id, status: "issued", currency: "LKR", grand_total: 100 }]);
  });
  for (const Model of [Payment, Credit, Refund]) t.mock.method(Model, "find", () => query([]));
  const result = await getFrontDeskOverview(stale, { now });
  assert.equal(result.as_of, "2026-12-03"); assert.equal(result.timezone, "Asia/Colombo");
  assert.equal(result.generated_at, now.toISOString());
  assert.deepEqual(result.arrivals, { total: 1, completed: 1, guests: 2 });
  assert.deepEqual(result.checkouts, { total: 2, completed: 0, deadline: "12:00", unpaid_bills: 1 });
  assert.deepEqual(result.in_house, { rooms: 1, total: 4, guests: 2 });
  assert.equal(result.rooms_ready.ready, 1); assert.equal(result.rooms_ready.dirty, 2);
  assert.equal(stale.business_date.toISOString(), "2026-10-31T00:00:00.000Z");
});

test("unpaid bills reuse checkout credits, payments and refunds without leaking billing amounts", async t => {
  const booking = reservation({ check_out: "2026-12-03", check_in: "2026-12-02", status: "checked_in" });
  const invoiceId = new mongoose.Types.ObjectId();
  t.mock.method(Reservation, "find", filter => { assert.equal(filter.property_id, property.property_id); assert.deepEqual(filter.deleted_at, { $exists: false }); return query([booking]); });
  t.mock.method(RoomType, "find", filter => { assert.equal(filter.active, true); return query([]); });
  t.mock.method(Invoice, "find", filter => { assert.equal(filter.property_id, property.property_id); return query([{ _id: invoiceId, reservation_id: booking._id, status: "issued", currency: "LKR", grand_total: 100 }]); });
  let refunded = false;
  t.mock.method(Payment, "find", filter => { assert.equal(filter.property_id, property.property_id); return query([{ invoice_id: invoiceId, status: "posted", currency: "LKR", amount: 80 }]); });
  t.mock.method(Credit, "find", () => query([{ invoice_id: invoiceId, status: "issued", currency: "LKR", total_credit: 20 }]));
  t.mock.method(Refund, "find", () => query(refunded ? [{ invoice_id: invoiceId, status: "completed", currency: "LKR", amount: 10 }] : []));
  const now = new Date("2026-12-03T06:00:00Z");
  assert.equal((await getFrontDeskOverview(property, { now })).checkouts.unpaid_bills, 0);
  refunded = true;
  const result = await getFrontDeskOverview(property, { now });
  assert.equal(result.checkouts.unpaid_bills, 1);
  assert.ok(!JSON.stringify(result).includes("amount"));
});

test("HTTP overview is property scoped, Front Desk read-only and excludes restricted staff", async t => {
  process.env.JWT_SECRET = "overview-test-secret";
  const users = ["owner", "front_desk", "finance", "housekeeping", "outsider"].map(name => ({ _id: new mongoose.Types.ObjectId(), name, role: "user", email: `${name}@example.test` }));
  const [owner, desk, finance, housekeeping] = users;
  const record = new Property({ ...property, owner_id: owner._id, member_ids: [desk._id, finance._id, housekeeping._id],
    staff_roles: [desk, finance, housekeeping].map(user => ({ user_id: user._id, role: user.name, ...(user === housekeeping ? { attendant_id: new mongoose.Types.ObjectId() } : {}) })),
    info: { hotel_name: "Overview Hotel", address: "Test St", email: "hotel@example.test", country_code: "LK", timezone: "Asia/Colombo", check_out_time_to: "12:00" } });
  t.mock.method(User, "findById", id => query(users.find(user => String(user._id) === String(id))));
  t.mock.method(Property, "findOne", filter => query(filter.property_id === record.property_id ? record : null));
  t.mock.method(Reservation, "find", () => query([])); t.mock.method(RoomType, "find", () => query([]));
  const server = require("../app").app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (user, method = "GET", id = record.property_id) => fetch(`http://127.0.0.1:${server.address().port}/api/bookings/front-desk-overview?property_id=${id}`, { method, headers: { Authorization: `Bearer ${jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET)}` } });
  for (const user of [owner, desk]) {
    const response = await request(user); assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const overview = (await response.json()).overview;
    assert.equal(overview.as_of, overviewDate(record));
    assert.equal(overview.timezone, "Asia/Colombo");
  }
  for (const user of users.slice(2)) assert.equal((await request(user)).status, 403);
  assert.equal((await request(desk, "GET", "other-property")).status, 403);
  assert.equal((await request(desk, "POST")).status, 403);
});
