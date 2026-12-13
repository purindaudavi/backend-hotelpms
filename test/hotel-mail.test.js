const assert = require("node:assert/strict");
const test = require("node:test");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const nodemailer = require("nodemailer");
const User = require("../db_models/user.model");
const Property = require("../db_models/property.model");
const Reservation = require("../db_models/booking.model");
const EmailTemplate = require("../db_models/email-template.model");
const { EmailTemplateSettings } = require("../db_models/email-template.model");
const { hotelTemplateVariables } = require("../services/hotel-email.service");
const { DEFAULT_EMAIL_TEMPLATES } = require("../services/email-template.service");

test("guest emails and template previews use the authorized hotel in HTML, plain text and headers", async (t) => {
  process.env.JWT_SECRET = "hotel-mail-http-test";
  process.env.JWT_SECRET_REFRESH = "hotel-mail-refresh-test";
  process.env.MAIL_USER = "pms@example.test";
  const users = ["a", "b"].map((id) => ({ _id: new mongoose.Types.ObjectId(), name: "Owner " + id, email: id + "@example.test", role: "user" }));
  const hotels = [
    { property_id: "hotel-a", owner_id: users[0]._id, info: { hotel_name: "Palm & Sea Lodge", phone: "+94771234567", email: "palm@example.test", address: "Palm Street", country_code: "LK", home_currency: "LKR" } },
    { property_id: "hotel-b", owner_id: users[1]._id, info: { hotel_name: "Hill <View> Inn", phone: "+94772345678", email: "hill@example.test", address: "Hill Road", country_code: "LK", home_currency: "USD" } }
  ].map((data) => new Property(data));
  const reservations = hotels.map((hotel, index) => ({
    _id: new mongoose.Types.ObjectId(), property_id: hotel.property_id,
    reservation_no: "RES-" + index, currency: index ? "LKR" : "USD", financial_summary: { grand_total: 100 }
  }));
  let mode = "defaults", missingPhone = false, failDelivery = false, failSettings = false;
  const captured = [];
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
  t.mock.method(nodemailer, "createTransport", () => ({
    async sendMail(options) {
      if (failDelivery) throw new Error("Synthetic SMTP failure");
      const info = await stream.sendMail(options);
      captured.push({ options, raw: info.message.toString() });
      return { ...info, accepted: [options.to], rejected: [], response: "250 local test capture" };
    }
  }));
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  const query = (value) => ({
    select() { return this; }, sort() { return this; }, lean() { return this; },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); }
  });
  t.mock.method(User, "findById", (id) => query(users.find((user) => String(user._id) === String(id)) || null));
  t.mock.method(Property, "findOne", (filter) => {
    const hotel = hotels.find((item) => item.property_id === filter.property_id);
    if (!hotel) return query(null);
    if (!missingPhone) return query(hotel);
    const copy = new Property(hotel.toObject()); copy.info.phone = ""; return query(copy);
  });
  t.mock.method(Reservation, "findOne", (filter) => query(reservations.find((item) =>
    item.property_id === filter.property_id && String(item._id) === String(filter._id)) || null));
  t.mock.method(EmailTemplateSettings, "findOne", () => {
    if (failSettings) throw new Error("Synthetic template database failure");
    return query({ use_default_templates: mode === "defaults" });
  });
  const custom = (propertyId, category) => ({
    _id: "custom-" + category, property_id: propertyId, category, active: true,
    subject: "{{hotelName}} — {{reservationNo}}",
    blocks: [{ kind: "header", title: "Hello {{guestName}}", content: "{{hotelName}}\n{{hotelPhone}}\n{{hotelEmail}}\n{{currency}} {{totalAmount}}\nCUSTOM MESSAGE" }]
  });
  t.mock.method(EmailTemplate, "findOne", (filter) => query(mode === "custom" ? custom(filter.property_id, filter.category) : null));
  t.mock.method(EmailTemplate, "find", () => query([]));
  const { app } = require("../app");
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = "http://127.0.0.1:" + server.address().port + "/api";
  async function request(index, route, body, method = "POST", actor = index) {
    return fetch(base + route, {
      method,
      headers: { authorization: "Bearer " + jwt.sign({ id: String(users[actor]._id) }, process.env.JWT_SECRET),
        "x-property-id": hotels[index].property_id, "content-type": "application/json" },
      ...(method === "GET" ? {} : { body: JSON.stringify({ property_id: hotels[index].property_id, ...body }) })
    });
  }
  function payload(index) {
    const booking = reservations[index];
    return {
      reservation_id: String(booking._id), reservation: booking.reservation_no,
      mail: "guest-" + index + "@example.test", name: "<Guest & Co>", checkin: "2026-12-20", checkout: "2026-12-21",
      originalcheckin: "2026-12-20", originalcheckout: "2026-12-21", duration: "1", nights: "1",
      rooms: "Test Double — 101", total: "100.00", finaltotal: booking.currency + " 100.00",
      payment: "Paid", balance: booking.currency + " 0.00", sperequest: "None", spereq: "None",
      timelocation: "Wrong cached property address", wifiname: "Guest Wi-Fi", wifipwd: "test only",
      subject: "Stay information", message: "Synthetic guest message",
      currency: "GBP",
      template_variables: { hotelName: "Ronaka Airport Transit Hotel", hotelPhone: "+94 70 355 1340",
        hotelEmail: "wrong@example.test", hotelAddress: "Wrong address", currency: "GBP" }
    };
  }
  const categories = Object.keys(DEFAULT_EMAIL_TEMPLATES);
  for (const selected of ["defaults", "missing-custom", "custom"]) {
    for (let index = 0; index < hotels.length; index++) {
      await t.test(selected + " for " + hotels[index].property_id, async () => {
        mode = selected;
        for (const category of categories) {
          const response = await request(index, "/mail/" + (category === "reminder" ? "remind" : category), payload(index));
          assert.equal(response.status, 200, await response.clone().text());
          assert.equal((await response.json()).delivery.status, "accepted");
          const { options, raw } = captured.at(-1);
          const hotel = hotels[index].info, booking = reservations[index], other = hotels[1 - index].info;
          assert.equal(options.from.name, hotel.hotel_name);
          assert.equal(options.from.address, "pms@example.test");
          assert.equal(options.replyTo, hotel.email);
          assert.ok(options.text.includes(hotel.hotel_name));
          assert.ok(options.text.includes(hotel.phone));
          assert.ok(options.text.includes(hotel.email));
          assert.ok(!options.text.includes(other.hotel_name));
          assert.doesNotMatch(options.html + options.text, /Ronaka|70 355 1340|wrong@example\.test|Wrong address/);
          assert.match(options.html, /&lt;Guest &amp; Co&gt;/);
          assert.ok(options.text.includes("<Guest & Co>"));
          assert.match(raw, /Content-Type: multipart\/alternative/);
          if (selected === "custom" || ["confirmation", "check-out", "no-show"].includes(category)) {
            assert.ok(options.text.includes(booking.currency + " 100.00"));
            assert.doesNotMatch(options.text, /LKR USD|USD LKR|GBP 100/);
          }
          if (selected === "custom") {
            assert.ok(options.text.includes("CUSTOM MESSAGE"));
            assert.ok(options.html.includes("CUSTOM MESSAGE"));
            assert.ok(options.subject.includes(hotel.hotel_name));
          }
          if (category === "check-in" && selected !== "custom") assert.ok(options.text.includes(hotel.address));
        }
      });
    }
  }
  await t.test("default template preview uses the same current property identity", async () => {
    for (let index = 0; index < hotels.length; index++) {
      const res = await request(index, "/email-templates", null, "GET");
      assert.equal(res.status, 200, await res.clone().text());
      const data = await res.json();
      assert.equal(data.previewVariables.hotelName, hotels[index].info.hotel_name);
      assert.equal(data.previewVariables.currency, hotels[index].info.home_currency);
      assert.equal(data.defaults.length, 7);
    }
  });
  await t.test("missing phone falls back to the hotel's email address", async () => {
    mode = "defaults"; missingPhone = true;
    const res = await request(0, "/mail/check-out", payload(0));
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok(captured.at(-1).options.text.includes("palm@example.test"));
    assert.doesNotMatch(captured.at(-1).options.text, /undefined|null|70 355 1340/);
    missingPhone = false;
    assert.equal(hotelTemplateVariables({ info: { hotel_name: "Minimal Hotel" } }).hotelContact, "the front desk");
  });
  await t.test("legacy currency-prefixed amounts are rendered once", async () => {
    const body = payload(0); delete body.reservation_id; delete body.currency; delete body.template_variables;
    body.finaltotal = "USD 100.00";
    const res = await request(0, "/mail/check-out", body);
    assert.equal(res.status, 200, await res.clone().text());
    assert.match(captured.at(-1).options.text, /Final total: USD 100\.00/);
    assert.doesNotMatch(captured.at(-1).options.html, /LKR USD|USD USD/);
  });
  await t.test("zero totals are valid and email currency comes from the scoped reservation", async () => {
    const body = payload(0); body.total = 0; body.finaltotal = 0;
    const res = await request(0, "/mail/check-out", body);
    assert.equal(res.status, 200, await res.clone().text());
    assert.match(captured.at(-1).options.text, /Final total: USD 0\.00/);
  });
  await t.test("property and reservation mismatches are blocked before sending", async () => {
    const before = captured.length;
    assert.equal((await request(1, "/mail/check-out", payload(1), "POST", 0)).status, 403);
    assert.equal((await request(0, "/mail/check-out", { ...payload(0), reservation_id: String(reservations[1]._id) })).status, 404);
    assert.equal((await request(0, "/mail/check-out", { ...payload(0), reservation_id: "invalid" })).status, 400);
    assert.equal(captured.length, before);
  });
  await t.test("invalid requests and a contradictory currency prefix cannot send mail", async () => {
    const before = captured.length;
    assert.equal((await request(0, "/mail/check-out", { ...payload(0), finaltotal: "LKR 100.00", total: undefined })).status, 400);
    assert.equal((await request(0, "/mail/check-out", { ...payload(0), mail: "" })).status, 400);
    assert.equal(captured.length, before);
  });
  await t.test("template and delivery failures are reported without sending a fallback email", async () => {
    const before = captured.length;
    failSettings = true;
    assert.equal((await request(0, "/mail/check-out", payload(0))).status, 500);
    failSettings = false; failDelivery = true;
    assert.equal((await request(0, "/mail/check-out", payload(0))).status, 500);
    failDelivery = false;
    assert.equal(captured.length, before);
  });
});
