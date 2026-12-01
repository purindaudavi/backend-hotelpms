# IBE online payment holds

Implemented 2026-12-01. This is a gateway-independent integration contract, not a payment gateway or a bank connection.

## Booking lifecycle

1. Owner/Admin selects **IBE → IBE Config → Pay Online**, selects website pricing plans, and saves. Pay Online and Pay at the Property are mutually exclusive. Existing settings default to Pay at the Property.
2. The guest searches and selects a room/plan. `POST /api/public/ibe/:propertyId/bookings` creates a **tentative** reservation with `payment.status: pending` and an `expiresAt` timestamp two hours after creation. It holds the same per-night inventory as other tentative reservations. No invoice, receipt or cash transaction is created yet.
3. The hotel website server starts its own gateway checkout for the saved booking total/currency and associates the returned `RES-WEB-…` reference with that checkout. The PMS does not create this checkout.
4. The hotel server verifies the gateway result (signature, provider status API or other provider-prescribed verification), then calls the protected payment-status endpoint below. A browser redirect or HTTP 200 alone is not proof of payment.
5. A matching full payment received before the PMS deadline confirms the reservation, issues the saved room/meal invoice, records one payment, and updates recorded funds once, in one inventory transaction. Duplicate deliveries cannot charge the booking twice.
6. If no accepted confirmation arrives before the deadline, the shared expiry job cancels the pending hold and releases its inventory. It creates no unpaid invoice or refund.
7. A paid update after expiry produces **review_required**, an Owner/Admin/Finance notification and Activity Logs entry. It never reopens the reservation, reserves rooms again, or posts an ordinary receipt. Owner/Admin must investigate gateway evidence and arrange any actual refund or a new booking separately.

Pay-at-property bookings keep their existing Confirmed → invoice → manual payment flow.

## Important trust boundary

```text
Guest browser → Hotel website server → PMS public IBE API
                     ↑                    checks its property API key
               Payment gateway
```

Use the existing property-specific `X-IBE-API-Key` only on the hotel server. The PMS authenticates that server's assertion; a generic implementation cannot independently verify every payment provider. A compromised key can submit false assertions. Never put this key or the payment-update call into browser JavaScript, a public browser proxy, a URL or a log.

The sample guest site's `/api/ibe` proxy still exposes only hotel details, availability and booking creation. **It deliberately does not expose the payment-status update endpoint to visitors.** The sample site currently has no payment gateway. In online mode it displays “Awaiting online payment”, its deadline and that limitation; it cannot collect payment yet.

## Status update API — hotel server only

```http
POST /api/public/ibe/{propertyId}/bookings/{reservationReference}/payment-status
X-IBE-API-Key: <private property website key>
Content-Type: application/json

{
  "eventId": "gateway-event-unique-123",
  "provider": "your-gateway-name",
  "status": "paid",
  "reference": "successful-gateway-transaction-456",
  "amount": 15000,
  "currency": "LKR",
  "paidAt": "2026-12-01T10:15:00+05:30"
}
```

- `eventId`: stable unique delivery/event ID; reuse the exact payload when retrying. Reusing it for different details returns 409.
- `provider` and `reference`: stable gateway identity and actual transaction reference. One provider/reference cannot pay two reservations within a property. Do not invent a reference from the invoice number.
- `amount`: actual full booking amount, JSON number, positive, at most two decimals. Partial online payment is not supported in this flow.
- `currency`: exact saved booking currency (three letters).
- `paidAt`: optional real payment timestamp with timezone. Omit only when unavailable; PMS uses receipt time. It does not extend the deadline or bypass late-payment review.
- `status`: `paid`, `pending` or `failed`. Pending/failed reports need only eventId/provider/status. They do not reset the deadline or cancel an active hold immediately, so the guest can retry until expiry.

Response: `{ reference, status, payment: { status, expiresAt, needsReview, reference? }, outcome }`.

| HTTP/outcome | Meaning / caller action |
| --- | --- |
| 200 / paid | Accepted, confirmed and recorded; also returned for an identical accepted payment retry. |
| 200 / pending or ignored | Event recorded; a pending/failed attempt cannot undo a completed payment. |
| 202 / review_required | Delivery stored but booking is **not** automatically confirmed. Alert staff. Do not interpret every 2xx as paid. |
| 400 | Invalid fields or timestamp; correct the integration payload. |
| 401 | Missing, incorrect, revoked, or wrong-property key. |
| 404 | No matching online-payment booking for that property. |
| 409 | Amount/currency mismatch, reused event/reference, or conflicting invoice state; investigate before retrying with changed details. |
| 429 / 503 / timeout | Retry the same event and payload using a persistent delivery queue and backoff. Respect Retry-After. |

The hotel server can also read:

```http
GET /api/public/ibe/{propertyId}/bookings/{reservationReference}/payment-status
X-IBE-API-Key: <private property website key>
```

This returns saved status, not a query to the gateway. A hold can remain pending until the next expiry scan; POST independently enforces the deadline before accepting payment.

### Server-side example after gateway verification

```js
// Run only on the hotel website server, after verifying the provider's evidence.
// Save payload durably before sending so server restarts cannot lose the update.
const response = await fetch(
  `${process.env.PMS_API_ORIGIN}/api/public/ibe/${encodeURIComponent(process.env.PMS_PROPERTY_ID)}` +
  `/bookings/${encodeURIComponent(bookingReference)}/payment-status`,
  {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-IBE-API-Key": process.env.PMS_IBE_API_KEY },
    body: JSON.stringify(verifiedPaymentEvent),
    signal: AbortSignal.timeout(15000)
  }
);
const result = await response.json();
// Confirm guest payment only when result.outcome === "paid".
// Persist/retry timeouts, 429 and 5xx; escalate review_required and other errors.
```

