const Reservation = require("../db_models/booking.model");
const RoomType = require("../db_models/rooms.model");
const Invoice = require("../db_models/invoice.model");
const Payment = require("../db_models/reservation-payment.model");
const Credit = require("../db_models/credit-note.model");
const Refund = require("../db_models/refund.model");
const { buildCheckoutReview } = require("./checkout-review.service");
const { timezoneFor } = require("./activity-log.service");

const key = value => value ? new Date(value).toISOString().slice(0, 10) : "";
const countRooms = records => records.reduce((sum, record) => sum + (record.rooms || []).length, 0);
const countGuests = records => records.reduce((sum, record) => sum + (record.rooms || []).reduce((n, room) => n + Number(room.adults || 0) + Number(room.children || 0), 0), 0);

function currentRoomStatus(room) {
  if (room.operational_status === "out_of_order") return "out_of_order";
  if (room.operational_status === "maintenance") return "maintenance";
  if (room.operational_status === "occupied") return "occupied";
  if (room.housekeeping_status === "in_progress") return "in_progress";
  if (room.housekeeping_status === "dirty") return "dirty";
  return "available";
}

function overviewDate(property, now = new Date()) {
  // Daily Front Desk operations follow the property's local calendar today.
  // business_date belongs to Night Audit and may intentionally be an older day.
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezoneFor(property), year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

async function getFrontDeskOverview(property, { now = new Date() } = {}) {
  const date = overviewDate(property, now), day = new Date(date + "T00:00:00Z");
  const nextDay = new Date(day.getTime() + 86400000);
  const [reservations, roomTypes] = await Promise.all([
    Reservation.find({ property_id: property.property_id, deleted_at: { $exists: false },
      status: { $in: ["tentative", "confirmed", "checked_in", "checked_out"] },
      $or: [{ check_in: { $gte: day, $lt: nextDay } }, { check_out: { $gte: day, $lt: nextDay } }, { status: "checked_in" }]
    }).select("status check_in check_out checked_in_at rooms currency financial_summary reservation_no").lean(),
    RoomType.find({ property_id: property.property_id, active: true }).select("physical_rooms").lean()
  ]);
  const departures = reservations.filter(record => key(record.check_out) === date && record.status !== "tentative");
  const ids = departures.map(record => record._id);
  let unpaidBills = 0;
  if (ids.length) {
    const invoices = await Invoice.find({ property_id: property.property_id, reservation_id: { $in: ids } }).lean();
    const filter = { property_id: property.property_id, $or: [{ reservation_id: { $in: ids } }, { invoice_id: { $in: invoices.map(invoice => invoice._id) } }] };
    const [payments, credits, refunds] = await Promise.all([Payment.find(filter).lean(), Credit.find(filter).lean(), Refund.find(filter).lean()]);
    for (const reservation of departures) {
      const ownInvoices = invoices.filter(invoice => String(invoice.reservation_id) === String(reservation._id));
      const invoiceIds = new Set(ownInvoices.map(invoice => String(invoice._id)));
      const linked = records => records.filter(record => String(record.reservation_id) === String(reservation._id) || invoiceIds.has(String(record.invoice_id)));
      const review = buildCheckoutReview(reservation, { invoices: ownInvoices, payments: linked(payments), credits: linked(credits), refunds: linked(refunds) });
      unpaidBills += review.invoices.filter(invoice => invoice.id !== "reservation" && invoice.balance_due > 0).length;
    }
  }
  return buildFrontDeskOverview({ property, date, reservations, roomTypes, unpaidBills, now });
}

function buildFrontDeskOverview({ property, date, reservations = [], roomTypes = [], unpaidBills = 0, now = new Date() }) {
  const arrivals = reservations.filter(record => key(record.check_in) === date && ["tentative", "confirmed", "checked_in", "checked_out"].includes(record.status));
  const departures = reservations.filter(record => key(record.check_out) === date && ["confirmed", "checked_in", "checked_out"].includes(record.status));
  const rooms = roomTypes.filter(type => type.active !== false).flatMap(type => (type.physical_rooms || []).filter(room => room.active !== false));
  const available = rooms.filter(room => room.operational_status === "available");
  return {
    property_id: property.property_id, as_of: date, timezone: timezoneFor(property), generated_at: now.toISOString(),
    rooms_now: rooms.map((room, index) => ({ id: String(room._id || room.room_number || index), code: room.room_number || "", status: currentRoomStatus(room) }))
      .sort((left, right) => left.code.localeCompare(right.code, undefined, { numeric: true })),
    arrivals: { total: countRooms(arrivals), completed: countRooms(arrivals.filter(record => ["checked_in", "checked_out"].includes(record.status) || record.checked_in_at)), guests: countGuests(arrivals) },
    checkouts: { total: countRooms(departures), completed: countRooms(departures.filter(record => record.status === "checked_out")), deadline: property.info?.check_out_time_to || property.info?.check_out_time || null, unpaid_bills: unpaidBills },
    in_house: { rooms: rooms.filter(room => room.operational_status === "occupied").length,
      total: rooms.filter(room => !["out_of_order", "maintenance"].includes(room.operational_status)).length,
      guests: countGuests(reservations.filter(record => record.status === "checked_in")) },
    rooms_ready: { ready: available.filter(room => ["clean", "inspected"].includes(room.housekeeping_status)).length, total: rooms.length,
      dirty: available.filter(room => room.housekeeping_status === "dirty").length,
      cleaning: available.filter(room => room.housekeeping_status === "in_progress").length,
      out_of_order: rooms.filter(room => room.operational_status === "out_of_order").length,
      maintenance: rooms.filter(room => room.operational_status === "maintenance").length }
  };
}

module.exports = { overviewDate, getFrontDeskOverview, buildFrontDeskOverview };
