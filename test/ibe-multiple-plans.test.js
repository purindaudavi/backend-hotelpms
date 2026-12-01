const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const Property = require("../db_models/property.model");
const { MealAllocation } = Property;
const RoomType = require("../db_models/rooms.model");
const { RatePlan, DailyRate } = require("../db_models/rates.model");
const Settings = require("../db_models/ibe-settings.model");
const Reservation = require("../db_models/booking.model");
const Invoice = require("../db_models/invoice.model");
const { searchPublicRooms, createPublicBooking } = require("../services/public-ibe.service");

// Run against the disposable local replica set only, never the configured hotel database.
const uri = process.env.IBE_TEST_MONGO_URI;
test("multiple website plans share inventory and preserve chosen prices, meals and invoices", { skip: !uri }, async (t) => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/ibe_multi_test\?/);
  await mongoose.connect(uri);
  t.after(() => mongoose.disconnect());
  const propertyId = "ibe-multi-test";
  const models = [Property, MealAllocation, RoomType, RatePlan, DailyRate, Settings, Reservation, Invoice,
    require("../db_models/guest.model"), require("../db_models/booking-log.model"),
    require("../db_models/inventory-guard.model"), require("../db_models/document-counter.model"),
    require("../db_models/financial-transaction.model")];
  for (const model of models) await model.init();
  await Property.collection.insertOne({ property_id: propertyId, status: "active", info: {
    hotel_name: "Test Hotel", timezone: "UTC", home_currency: "LKR"
  } });
  const today = new Date().toISOString().slice(0, 10);
  const date = (days) => new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
  const rooms = [];
  for (const name of ["Deluxe", "Standard"]) rooms.push(await RoomType.create({
    property_id: propertyId, name, base_rate: 6500, maximum_adults: 2, included_adults: 2,
    currency: "LKR", physical_rooms: [{ room_number: name === "Deluxe" ? "D1" : "S1" }]
  }));
  const allocation = await MealAllocation.create({ property_id: propertyId, name: "Standard Breakfast",
    meal_plan: "Bed & Breakfast", currency: "LKR", adult_amounts: { breakfast: 500 },
    valid_from: today, valid_to: date(365) });
  const plans = [];
  for (const [name, code, meal, amount] of [["Room only", "RO", "Room Only", 6500], ["Bed & Breakfast", "BB", "Bed & Breakfast", 7500]]) {
    plans.push(await RatePlan.create({ property_id: propertyId, name, code, meal_plan: meal, currency: "LKR",
      meal_allocation_id: meal === "Room Only" ? null : allocation._id,
      valid_from: today, valid_to: date(365), cancellation_policy: name + " terms",
      room_type_rates: rooms.map((room, i) => ({ room_type_id: room._id, amount: amount + (i === 0 ? 3000 : 0) })) }));
  }
  const [ro, bb] = plans;
  const selectedIds = plans.map((plan) => String(plan._id));
  const baseSettings = { publicRatePlanIds: selectedIds, publicRatePlanId: selectedIds[0],
    config: { ibeActive: true, payAtProperty: true }, policies: {}, minStayRules: {} };
  await Settings.create({ _id: propertyId, version: 1, settings: baseSettings });
  const stay = { checkIn: date(2), checkOut: date(4), adults: 2, children: 0 };
  const search = () => searchPublicRooms(propertyId, stay);
  const payload = (offer, requestKey = randomUUID()) => ({ ...stay, roomTypeId: offer.roomTypeId,
    ratePlanId: offer.ratePlanId, offerKey: offer.offerKey, requestKey,
    guest: { name: "IBE Test Guest", email: "ibe-test@example.test", phone: "+94711112222", country: "Sri Lanka" } });

  await t.test("two room types each expose both selected plans and distinct prices", async () => {
    const { offers } = await search();
    assert.equal(offers.length, 4);
    for (const room of rooms) assert.deepEqual(offers.filter((offer) => offer.roomTypeId === String(room._id)).map((offer) => offer.ratePlanId), selectedIds);
    assert.deepEqual(offers.filter((offer) => offer.roomName === "Standard").map((offer) => [offer.ratePlanName, offer.mealPlan, offer.total]),
      [["Room only", "Room Only", 13000], ["Bed & Breakfast", "Bed & Breakfast", 15000]]);
  });
  await t.test("foreign or unchecked plans and ambiguous booking requests cannot be submitted", async () => {
    const { offers } = await search();
    const input = payload(offers[0]);
    await assert.rejects(createPublicBooking(propertyId, { ...input, ratePlanId: new mongoose.Types.ObjectId().toString() }), { statusCode: 409 });
    const { ratePlanId: _id, ...ambiguous } = input;
    await assert.rejects(createPublicBooking(propertyId, ambiguous), { statusCode: 400 });
    await assert.rejects(searchPublicRooms("another-hotel", stay), { statusCode: 404 });
  });
  await t.test("unpublishing or disabling a plan removes its offers and rejects a previous selection", async () => {
    const offer = (await search()).offers.find((offer) => offer.ratePlanId === String(bb._id));
    await Settings.updateOne({ _id: propertyId }, { $set: { "settings.publicRatePlanIds": [String(ro._id)] } });
    assert.ok((await search()).offers.every((item) => item.ratePlanId === String(ro._id)));
    await assert.rejects(createPublicBooking(propertyId, payload(offer)), { statusCode: 409 });
    await Settings.updateOne({ _id: propertyId }, { $set: { "settings.publicRatePlanIds": selectedIds } });
    await RatePlan.updateOne({ _id: bb._id }, { $set: { active: false } });
    assert.ok((await search()).offers.every((item) => item.ratePlanId === String(ro._id)));
    await assert.rejects(createPublicBooking(propertyId, payload(offer)), { statusCode: 409 });
    await RatePlan.updateOne({ _id: bb._id }, { $set: { active: true } });
  });
  await t.test("a legacy single-plan setting still exposes that plan without a database migration", async () => {
    await Settings.updateOne({ _id: propertyId }, { $unset: { "settings.publicRatePlanIds": "" } });
    const { offers } = await search();
    assert.equal(offers.length, 2);
    assert.ok(offers.every((item) => item.ratePlanId === String(ro._id)));
    await Settings.updateOne({ _id: propertyId }, { $set: { "settings.publicRatePlanIds": selectedIds } });
  });
  await t.test("meal allocation changes invalidate a previously displayed offer", async () => {
    const offer = (await search()).offers.find((offer) => offer.ratePlanId === String(bb._id));
    await MealAllocation.updateOne({ _id: allocation._id }, { $set: { "adult_amounts.breakfast": 600 } });
    await assert.rejects(createPublicBooking(propertyId, payload(offer)), { statusCode: 409 });
    await MealAllocation.updateOne({ _id: allocation._id }, { $set: { "adult_amounts.breakfast": 500 } });
  });
  await t.test("meal-inclusive booking saves the plan and exact nightly meal split, with safe retries", async () => {
    await DailyRate.create({ property_id: propertyId, rate_plan_id: bb._id, room_type_id: rooms[1]._id, date: date(3), amount: 8000 });
    const offer = (await search()).offers.find((offer) => offer.roomName === "Standard" && offer.ratePlanId === String(bb._id));
    assert.equal(offer.total, 15500);
    const input = payload(offer);
    const result = await createPublicBooking(propertyId, input);
    assert.equal(result.created, true);
    assert.equal(result.booking.ratePlanName, "Bed & Breakfast");
    const retry = await createPublicBooking(propertyId, input);
    assert.equal(retry.created, false);
    assert.equal(retry.booking.reference, result.booking.reference);
    const reservation = await Reservation.findOne({ reservation_no: result.booking.reference });
    assert.equal(reservation.meal_plan, "Bed & Breakfast");
    assert.equal(String(reservation.rooms[0].rate_plan_id), String(bb._id));
    assert.equal(reservation.rooms[0].meal_allocation_snapshot.adult_amounts.breakfast, 500);
    const invoice = await Invoice.findOne({ reservation_id: reservation._id });
    assert.equal(invoice.grand_total, 15500);
    assert.equal(invoice.paid_amount, 0);
    assert.deepEqual(invoice.line_items.map((line) => [line.source_type, line.unit_price]),
      [["accommodation", 6500], ["meal", 1000], ["accommodation", 7000], ["meal", 1000]]);
    assert.ok(invoice.line_items.every((line) => line.exact_service_date));
    assert.equal(await Invoice.countDocuments({ reservation_id: reservation._id }), 1);
    assert.deepEqual((await search()).offers.map((offer) => offer.roomName), ["Deluxe", "Deluxe"]);
  });
  await t.test("concurrent bookings on different plans cannot sell the same last room twice", async () => {
    const { offers } = await search();
    const results = await Promise.allSettled(offers.map((offer) => createPublicBooking(propertyId, payload(offer))));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const failed = results.find((result) => result.status === "rejected");
    assert.equal(failed.reason.statusCode, 409);
    assert.deepEqual((await search()).offers, []);
  });
  await t.test("empty selection overrides the legacy ID and hides the booking page", async () => {
    await Settings.updateOne({ _id: propertyId }, { $set: { "settings.publicRatePlanIds": [] } });
    await assert.rejects(search(), { statusCode: 404 });
  });
});
