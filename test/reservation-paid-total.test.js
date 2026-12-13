const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const mongoose = require("mongoose");
const Reservation = require("../db_models/booking.model");
const Invoice = require("../db_models/invoice.model");
const RoomType = require("../db_models/rooms.model");
const BusinessBlock = require("../db_models/business-block.model");
const InventoryGuard = require("../db_models/inventory-guard.model");
const Audit = require("../db_models/booking-log.model");
const Guest = require("../db_models/guest.model");
const { RatePlan } = require("../db_models/rates.model");
const { MealAllocation } = require("../db_models/property.model");

test("reservation edits preserve server payment totals for every editing role", async (t) => {
  const propertyId = "paid-summary-test";
  const roomType = new RoomType({
    property_id: propertyId, name: "Standard", maximum_adults: 2,
    base_rate: 6500, currency: "LKR", physical_rooms: [{ room_number: "101" }]
  });
  const reservationId = new mongoose.Types.ObjectId();
  const stored = new Map();
  const logs = [];
  const session = { withTransaction: async (work) => work(), endSession: async () => {} };
  const query = (value) => ({
    sort() { return this; },
    session(actual) { if (actual) assert.equal(actual, session); return this; },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); }
  });
  function seed(currency, paid, total) {
    const value = new Reservation({
      _id: reservationId, property_id: propertyId, reservation_no: "RES-PAID",
      status: "confirmed", check_in: "2026-12-20", check_out: "2026-12-21", currency,
      booker: { name: "Test Guest", phone: "0771234567", email: "test@example.test", country: "Sri Lanka" },
      rooms: [{ room_type_id: roomType._id, room_type_name: roomType.name, adults: 1, currency,
        original_nightly_rate: total, effective_nightly_rate: total }],
      financial_summary: { room_total: total, grand_total: total, paid_total: paid }
    });
    stored.set(String(value._id), value.toObject());
    return value.toObject();
  }
  t.mock.method(mongoose, "startSession", async () => session);
  t.mock.method(InventoryGuard, "updateOne", async () => ({ matchedCount: 1, modifiedCount: 1 }));
  t.mock.method(Reservation, "findOne", (filter) => {
    const record = stored.get(String(filter._id));
    return query(record && record.property_id === filter.property_id ? new Reservation(record) : null);
  });
  t.mock.method(Reservation.prototype, "save", async function (options) {
    assert.equal(options.session, session);
    stored.set(String(this._id), this.toObject());
    return this;
  });
  t.mock.method(Reservation, "find", () => query([]));
  t.mock.method(RoomType, "find", () => query([roomType]));
  t.mock.method(BusinessBlock, "find", () => query([]));
  t.mock.method(RatePlan, "find", () => query([]));
  t.mock.method(MealAllocation, "find", () => query([]));
  t.mock.method(Invoice, "findOne", () => query({ status: "paid" }));
  t.mock.method(Audit, "create", async (values) => { logs.push(...values); return values; });
  t.mock.method(Guest, "findOneAndUpdate", async () => ({ _id: new mongoose.Types.ObjectId() }));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.propertyRole = req.get("x-test-role"); next(); });
  app.use("/bookings", require("../routes/bookings"));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  async function call(path, body, method = "PATCH", role = "owner", property = propertyId) {
    return fetch("http://127.0.0.1:" + server.address().port + "/bookings" + path, {
      method, headers: { "content-type": "application/json", "x-property-id": property, "x-test-role": role },
      body: JSON.stringify(body)
    });
  }
  const url = "/reservations/" + reservationId;
  for (const role of ["owner", "administrator", "front_desk"]) {
    await t.test(role + " cannot replace a receipt total using a stale or forged form", async () => {
      for (const [currency, paid, total] of [["LKR", 6500, 6500], ["LKR", 2500, 6500], ["USD", 100, 100], ["LKR", 6000, 6500], ["LKR", 0, 6500]]) {
        const before = seed(currency, paid, total);
        for (const stale of [0, 999999, -1, null, "not-a-number"]) {
          const res = await call(url, {
            booker: { ...before.booker, name: "Updated Test Guest" },
            reservation_remarks: "Save a form opened before the latest receipt",
            financial_summary: { room_total: total, grand_total: total, paid_total: stale }
          }, "PATCH", role);
          assert.equal(res.status, 200, await res.clone().text());
          const saved = (await res.json()).reservation;
          assert.equal(saved.financial_summary.paid_total, paid, currency + " latest paid total");
          assert.equal(saved.financial_summary.grand_total, total);
          assert.equal(saved.currency, currency);
          assert.equal(saved.booker.name, "Updated Test Guest");
          assert.equal(stored.get(String(reservationId)).financial_summary.paid_total, paid);
        }
      }
    });
  }
  await t.test("omitted financial fields and edits carrying only prices keep the paid balance", async () => {
    seed("LKR", 2500, 6500);
    for (const body of [{ reservation_remarks: "Contact-only edit" }, { financial_summary: { grand_total: 6500, room_total: 6500 } }]) {
      const res = await call(url, body);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal((await res.json()).reservation.financial_summary.paid_total, 2500);
    }
  });
  await t.test("a second employee saving after another receipt keeps the newer server value", async () => {
    const stale = seed("LKR", 2500, 6500);
    seed("LKR", 6500, 6500);
    const res = await call(url, { financial_summary: stale.financial_summary, guest_remarks: "Edited by second employee" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).reservation.financial_summary.paid_total, 6500);
  });
  await t.test("a stale pre-refund form cannot restore an older higher paid amount", async () => {
    seed("LKR", 5000, 6500);
    const res = await call(url, { financial_summary: { grand_total: 6500, paid_total: 6500 } });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).reservation.financial_summary.paid_total, 5000);
  });
  await t.test("the edit remains scoped to its property", async () => {
    seed("LKR", 6500, 6500);
    const res = await call(url, { financial_summary: { paid_total: 0 } }, "PATCH", "owner", "another-hotel");
    assert.equal(res.status, 404);
    assert.equal(stored.get(String(reservationId)).financial_summary.paid_total, 6500);
  });
  await t.test("an invalid financial summary cannot erase the recorded payment total", async () => {
    seed("LKR", 6500, 6500);
    for (const financial_summary of [null, [], "invalid"]) {
      const res = await call(url, { financial_summary });
      assert.equal(res.status, 400, await res.clone().text());
      assert.equal(stored.get(String(reservationId)).financial_summary.paid_total, 6500);
    }
  });
  await t.test("new bookings start unpaid even when an old client supplies a payment total", async () => {
    const before = seed("LKR", 0, 6500);
    for (const role of ["owner", "administrator"]) {
      const res = await call("/reservations", {
        ...before, _id: undefined, reservation_no: undefined, status: "tentative",
        financial_summary: { room_total: 6500, grand_total: 6500, paid_total: 6500 }
      }, "POST", role);
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal((await res.json()).reservation.financial_summary.paid_total, 0);
    }
  });
  assert.ok(logs.some((log) => log.action === "reservation_updated"));
});
