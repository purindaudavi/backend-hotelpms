const { createHash } = require("node:crypto");
const Reservation = require("../db_models/booking.model");
const PaymentEvent = require("../db_models/ibe-payment-event.model");
const ReservationPayment = require("../db_models/reservation-payment.model");
const { money } = require("../db_models/invoice.model");
const { withInventoryTransaction } = require("./inventory-transaction.service");
const { ensureInvoiceForConfirmedReservation } = require("./invoice-automation.service");
const { refreshInvoiceBalances, refreshReservationPaidTotal } = require("./financial-document.service");
const { postFinancialTransaction } = require("./financial-transaction.service");
const { writeAuditLog } = require("./booking-audit.service");
const { paymentSummary } = require("./ibe-payment-state.service");

const JOB_ACTOR = { user_id: "system", name: "Online payment expiry job", email: "" };
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function parseUpdate(input) {
  const text = (key, max) => {
    if (typeof input?.[key] !== "string" || !input[key].trim() || input[key].length > max || /[\x00-\x1f\x7f]/.test(input[key])) {
      throw fail(400, `A valid ${key} is required.`);
    }
    return input[key].trim();
  };
  const eventId = text("eventId", 120);
  const provider = text("provider", 80).toLowerCase();
  const status = text("status", 20);
  if (!["paid", "pending", "failed"].includes(status)) throw fail(400, "Use paid, pending or failed as the payment status.");
  if (status !== "paid") return { eventId, provider, status };
  const reference = text("reference", 150);
  const currency = text("currency", 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency) || !Number.isFinite(input.amount) || input.amount <= 0 || money(input.amount) !== input.amount) {
    throw fail(400, "Provide the actual positive payment amount (up to two decimal places) and currency.");
  }
  let paidAt;
  if (input.paidAt !== undefined) {
    if (typeof input.paidAt !== "string" || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(input.paidAt) || !Number.isFinite(Date.parse(input.paidAt))) {
      throw fail(400, "paidAt must be an ISO timestamp with its timezone.");
    }
    paidAt = new Date(input.paidAt).toISOString();
  }
  return { eventId, provider, status, reference, amount: input.amount, currency, ...(paidAt ? { paidAt } : {}) };
}

function resultFor(reservation, outcome) {
  return { reference: reservation.reservation_no, status: reservation.status, payment: paymentSummary(reservation), outcome };
}

async function findOnlineBooking(propertyId, reference, session) {
  if (!/^RES-WEB-[A-F\d]{16}$/.test(reference || "")) throw fail(404, "Online booking not found.");
  const reservation = await Reservation.findOne({ property_id: propertyId, reservation_no: reference, deleted_at: { $exists: false } })
    .select("+website_invoice_lines").session(session || null);
  if (!reservation || reservation.website_payment?.mode !== "online") throw fail(404, "Online booking not found.");
  return reservation;
}

async function expireReservation(reservation, session, now) {
  if (reservation.website_payment.status !== "pending" || reservation.website_payment.expires_at > now) return false;
  // Never release a hold after an unexpected private/system transition or money entry.
  if (reservation.status !== "tentative" || reservation.financial_summary.paid_total > 0) {
    reservation.website_payment.status = "review_required";
    reservation.website_payment.needs_review = true;
  } else {
    reservation.status = "cancelled";
    reservation.website_payment.status = "expired";
    reservation.cancelled_at = now;
    reservation.cancelled_by = JOB_ACTOR;
    reservation.cancellation_reason = "Online payment was not confirmed before the two-hour deadline.";
  }
  reservation.updated_by = JOB_ACTOR;
  await reservation.save({ session });
  await writeAuditLog({ propertyId: reservation.property_id, entityType: "reservation", entityId: reservation._id,
    action: "website_payment_hold_expired", actor: JOB_ACTOR, session,
    description: `${reservation.reservation_no}: ${reservation.status === "cancelled" ? "payment deadline passed; booking cancelled and inventory released" : "unexpected booking state requires payment review; inventory retained"}.` });
  return true;
}

