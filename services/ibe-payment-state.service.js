const PAYMENT_HOLD_MS = 2 * 60 * 60 * 1000;

function onlinePaymentMode(settings) {
  return settings?.config?.payOnline === true && settings?.config?.payAtProperty !== true;
}

function assertOnlineBookingMutable(reservation) {
  if (reservation?.website_payment?.mode === "online" && reservation.website_payment.status !== "paid") {
    throw Object.assign(new Error("This online booking is awaiting payment or has expired. Use the website payment update endpoint; it cannot be confirmed, edited or charged manually."), { statusCode: 409 });
  }
}

function paymentSummary(reservation) {
  const payment = reservation.website_payment;
  if (payment?.mode !== "online") return undefined;
  return {
    status: payment.status, expiresAt: payment.expires_at,
    needsReview: Boolean(payment.needs_review),
    ...(payment.reference ? { reference: payment.reference } : {})
  };
}

module.exports = { PAYMENT_HOLD_MS, onlinePaymentMode, assertOnlineBookingMutable, paymentSummary };