Use HTTPS in production. Gateway checkout sessions should expire no later than the returned PMS deadline. Browser closure does not stop a gateway notification to the hotel server. If the gateway cannot deliver notifications, the hotel backend must verify status with its gateway API and deliver the result using this same contract.

## One shared cleanup job

`app.js` starts `startIbePaymentJob()` after MongoDB and the required indexes are ready. There is one timer per backend process, **not one timer per reservation**. Every 60 seconds it selects at most 100 due pending holds using an index, then expires them through the existing per-property inventory transaction guard. Paid holds are excluded. A transaction rechecks state before cancellation, so concurrent payment and cleanup cannot oversell or reverse a completed payment.

Each booking has its own persisted two-hour deadline. For 65 reservations, a scan can process all due records in that batch; a reservation created an hour later still gets its own remaining hour. Larger backlogs are processed by later ticks. A slow/failing database can delay release. The job catches up after server restart and does not run while the backend is stopped. Multiple backend instances may scan the same candidates; the transaction/state recheck prevents duplicate cancellation. Distributed scheduling can be added when scaling.

**Expiry means the PMS did not receive an accepted payment confirmation. It does not prove that the gateway never charged the guest.** Without a gateway status connection no generic cleanup job can discover an undelivered payment. Reliable hotel-server delivery/retries and late-payment handling are required before using Pay Online for real guests.

## Where records appear

- MongoDB `ibe_settings`: config.payOnline/config.payAtProperty.
- `reservations`: website_payment status/deadline/review flag and normal booking data. Pending holds remain visible as Tentative with “Awaiting online payment” notices. Private booking edits/check-in/manual invoice creation cannot bypass this payment hold.
- `ibe_payment_events`: permanent, property-scoped event receipts for deduplication and investigation, including late payment references/amounts.
- `invoices`, `reservation_payments`, `financial_transactions`: created only by an accepted payment; reuse existing invoice/funds workflows.
- `booking_audit_logs`: hold creation, reported payment events, expiry and review details.
- `ibe_api_activities`: accepted payment_update telemetry; no secret key is logged.

Review-required alerts persist; an automated refund or a “resolve review” workflow is not part of this change. Previously existing confirmed/pay-at-property bookings are not converted or auto-cancelled.

## Manual walkthrough

1. Restart the backend, PMS frontend and guest site. Keep the guest site's existing private property API key configuration.
2. Owner/Admin → IBE Config → Pay Online. Verify Pay at the Property becomes unticked. Save settings.
3. On localhost:3003 search a future date and book a room/plan. Expect **Awaiting online payment**, a reference and a two-hour deadline, not “Booking confirmed”.
4. In PMS Bookings / Front Desk, find the same reference: Tentative / Awaiting online payment. There must be no issued invoice or money received for it.
5. For a **test booking only**, use a server-side API client with that property's key to send a matching test paid event before expiry. Expect 200/outcome paid, Confirmed/Paid, exact saved plan/meal price, one paid invoice and one receipt. Repeat the same event: counts and funds must stay unchanged.
6. Make another test hold without sending payment confirmation. After two hours plus the next job tick, expect Cancelled/expired, inventory released, no invoice/debt. Refresh pages to inspect the persisted result.
7. Send a test paid event to that expired reference: expect 202/review_required, a review notification, cancelled booking retained, and no automatic cash entry or room reservation.
8. Check missing/wrong/revoked keys return 401, mismatched amount/currency returns 409, and a failed/pending report does not reset expiry.
9. Keep Pay at the Property selected for normal sample-site bookings until its actual gateway integration and reliable server callbacks are connected.

Do not post invented payment events against real guest bookings. The automated tests use a separate disposable local MongoDB replica set and fast-forward fixture deadlines; they never alter Atlas or real balances.

## Verification performed

- Backend suite under `test/`: 357 passed, 2 integration tests skipped without an explicit Mongo URI, zero failures.
- Additional isolated MongoDB run: 18 passed, zero failures/skips. Covers payment success, duplicate/concurrent updates, rollback, 65-hold bounded cleanup, expiry, late payment, property/key boundaries, and existing multiple-plan/meal/inventory behavior.
- PMS TypeScript check and guest-site syntax checks.
- Browser checks: actual IBE settings component at 390/1440px in light/dark, checkbox mutual exclusion and persistence, both guest pages' pending-payment receipt and no secret/payment-update call in browser requests. No real gateway was contacted.

The backend suite was scoped to the maintained `test/` directory. Plain `npm test` currently also discovers older ignored scratch tests under `tmp/`; those have unrelated missing-module/test-discovery failures. They were not changed in this feature.

To run the maintained suite in PowerShell:

```powershell
$ibeTests = @(rg --files test -g '*.test.js')
node --test @ibeTests
```

For the database integration tests, use a disposable local MongoDB replica set, set `IBE_TEST_MONGO_URI` to that local test database, and run:

```powershell
node --test test/ibe-online-payment.test.js test/ibe-multiple-plans.test.js
```

The integration tests intentionally reject non-loopback database connections; do not point them at Atlas or live guest data.
