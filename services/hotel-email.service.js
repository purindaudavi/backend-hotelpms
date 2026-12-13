const mongoose = require("mongoose");
const Reservation = require("../db_models/booking.model");

function hotelTemplateVariables(property) {
  const info = property?.info || {};
  const hotelName = String(info.hotel_name || "").trim() || "Your hotel";
  const hotelPhone = String(info.phone || "").trim();
  const hotelEmail = String(info.email || "").trim();
  const hotelAddress = String(info.address || "").trim();
  const from = info.check_in_time_from, to = info.check_in_time_to;
  const times = [from, to].filter(Boolean).join(" to ") + (from && to && to < from ? " (next day)" : "");
  return {
    hotelName, hotelPhone, hotelEmail, hotelAddress,
    hotelContact: [hotelPhone, hotelEmail].filter(Boolean).join(" / ") || "the front desk",
    currency: String(info.home_currency || "LKR").trim().toUpperCase(),
    timeLocation: [times, hotelAddress].filter(Boolean).join(" - ") || "Contact the front desk"
  };
}

async function hotelEmailVariables(req, category) {
  const property = req.authorizedProperty;
  if (!property?.property_id) throw httpError(403, "Select an authorized property before sending email.");
  const body = req.body || {};
  const supplied = body.template_variables && typeof body.template_variables === "object" && !Array.isArray(body.template_variables)
    ? body.template_variables : {};
  const brand = hotelTemplateVariables(property);
  let reservation;
  if (body.reservation_id) {
    if (!mongoose.isValidObjectId(body.reservation_id)) throw httpError(400, "reservation_id must identify a saved reservation.");
    reservation = await Reservation.findOne({ _id: body.reservation_id, property_id: property.property_id }).lean();
    if (!reservation) throw httpError(404, "Reservation not found at this property.");
  }
  const amount = supplied.totalAmount ?? (category === "check-out" ? body.finaltotal : body.total) ?? reservation?.financial_summary?.grand_total ?? "";
  const prefix = String(amount).trim().match(/^([A-Za-z]{3})\s+(?=[\d+-])/);
  const currency = String(reservation?.currency || body.currency || supplied.currency || prefix?.[1] || brand.currency).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw httpError(400, "Email currency must be a three-letter currency code.");
  return {
    ...supplied,
    ...brand,
    currency,
    guestName: supplied.guestName ?? body.name ?? "Guest",
    guestEmail: supplied.guestEmail ?? body.mail ?? "",
    reservationNo: reservation?.reservation_no ?? supplied.reservationNo ?? body.reservation ?? "",
    bookingSource: supplied.bookingSource ?? body.bookingsource ?? body.boookingsource ?? "Direct",
    payment: supplied.payment ?? body.payment ?? body.balance ?? "Not specified",
    checkInDate: supplied.checkInDate ?? body.checkin ?? body.originalcheckin ?? "",
    checkOutDate: supplied.checkOutDate ?? body.checkout ?? body.originalcheckout ?? "",
    nights: supplied.nights ?? body.nights ?? body.duration ?? "",
    roomsCount: supplied.roomsCount ?? body.rooms ?? "Not assigned",
    totalAmount: amount === "" ? "" : emailAmount(amount, currency),
    specialRequests: supplied.specialRequests ?? body.sperequest ?? body.spereq ?? "None",
    wifiName: supplied.wifiName ?? body.wifiname ?? "",
    wifiPassword: supplied.wifiPassword ?? body.wifipwd ?? "",
    subject: supplied.subject ?? body.subject ?? "General Information",
    message: supplied.message ?? body.message ?? "This is a general notification."
  };
}

function emailAmount(value, currency) {
  const text = String(value).trim();
  const prefixed = text.match(/^([A-Za-z]{3})\s+(.+)$/);
  if (prefixed && prefixed[1].toUpperCase() !== currency) {
    throw httpError(400, "Email total must use the reservation's currency.");
  }
  const amount = Number((prefixed ? prefixed[2] : text).replaceAll(",", ""));
  if (!Number.isFinite(amount) || amount < 0) throw httpError(400, "Email total must be a valid non-negative amount.");
  return amount.toFixed(2);
}

function httpError(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }

module.exports = { hotelEmailVariables, hotelTemplateVariables };