// Called only after authenticateWebsiteKey. The hotel server must verify its own
// gateway notification first. Never expose this method through a browser proxy.
async function updateWebsitePayment(propertyId, reference, input, integration, now = new Date()) {
  if (!integration?.id) throw fail(401, "A website server API key is required.");
  const update = parseUpdate(input);
  const fingerprint = digest([reference, update]);
  const eventId = digest([propertyId, update.eventId]);
  const actor = { user_id: "website", name: (integration.name || "Hotel website server").slice(0, 150), email: "" };
  return withInventoryTransaction(propertyId, async (session) => {
    const credential = await require("../db_models/ibe-website-key.model").exists({ _id: propertyId, key_id: integration.id, revoked_at: null }).session(session);
    if (!credential) throw fail(401, "This website server API key is no longer active.");
    const reservation = await findOnlineBooking(propertyId, reference, session);
    const previous = await PaymentEvent.findById(eventId).session(session);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw fail(409, "This eventId was already used for different payment details.");
      return resultFor(reservation, previous.outcome);
    }
    if (update.status === "paid") {
      if (update.amount !== money(reservation.financial_summary.grand_total) || update.currency !== reservation.currency) {
        throw fail(409, "Payment amount or currency does not match the saved booking total. No payment has been posted.");
      }
      if (update.paidAt && (Date.parse(update.paidAt) > now.getTime() + 300000 || Date.parse(update.paidAt) < reservation.created_at.getTime() - 300000)) {
        throw fail(400, "The payment time is outside this booking's valid time range.");
      }
      const reused = await PaymentEvent.findOne({ property_id: propertyId, provider: update.provider, reference: update.reference, reported_status: "paid" }).session(session);
      if (reused) {
        if (String(reused.reservation_id) !== String(reservation._id) || reused.amount !== update.amount || reused.currency !== update.currency) {
          throw fail(409, "That payment reference has already been used for another booking or amount.");
        }
        return resultFor(reservation, reused.outcome);
      }
    }

    await expireReservation(reservation, session, now);
    let outcome = reservation.website_payment.status === "pending" ? "pending" : "ignored";
    if (update.status === "paid") {
      const activeProperty = await require("../db_models/property.model").exists({ property_id: propertyId, status: "active" }).session(session);
      if (activeProperty && reservation.status === "tentative" && reservation.website_payment.status === "pending") {
        if (!reservation.website_invoice_lines?.length) throw fail(409, "The saved booking charges are missing. Contact the property.");
        reservation.status = "confirmed";
        Object.assign(reservation.website_payment, { status: "paid", provider: update.provider, reference: update.reference, paid_at: update.paidAt || now });
        reservation.updated_by = actor;
        await reservation.save({ session });
        const { invoice } = await ensureInvoiceForConfirmedReservation({ reservation, session,
          lineItems: reservation.website_invoice_lines, billingSnapshot: reservation.booker.toObject() });
        if (!invoice || invoice.grand_total !== update.amount || invoice.paid_amount !== 0) throw fail(409, "The invoice needs a payment review. No payment has been posted.");
        const [payment] = await ReservationPayment.create([{ property_id: propertyId, reservation_id: reservation._id,
          invoice_id: invoice._id, invoice_no: invoice.invoice_no, amount: update.amount, currency: update.currency,
          payment_method: "Online payment", payment_reference: update.reference,
          posted_at: update.paidAt || now, posted_by: actor, status: "posted", notes: `Verified by hotel website server (${update.provider}).` }], { session });
        await postFinancialTransaction({ propertyId, sourceType: "payment", sourceId: payment._id,
          sourceNumber: invoice.invoice_no, transactionDate: payment.posted_at, direction: "in", accountingEffect: "increase",
          amount: payment.amount, currency: payment.currency, reservationId: reservation._id, reservationNo: reference,
          description: `Online payment ${update.reference} for ${reference}.`, actor, session });
        await refreshInvoiceBalances(invoice, session);
        await refreshReservationPaidTotal(reservation._id, propertyId, session);
        outcome = "paid";
      } else {
        // A late or second payment must never resurrect expired inventory or bill twice.
        reservation.website_payment.needs_review = true;
        if (reservation.website_payment.status !== "paid") reservation.website_payment.status = "review_required";
        reservation.updated_by = actor;
        await reservation.save({ session });
        outcome = "review_required";
      }
    }
    await PaymentEvent.create([{ _id: eventId, property_id: propertyId, reservation_id: reservation._id,
      reservation_no: reference, event_id: update.eventId, fingerprint, provider: update.provider,
      reference: update.reference || "", reported_status: update.status, amount: update.amount,
      currency: update.currency, paid_at: update.paidAt, integration_id: integration.id, outcome }], { session });
    await writeAuditLog({ propertyId, entityType: "reservation", entityId: reservation._id,
      action: outcome === "review_required" ? "website_payment_review_required" : "website_payment_update",
      description: `${reference}: website server reported ${update.status}${update.reference ? `, reference ${update.reference}` : ""}; ${outcome === "review_required" ? "Owner/Admin must investigate the payment and arrange a refund or new booking; no automatic confirmation or receipt was posted" : outcome}.`,
      actor, requestId: update.eventId, session });
    return resultFor(reservation, outcome);
  }, { allowArchivedProperty: true });
}

async function getWebsitePaymentStatus(propertyId, reference) {
  return resultFor(await findOnlineBooking(propertyId, reference), undefined);
}

async function expireWebsitePaymentHolds({ now = new Date(), batchSize = 100 } = {}) {
  const candidates = await Reservation.find({ "website_payment.mode": "online", "website_payment.status": "pending",
    "website_payment.expires_at": { $lte: now } }).sort({ "website_payment.expires_at": 1, _id: 1 })
    .limit(Math.max(1, Math.min(100, batchSize))).select("property_id").lean();
  let expired = 0;
  for (const candidate of candidates) {
    try {
      expired += await withInventoryTransaction(candidate.property_id, async (session) => {
        const reservation = await Reservation.findOne({ _id: candidate._id, property_id: candidate.property_id }).session(session);
        return reservation ? Number(await expireReservation(reservation, session, now)) : 0;
      }, { allowArchivedProperty: true });
    } catch (error) {
      // A failed DB operation leaves the hold intact and the next tick retries it.
      console.error("Online payment expiry failed", String(candidate._id), error.name);
    }
  }
  return { checked: candidates.length, expired };
}

module.exports = { updateWebsitePayment, getWebsitePaymentStatus, expireWebsitePaymentHolds, parseUpdate };
