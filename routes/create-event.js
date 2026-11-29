const express = require("express");
const mongoose = require("mongoose");
const CreateEvent = require("../db_models/create-event.model");
const { withInventoryTransaction } = require("../services/inventory-transaction.service");
const { actorFromRequest, changesFromPayload, writeAuditLog } = require("../services/booking-audit.service");
const { parseDateOnly } = require("../services/rate-quote.service");
const { EVENT_FIELDS, applyEventPayload, requireEventVersion, eventDateFilter, ensureVenueIsAvailable } = require("../services/event-booking.service");

const router = express.Router();
const run = handler => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);

router.get("/venues", run(async (req, res) => {
  const venues = await CreateEvent.distinct("venue", { property_id: propertyId(req) });
  res.json({ venues: venues.sort((a, b) => a.localeCompare(b)), timezone: req.authorizedProperty?.info?.timezone || "Asia/Colombo" });
}));

router.get("/", run(async (req, res) => {
  const query = { property_id: propertyId(req) };
  const search = String(req.query.search || "").trim();
  if (search) {
    const pattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    query.$or = ["title", "venue", "owner", "description"].map(field => ({ [field]: pattern }));
  }
  const venue = String(req.query.venue || "").trim().replace(/\s+/g, " ");
  if (venue && venue.toLowerCase() !== "all venues") query.venue_key = venue.toLowerCase();
  const status = String(req.query.status || "").trim().toLowerCase();
  if (status && status !== "all") query.status = status;
  const from = req.query.date_from ? parseDateOnly(req.query.date_from, "date_from") : null;
  const to = req.query.date_to ? parseDateOnly(req.query.date_to, "date_to") : null;
  if (from && to && from > to) throw httpError(400, "From date must not be after To date.");
  Object.assign(query, eventDateFilter(from, to));
  const page = positiveInteger(req.query.page, 1), limit = Math.min(positiveInteger(req.query.limit, 100), 200);
  const [events, total] = await Promise.all([
    CreateEvent.find(query).sort({ event_date: 1, start_time: 1, venue: 1, _id: 1 }).skip((page - 1) * limit).limit(limit),
    CreateEvent.countDocuments(query)
  ]);
  res.json({ count: events.length, total, page, pages: Math.max(1, Math.ceil(total / limit)), events });
}));

router.post("/", run(async (req, res) => {
  const id = propertyId(req), actor = actorFromRequest(req);
  const event = await withInventoryTransaction(id, async session => {
    const record = new CreateEvent({ property_id: id, created_by: actor.name, updated_by: actor.name });
    applyEventPayload(record, req.body || {});
    await record.validate();
    await ensureVenueIsAvailable(record, session);
    await record.save({ session });
    await log(record, "created", actor, changesFromPayload({}, record.toObject(), EVENT_FIELDS), session);
    return record;
  });
  res.status(201).json({ message: "Event created successfully.", event });
}));

router.get("/:eventId", run(async (req, res) => {
  res.json({ event: await findEvent(req) });
}));

router.patch("/:eventId", run(async (req, res) => {
  const actor = actorFromRequest(req);
  const event = await withInventoryTransaction(propertyId(req), async session => {
    const record = await findEvent(req, session);
    requireEventVersion(record, req.body?.version);
    const before = record.toObject();
    applyEventPayload(record, req.body || {});
    record.updated_by = actor.name;
    await record.validate();
    await ensureVenueIsAvailable(record, session);
    const changes = changesFromPayload(before, record.toObject(), EVENT_FIELDS);
    await record.save({ session });
    await log(record, "updated", actor, changes, session);
    return record;
  });
  res.json({ message: "Event updated successfully.", event });
}));

router.delete("/:eventId", run(async (req, res) => {
  await withInventoryTransaction(propertyId(req), async session => {
    const record = await findEvent(req, session);
    requireEventVersion(record, req.query.version);
    await log(record, "deleted", actorFromRequest(req), changesFromPayload(record.toObject(), {}, EVENT_FIELDS), session);
    await record.deleteOne({ session });
  });
  res.json({ message: "Event deleted successfully. Its activity history is retained." });
}));

async function log(record, action, actor, changes, session) {
  await writeAuditLog({ propertyId: record.property_id, entityType: "event", entityId: record._id,
    action: `event_${action}`, description: `Event "${record.title}" at ${record.venue} was ${action}.`, actor, changes, session });
}

async function findEvent(req, session = null) {
  if (!mongoose.isValidObjectId(req.params.eventId)) throw httpError(404, "Event not found.");
  const record = await CreateEvent.findOne({ _id: req.params.eventId, property_id: propertyId(req) }).session(session);
  if (!record) throw httpError(404, "Event not found.");
  return record;
}

function propertyId(req) {
  const id = req.authorizedProperty?.property_id || req.get("x-property-id") || req.query.property_id || req.body?.property_id;
  if (typeof id !== "string" || !id.trim()) throw httpError(400, "Select a property for this event.");
  return id.trim();
}
function httpError(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

router.use((error, _req, res, _next) => {
  if (error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.CastError || error.name === "BSONError") {
    const errors = Object.values(error.errors || {}).map(item => item.message);
    return res.status(400).json({ message: errors.join(" ") || "Check the event dates and required fields.", errors });
  }
  if (error instanceof mongoose.Error.VersionError) {
    return res.status(409).json({ message: "Someone changed this event. Refresh the calendar and open it again." });
  }
  if (error.statusCode) return res.status(error.statusCode).json({ message: error.message });
  console.error(error);
  res.status(500).json({ message: "The event request could not be completed." });
});
module.exports = router;
