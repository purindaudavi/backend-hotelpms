const CreateEvent = require("../db_models/create-event.model");
const { parseDateOnly, dateKey } = require("./rate-quote.service");

const EVENT_FIELDS = ["title", "venue", "event_date", "end_date", "start_time", "end_time", "owner", "status", "description"];

function applyEventPayload(event, payload) {
  for (const field of EVENT_FIELDS) {
    let value = payload[field];
    if (field === "event_date" && value === undefined) value = payload.date;
    if (field === "start_time" && value === undefined) value = payload.start;
    if (field === "end_time" && value === undefined) value = payload.end;
    if (value === undefined) continue;
    if (field === "event_date" || field === "end_date") value = parseDateOnly(value, field);
    if (field === "status") value = String(value).trim().toLowerCase();
    event[field] = value;
  }
}

function requireEventVersion(event, value) {
  if (value === undefined || value === null || value === "") {
    throw Object.assign(new Error("Reload this event before saving or deleting it."), { statusCode: 428 });
  }
  if (!/^(0|[1-9]\d*)$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    throw Object.assign(new Error("A valid event version is required."), { statusCode: 400 });
  }
  if (Number(value) !== (event.__v || 0)) {
    throw Object.assign(new Error("Someone changed this event. Close this form, refresh the calendar and open it again."), { statusCode: 409 });
  }
}

function eventInterval(event) {
  return {
    start: Date.parse(`${dateKey(event.event_date)}T${event.start_time}:00.000Z`),
    end: Date.parse(`${dateKey(event.end_date || event.event_date)}T${event.end_time}:00.000Z`)
  };
}

// Include overnight events starting before the range and older same-day records.
function eventDateFilter(from, to) {
  const conditions = [];
  if (to) conditions.push({ event_date: { $lte: to } });
  if (from) conditions.push({ $or: [
    { end_date: { $gt: from } },
    { end_date: from, end_time: { $gt: "00:00" } },
    { end_date: { $exists: false }, event_date: { $gte: from } }
  ] });
  return conditions.length ? { $and: conditions } : {};
}

async function ensureVenueIsAvailable(event, session) {
  const candidates = await CreateEvent.find({
    _id: { $ne: event._id }, property_id: event.property_id, venue_key: event.venue_key,
    ...eventDateFilter(event.event_date, event.end_date || event.event_date)
  }).select("title venue event_date end_date start_time end_time").session(session).lean();
  const interval = eventInterval(event);
  const conflict = candidates.find(candidate => {
    const other = eventInterval(candidate);
    return interval.start < other.end && interval.end > other.start;
  });
  if (conflict) {
    throw Object.assign(new Error(`${event.venue} is already booked for "${conflict.title}" (${dateKey(conflict.event_date)} ${conflict.start_time} to ${dateKey(conflict.end_date || conflict.event_date)} ${conflict.end_time}). Choose another time or venue.`), { statusCode: 409 });
  }
}

module.exports = { EVENT_FIELDS, applyEventPayload, requireEventVersion, eventInterval, eventDateFilter, ensureVenueIsAvailable };
