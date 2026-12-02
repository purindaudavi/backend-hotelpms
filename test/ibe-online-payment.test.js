const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHash } = require("node:crypto");
const mongoose = require("mongoose");
const express = require("express");
const Property = require("../db_models/property.model");
const RoomType = require("../db_models/rooms.model");
const { RatePlan, DailyRate } = require("../db_models/rates.model");
const Settings = require("../db_models/ibe-settings.model");
const Reservation = require("../db_models/booking.model");
const Invoice = require("../db_models/invoice.model");
const Payment = require("../db_models/reservation-payment.model");
const Event = require("../db_models/ibe-payment-event.model");
const Key = require("../db_models/ibe-website-key.model");
const Transaction = require("../db_models/financial-transaction.model");
const { searchPublicRooms, createPublicBooking, publicPropertyDetails } = require("../services/public-ibe.service");
const { updateWebsitePayment, expireWebsitePaymentHolds, parseUpdate } = require("../services/ibe-payment.service");
const { assertOnlineBookingMutable } = require("../services/ibe-payment-state.service");

test("online payment holds, authenticated reports and expiry are transactional", { skip: !process.env.IBE_TEST_MONGO_URI }, async (t) => {
  assert.match(process.env.IBE_TEST_MONGO_URI, /^mongodb:\/\/127\.0\.0\.1:\d+\/ibe_multi_test\?/);
  await mongoose.connect(process.env.IBE_TEST_MONGO_URI);
  t.after(() => mongoose.disconnect());
  const models = [Property, Property.MealAllocation, RoomType, RatePlan, DailyRate, Settings, Reservation, Invoice, Payment, Event, Key, Transaction,
    require("../db_models/guest.model"), require("../db_models/booking-log.model"), require("../db_models/inventory-guard.model"),
    require("../db_models/document-counter.model"), require("../db_models/credit-note.model"), require("../db_models/refund.model")];
  for (const model of models) await model.init();
  const propertyId = "online-payment-test";
  await Property.collection.insertOne({ property_id: propertyId, status: "active", info: { hotel_name: "Payment Test Hotel", timezone: "UTC", home_currency: "LKR" } });
  const room = await RoomType.create({ property_id: propertyId, name: "Online Standard", base_rate: 6500, maximum_adults: 2, included_adults: 2, currency: "LKR", physical_rooms: [{ room_number: "O1" }] });
  const today = new Date().toISOString().slice(0, 10);
  const date = days => new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
  const allocation = await Property.MealAllocation.create({ property_id: propertyId, name: "Breakfast", meal_plan: "Bed & Breakfast", currency: "LKR", adult_amounts: { breakfast: 500 }, valid_from: today, valid_to: date(365) });
  const plan = await RatePlan.create({ property_id: propertyId, name: "Breakfast plan", code: "ON-BB", meal_plan: "Bed & Breakfast", currency: "LKR", cancellation_policy: "Free cancellation before arrival.", meal_allocation_id: allocation._id, valid_from: today, valid_to: date(365), room_type_rates: [{ room_type_id: room._id, amount: 7500 }] });
  await Settings.create({ _id: propertyId, version: 1, settings: { publicRatePlanIds: [String(plan._id)], config: { ibeActive: true, payOnline: true, payAtProperty: false } } });
  const secret = "ibe_" + randomBytes(12).toString("hex") + "." + randomBytes(32).toString("base64url");
  const integration = { id: secret.slice(4, 28), name: "Hotel server" };
  await Key.create({ _id: propertyId, key_id: integration.id, key_hash: createHash("sha256").update(secret).digest("hex"), name: "Hotel server", website_origin: "https://hotel.example.test", created_by: new mongoose.Types.ObjectId() });
  let day = 2;
  async function hold() {
    const stay = { checkIn: date(day), checkOut: date(day + 2), adults: 2, children: 0 };
    day += 3;
    const offer = (await searchPublicRooms(propertyId, stay)).offers[0];
    const input = { ...stay, roomTypeId: offer.roomTypeId, ratePlanId: offer.ratePlanId, offerKey: offer.offerKey, requestKey: randomUUID(), guest: { name: "Online Guest", email: "online@example.test", phone: "0711112222", country: "Sri Lanka" } };
    const result = await createPublicBooking(propertyId, input);
    return { ...result, stay, input, record: await Reservation.findOne({ reservation_no: result.booking.reference }) };
  }
  const paid = (reference = randomUUID()) => ({ eventId: randomUUID(), provider: "example-gateway", status: "paid", reference, amount: 15000, currency: "LKR" });
  const send = (entry, payload, now) => updateWebsitePayment(propertyId, entry.booking.reference, payload, integration, now);
  const serverApp = express();
  serverApp.use("/api/public/ibe", require("../routes/public-ibe"));
  const server = serverApp.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = reference => `http://127.0.0.1:${server.address().port}/api/public/ibe/${propertyId}/bookings/${reference}/payment-status`;
  const report = (entry, payload, key = secret) => fetch(endpoint(entry.booking.reference), { method: "POST", headers: { "content-type": "application/json", ...(key ? { "X-IBE-API-Key": key } : {}) }, body: JSON.stringify(payload) });

  await t.test("holds inventory for two hours, issues no invoice and keeps booking retries stable", async () => {
    assert.equal((await publicPropertyDetails(propertyId)).paymentMode, "online");
    const entry = await hold();
    assert.equal(entry.booking.status, "tentative");
    assert.equal(entry.booking.payment.status, "pending");
    assert.ok(Math.abs(Date.parse(entry.booking.payment.expiresAt) - entry.record.created_at.getTime() - 7200000) < 3000);
    assert.equal(await Invoice.countDocuments({ reservation_id: entry.record._id }), 0);
    assert.deepEqual((await searchPublicRooms(propertyId, entry.stay)).offers, []);
    assert.equal((await createPublicBooking(propertyId, entry.input)).booking.reference, entry.booking.reference);
    assert.throws(() => assertOnlineBookingMutable(entry.record), { statusCode: 409 });
    assert.equal((await report(entry, paid(), null)).status, 401);
    assert.equal((await report(entry, { ...paid(), amount: 14000 })).status, 409);
    assert.equal((await report(entry, { ...paid(), currency: "USD" })).status, 409);
    assert.equal(await Payment.countDocuments({ reservation_id: entry.record._id }), 0);
  });
  await t.test("success issues exact meal-inclusive invoice and posts money only once, including simultaneous/relabelled retries", async () => {
    const entry = await hold(), input = paid();
    const responses = await Promise.all([report(entry, input), report(entry, input)]);
    assert.deepEqual(responses.map(r => r.status), [200, 200]);
    assert.equal((await responses[0].json()).outcome, "paid");
    assert.equal((await send(entry, { ...input, eventId: randomUUID() })).outcome, "paid");
    const record = await Reservation.findById(entry.record._id);
    assert.equal(record.status, "confirmed");
    assert.equal(record.financial_summary.paid_total, 15000);
    const invoice = await Invoice.findOne({ reservation_id: record._id });
    assert.equal(invoice.status, "paid");
    assert.equal(invoice.grand_total, 15000);
    assert.deepEqual(invoice.line_items.map(l => [l.source_type, l.unit_price]), [["accommodation", 6500], ["meal", 1000], ["accommodation", 6500], ["meal", 1000]]);
    assert.equal(await Payment.countDocuments({ reservation_id: record._id }), 1);
    assert.equal(await Transaction.countDocuments({ reservation_id: record._id, direction: "in" }), 1);
    await assert.rejects(send(entry, { ...input, status: "failed" }), { statusCode: 409 });
    const other = await hold();
    await assert.rejects(send(other, { ...input, eventId: randomUUID() }), { statusCode: 409 });
    const failed = { eventId: randomUUID(), provider: "example-gateway", status: "failed" };
    await send(entry, failed);
    assert.equal((await Reservation.findById(record._id)).status, "confirmed");
  });
  await t.test("failed attempts keep the deadline, expiry releases rooms, never creates a receivable", async () => {
    const entry = await hold();
    await send(entry, { eventId: randomUUID(), provider: "example-gateway", status: "failed" });
    assert.equal((await Reservation.findById(entry.record._id)).website_payment.expires_at.getTime(), entry.record.website_payment.expires_at.getTime());
    const expiredTime = new Date(Date.now() - 1000);
    await Reservation.updateOne({ _id: entry.record._id }, { $set: { "website_payment.expires_at": expiredTime } });
    await Promise.all([expireWebsitePaymentHolds(), expireWebsitePaymentHolds()]);
    const record = await Reservation.findById(entry.record._id);
    assert.equal(record.status, "cancelled");
    assert.equal(record.website_payment.status, "expired");
    assert.equal((await searchPublicRooms(propertyId, entry.stay)).offers.length, 1);
    assert.equal(await Invoice.countDocuments({ reservation_id: record._id }), 0);
    const audit = require("../db_models/booking-log.model");
    assert.equal(await audit.countDocuments({ entity_id: record._id, action: "website_payment_hold_expired" }), 1);
    const response = await report(entry, paid());
    assert.equal(response.status, 202);
    assert.equal((await response.json()).payment.needsReview, true);
    assert.equal((await Reservation.findById(record._id)).status, "cancelled");
    assert.equal(await Payment.countDocuments({ reservation_id: record._id }), 0);
    const notices = await require("../services/notification.service").listPropertyNotifications(propertyId, 30, "owner");
    assert.ok(notices.some(n => n.type === "website_payment_review" && n.reference === entry.booking.reference));
  });
  await t.test("deadline is enforced even before the job tick, and cleanup cannot undo a simultaneous successful payment", async () => {
    const expired = await hold();
    await Reservation.updateOne({ _id: expired.record._id }, { $set: { "website_payment.expires_at": new Date(Date.now() - 1000) } });
    assert.equal((await send(expired, paid())).outcome, "review_required");
    const live = await hold();
    await Promise.all([send(live, paid()), expireWebsitePaymentHolds()]);
    assert.equal((await Reservation.findById(live.record._id)).status, "confirmed");
    assert.equal((await expireWebsitePaymentHolds()).expired, 0);
  });
  await t.test("payment write failure rolls back confirmation, invoice and cash together, then retries safely", async () => {
    const entry = await hold(), input = paid();
    const stub = t.mock.method(Payment, "create", async () => { throw new Error("Injected payment write failure"); });
    try { await assert.rejects(send(entry, input), /Injected payment write failure/); }
    finally { stub.mock.restore(); }
    assert.equal((await Reservation.findById(entry.record._id)).status, "tentative");
    assert.equal(await Invoice.countDocuments({ reservation_id: entry.record._id }), 0);
    assert.equal(await Transaction.countDocuments({ reservation_id: entry.record._id }), 0);
    assert.equal(await Event.countDocuments({ event_id: input.eventId }), 0);
    assert.equal((await send(entry, input)).outcome, "paid");
    assert.equal(await Payment.countDocuments({ reservation_id: entry.record._id }), 1);
  });
  await t.test("one bounded batch handles many persisted holds, respecting each booking's own deadline", async () => {
    const entry = await hold();
    const snapshot = entry.record.toObject();
    delete snapshot._id; delete snapshot.__v;
    const now = new Date();
    await Reservation.collection.insertMany(Array.from({ length: 65 }, (_, i) => ({ ...snapshot,
      property_id: "batch-payment-test", reservation_no: `RES-BATCH-${i}`,
      website_payment: { mode: "online", status: "pending", expires_at: new Date(now.getTime() + (i < 60 ? -1000 : 3600000)) }
    })));
    const first = await expireWebsitePaymentHolds({ now, batchSize: 20 });
    assert.equal(first.checked, 20); assert.equal(first.expired, 20);
    assert.equal(await Reservation.countDocuments({ property_id: "batch-payment-test", status: "cancelled" }), 20);
    const second = await expireWebsitePaymentHolds({ now });
    assert.equal(second.checked, 40); assert.equal(second.expired, 40);
    assert.equal(await Reservation.countDocuments({ property_id: "batch-payment-test", status: "tentative" }), 5);
    assert.equal(await Invoice.countDocuments({ property_id: "batch-payment-test" }), 0);
    assert.equal((await expireWebsitePaymentHolds({ now })).expired, 0);
  });
  await t.test("a revoked key, foreign property or browser-supplied status cannot bypass authorization", async () => {
    const entry = await hold();
    await assert.rejects(updateWebsitePayment("foreign-property", entry.booking.reference, paid(), integration), { statusCode: 401 });
    await Key.updateOne({ _id: propertyId }, { $set: { revoked_at: new Date() } });
    assert.equal((await report(entry, paid())).status, 401);
    await assert.rejects(send(entry, paid()), { statusCode: 401 });
    await Key.updateOne({ _id: propertyId }, { $set: { revoked_at: null } });
    await Property.updateOne({ property_id: propertyId }, { $set: { status: "archived" } });
    assert.equal((await send(entry, paid())).outcome, "review_required");
    assert.notEqual((await Reservation.findById(entry.record._id)).status, "confirmed");
  });
});

test("website payment reports reject malformed, negative, imprecise and untrusted values", () => {
  const valid = { eventId: "event-1", provider: "gateway", status: "paid", reference: "ref-1", amount: 6500, currency: "LKR" };
  for (const patch of [{ amount: -1 }, { amount: 0 }, { amount: "6500" }, { amount: 6500.001 }, { currency: "LK" }, { status: "confirmed" }, { eventId: "" }, { reference: "bad\nvalue" }, { paidAt: "2026-12-01T12:00:00" }]) {
    assert.throws(() => parseUpdate({ ...valid, ...patch }), { statusCode: 400 });
  }
  assert.deepEqual(parseUpdate({ eventId: "waiting-1", provider: "GATEWAY", status: "pending" }), { eventId: "waiting-1", provider: "gateway", status: "pending" });
});
