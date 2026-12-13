const Reservation = require("../db_models/booking.model");
const Guest = require("../db_models/guest.model");
const Invoice = require("../db_models/invoice.model");
const RoomType = require("../db_models/rooms.model");

const RESULT_LIMIT = 5;
// Match the history saved per account and hotel by the PMS search dialog.
const RECENT_LIMIT = 8;
const LATEST_LIMIT = 5;
const KINDS = ["reservation", "guest", "invoice", "room"];
const fields = {
  reservation: "_id reservation_no booking_reference booker.name check_in check_out rooms.room_number status",
  guest: "_id name email phone country",
  invoice: "_id invoice_no billing_snapshot.name currency grand_total paid_amount credited_amount status"
};
const models = { reservation: Reservation, guest: Guest, invoice: Invoice };

function input(query) {
  if ((query.q !== undefined && typeof query.q !== "string") ||
      (query.recent !== undefined && typeof query.recent !== "string") ||
      (query.latest !== undefined && query.latest !== "1")) throw badInput();
  const q = (query.q || "").trim();
  if (q.length > 100 || (query.recent || "").length > 450) throw badInput();
  const recent = [...new Set((query.recent || "").split(",").filter(Boolean))];
  if (recent.length > RECENT_LIMIT || recent.some(key => !/^(reservation|guest|invoice|room):[a-f\d]{24}$/i.test(key))) throw badInput();
  // latest=1 asks for the newest reservations and invoices when nothing is typed.
  return { q, recent, latest: query.latest === "1" };
}

async function searchWorkspace(propertyId, query) {
  const { q, recent, latest } = input(query);
  if (q.length === 1 || (!q && !recent.length && !latest)) return { groups: [] };
  const pattern = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;
  const matchFields = {
    reservation: ["reservation_no", "booking_reference", "booker.name", "booker.phone", "booker.email", "rooms.room_number"],
    guest: ["name", "phone", "email"],
    invoice: ["invoice_no", "reservation_no", "billing_snapshot.name", "billing_snapshot.email"]
  };
  const results = await Promise.all(KINDS.map(async kind => {
    const ids = recent.filter(key => key.startsWith(`${kind}:`)).map(key => key.split(":")[1]);
    if (!q && !ids.length) return [];
    if (kind === "room") return rooms(propertyId, pattern, ids, q ? RESULT_LIMIT : RECENT_LIMIT);
    const filter = { property_id: propertyId };
    if (kind === "reservation") filter.deleted_at = { $exists: false };
    if (pattern) filter.$or = matchFields[kind].map(field => ({ [field]: pattern }));
    else filter._id = { $in: ids };
    const records = await models[kind].find(filter).select(fields[kind])
      .sort({ updated_at: -1, _id: -1 }).limit(q ? RESULT_LIMIT : RECENT_LIMIT).lean();
    return records.map(record => result(kind, record));
  }));
  if (!q) {
    const byKey = new Map(results.flat().map(item => [`${item.kind}:${item.id}`, item]));
    const opened = recent.map(key => byKey.get(key)).filter(Boolean);
    const groups = recent.length ? [{ key: "recent", label: "Recently opened", items: opened }] : [];
    if (latest) {
      // Leave out records already under "Recently opened": the popup selects rows by kind:id,
      // so the same record twice would break arrow-key navigation.
      const shown = new Set(opened.map(item => `${item.kind}:${item.id}`));
      const [reservations, invoices] = await Promise.all(["reservation", "invoice"].map(kind => latestRecords(propertyId, kind, LATEST_LIMIT + shown.size)));
      for (const [key, label, items] of [["latest-reservation", "Recent reservations", reservations], ["latest-invoice", "Recent invoices", invoices]]) {
        const fresh = items.filter(item => !shown.has(`${item.kind}:${item.id}`)).slice(0, LATEST_LIMIT);
        if (fresh.length) groups.push({ key, label, items: fresh });
      }
    }
    return { groups };
  }
  const labels = ["Reservations", "Guests", "Invoices", "Rooms"];
  return { groups: results.map((items, index) => ({ key: KINDS[index], label: labels[index], items })).filter(group => group.items.length) };
}

// Newest reservations or invoices of this property, newest first.
async function latestRecords(propertyId, kind, limit) {
  const filter = { property_id: propertyId };
  if (kind === "reservation") filter.deleted_at = { $exists: false };
  const records = await models[kind].find(filter).select(fields[kind])
    .sort({ created_at: -1, _id: -1 }).limit(limit).lean();
  return records.map(record => result(kind, record));
}

async function rooms(propertyId, pattern, ids, limit) {
  // Physical rooms are embedded in room types. Limit after unwinding so one
  // large room type cannot fill the response with unrelated room numbers.
  const match = { "physical_rooms.active": true };
  if (pattern) match.$or = [{ name: pattern }, { "physical_rooms.room_number": pattern }];
  else {
    const { Types } = require("mongoose");
    match["physical_rooms._id"] = { $in: ids.map(id => new Types.ObjectId(id)) };
  }
  const records = await RoomType.aggregate([
    { $match: { property_id: propertyId, active: true } },
    { $unwind: "$physical_rooms" },
    { $match: match },
    { $sort: { "physical_rooms.room_number": 1, "physical_rooms._id": 1 } },
    { $limit: limit },
    { $project: { _id: "$physical_rooms._id", room_number: "$physical_rooms.room_number", name: 1,
      operational_status: "$physical_rooms.operational_status", housekeeping_status: "$physical_rooms.housekeeping_status" } }
  ]);
  return records.map(record => result("room", record));
}

function result(kind, record) {
  const item = { kind, id: String(record._id), title: "", description: "", meta: "", badge: "", path: "" };
  const encode = encodeURIComponent;
  if (kind === "reservation") {
    item.title = `${record.reservation_no} · ${record.booker?.name || "Guest"}`;
    item.description = `${day(record.check_in)} → ${day(record.check_out)}`;
    item.meta = (record.rooms || []).map(room => room.room_number).filter(Boolean).join(", ");
    if (item.meta) item.meta = `Room ${item.meta}`;
    item.badge = readable(record.status);
    item.path = `reservation/bookings/${encode(record.reservation_no)}?open=${item.id}`;
  } else if (kind === "guest") {
    item.title = record.name;
    item.description = [record.phone, record.email].filter(Boolean).join(" · ");
    item.meta = "View guest bookings";
    item.path = `reservation/bookings?query=${encode(record.email || record.name)}`;
  } else if (kind === "invoice") {
    item.title = `${record.invoice_no} · ${record.billing_snapshot?.name || "Guest"}`;
    const balance = Math.max(0, Number(record.grand_total || 0) - Number(record.paid_amount || 0) - Number(record.credited_amount || 0));
    item.description = `${record.currency} ${Number(record.grand_total || 0).toFixed(2)} total`;
    item.meta = `${record.currency} ${balance.toFixed(2)} outstanding`;
    item.badge = readable(record.status);
    item.path = `financials/invoices/${encode(record.invoice_no)}?open=${item.id}`;
  } else {
    item.title = `Room ${record.room_number}`;
    item.description = record.name;
    item.meta = readable(record.housekeeping_status);
    item.badge = readable(record.operational_status);
    item.path = `rooms-rates/rooms?query=${encode(record.room_number)}`;
  }
  return item;
}

function day(value) { return value ? new Date(value).toISOString().slice(0, 10) : "Date unavailable"; }
function readable(value) { return String(value || "").replace(/_/g, " ").replace(/^./, char => char.toUpperCase()); }
function badInput() { return Object.assign(new Error("Enter up to 100 search characters and valid recent record references."), { statusCode: 400 }); }

module.exports = { searchWorkspace };
