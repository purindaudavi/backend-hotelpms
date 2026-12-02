const { createHash, randomBytes } = require("node:crypto");
const Property = require("../db_models/property.model");
const IbeSettings = require("../db_models/ibe-settings.model");
const { RatePlan } = require("../db_models/rates.model");
const Reservation = require("../db_models/booking.model");
const Guest = require("../db_models/guest.model");
const { money } = require("../db_models/invoice.model");
const { publicRatePlanFilter, selectedPublicRatePlanIds } = require("./ibe-settings.service");
const { snapshotMealAllocation, mealAllocationNightlyTotal } = require("./meal-allocation.service");
const { quoteRatePlan } = require("./rate-quote.service");
const { validateReservationInventory } = require("./booking-availability.service");
const { withInventoryTransaction } = require("./inventory-transaction.service");
const { buildAccommodationLines } = require("./financial-document.service");
const { ensureInvoiceForConfirmedReservation } = require("./invoice-automation.service");
const { writeAuditLog } = require("./booking-audit.service");
const RoomType = require("../db_models/rooms.model");
const { sharingFor, requireSharing } = require("./ibe-sharing.service");
const { PAYMENT_HOLD_MS, onlinePaymentMode, paymentSummary } = require("./ibe-payment-state.service");

const DAY = 86_400_000;
const OBJECT_ID = /^[a-f\d]{24}$/i;
const WEBSITE_ACTOR = { user_id: "website", name: "Guest booking website", email: "" };

async function loadPublicProperty(propertyId, session = null, includeBranding = false) {
  if (!/^[a-z\d][a-z\d_-]{0,99}$/i.test(propertyId) || propertyId.toLowerCase() === "demo") unavailable();
  const property = await Property.findOne({ property_id: propertyId, status: "active" }, { info: 1 }).session(session).lean();
  if (!property) unavailable();
  const projection = {
    "settings.config": 1, "settings.publicRatePlanId": 1, "settings.publicRatePlanIds": 1,
    "settings.minStayRules": 1, "settings.policies": 1, "settings.publicSharing": 1
  };
  if (includeBranding) {
    Object.assign(projection, {
      "settings.logoImage": 1, "settings.ibeHomeImage": 1,
      "settings.bannerOffsetX": 1, "settings.bannerOffsetY": 1, "settings.bannerScale": 1
    });
  }
  const settings = (await IbeSettings.findById(propertyId, projection).session(session).lean())?.settings;
  const planIds = selectedPublicRatePlanIds(settings);
  if (!settings?.config?.ibeActive || (!settings.config.payAtProperty && !onlinePaymentMode(settings)) || (settings.config.payAtProperty && settings.config.payOnline) || !planIds.length || planIds.length > 20 || planIds.some((id) => typeof id !== "string" || !OBJECT_ID.test(id))) unavailable();
  const plans = [];
  // MongoDB transaction sessions must not run concurrent database operations.
  for (const id of planIds) {
    const plan = await RatePlan.findOne(publicRatePlanFilter(propertyId, id))
      .select("room_type_rates.room_type_id").session(session).lean();
    if (plan) plans.push(plan);
  }
  if (!plans.length) unavailable();
  return { info: property.info, settings, plans, today: todayAt(property.info.timezone) };
}

async function publicPropertyDetails(propertyId) {
  const { info, settings, today } = await loadPublicProperty(propertyId, null, true);
  const sharing = sharingFor(settings);
  return {
    today,
    paymentMode: onlinePaymentMode(settings) ? "online" : "at_property",
    paymentWindowMinutes: onlinePaymentMode(settings) ? PAYMENT_HOLD_MS / 60000 : null,
    childFriendly: settings.config.childFriendly,
    capabilities: { availability: sharing.availability, bookings: sharing.availability && sharing.bookings },
    ...(sharing.hotelDetails ? { name: info.hotel_name, location: [info.city, info.country_code].filter(Boolean).join(", ") } : {}),
    ...(sharing.policies ? { childPolicy: settings.policies?.childPolicy || "" } : {}),
    ...(sharing.branding ? {
      headerColour: settings.config.headerColour,
      logo: settings.logoImage || "",
      banner: settings.ibeHomeImage || "",
      bannerPosition: {
        x: settings.bannerOffsetX || 0, y: settings.bannerOffsetY || 0, scale: settings.bannerScale || 1
      }
    } : {}),
    ...(sharing.stayTimes ? {
      checkIn: [info.check_in_time_from || info.check_in_time, info.check_in_time_to].filter(Boolean).join(" to "),
      checkOut: [info.check_out_time_from || info.check_out_time, info.check_out_time_to].filter(Boolean).join(" to ")
    } : {})
  };
}

async function searchPublicRooms(propertyId, input) {
  const context = await loadPublicProperty(propertyId);
  requireSharing(context.settings, "availability");
  const stay = parseStay(input, context);
  const choices = context.plans.flatMap((plan) => [...new Set(plan.room_type_rates.map((entry) => String(entry.room_type_id)))]
    .map((roomTypeId) => ({ roomTypeId, ratePlanId: String(plan._id) })));
  const offers = [];
  for (let index = 0; index < choices.length; index += 4) {
    const batch = choices.slice(index, index + 4);
    const results = await Promise.allSettled(batch.map(({ roomTypeId, ratePlanId }) => quoteAvailableRoom(propertyId, context, stay, roomTypeId, ratePlanId)));
    for (const result of results) {
      if (result.status === "fulfilled") offers.push(result.value.offer);
      else if (![404, 409].includes(result.reason.statusCode)) throw result.reason;
    }
  }
  return { offers };
}

async function createPublicBooking(propertyId, input) {
  const roomTypeId = typeof input?.roomTypeId === "string" ? input.roomTypeId.toLowerCase() : "";
  if (!OBJECT_ID.test(roomTypeId)) throw fail(400, "Select an available room.");
  const requestKey = input?.requestKey;
  const offerKey = input?.offerKey;
  if (typeof requestKey !== "string" || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(requestKey)
      || typeof offerKey !== "string" || !/^[a-f\d]{64}$/.test(offerKey)) {
    throw fail(400, "Search for a room and select its latest offer before booking.");
  }
  const context = await loadPublicProperty(propertyId);
  // Old websites may omit the ID only when exactly one plan is published.
  const ratePlanId = input?.ratePlanId === undefined && context.plans.length === 1
    ? String(context.plans[0]._id) : typeof input?.ratePlanId === "string" ? input.ratePlanId.toLowerCase() : "";
  if (!OBJECT_ID.test(ratePlanId)) throw fail(400, "Select a website pricing plan with your room.");
  const stay = parseStay(input, context, { checkCurrentDates: false });
  const booker = await parseContact(propertyId, input.guest);
  const id = hash([propertyId, requestKey.toLowerCase()]).slice(0, 24);
  const fingerprint = hash([stay, roomTypeId, ratePlanId, offerKey, booker]);
  return withInventoryTransaction(propertyId, async (session) => {
    const published = await loadPublicProperty(propertyId, session);
    const existing = await Reservation.findOne({ _id: id, property_id: propertyId })
      .select("+website_booking_fingerprint").session(session).lean();
    if (existing) {
      if (existing.website_booking_fingerprint !== fingerprint) throw fail(409, "This booking attempt already used different details. Search again.");
      return { created: false, booking: bookingReceipt(existing, published.info.hotel_name, published.settings) };
    }

    requireSharing(published.settings, "availability");
    requireSharing(published.settings, "bookings");

    parseStay(input, published);
    let quoted;
    try {
      quoted = await quoteAvailableRoom(propertyId, published, stay, roomTypeId, ratePlanId, session);
    } catch (error) {
      if ([404, 409].includes(error.statusCode)) throw fail(409, "That room is no longer available for this stay. Search again.");
      throw error;
    }
    const { quote, offer, room } = quoted;
    if (offer.offerKey !== offerKey) throw fail(409, "The price or terms changed. Search again to see the latest offer.");
    const online = onlinePaymentMode(published.settings);
    if (online && offer.total <= 0) throw fail(409, "Online payment requires a positive booking total.");

    // A public form can create a new profile, but cannot change an existing one.
    const guest = await Guest.findOneAndUpdate(
      { property_id: propertyId, email: booker.email },
      { $setOnInsert: { property_id: propertyId, ...booker } },
      { upsert: true, returnDocument: "after", runValidators: true, session }
    );
    const reference = "RES-WEB-" + randomBytes(8).toString("hex").toUpperCase();
    const reservation = new Reservation({
      _id: id,
      property_id: propertyId,
      reservation_no: reference,
      booking_reference: reference,
      website_booking_fingerprint: fingerprint,
      status: online ? "tentative" : "confirmed",
      ...(online ? { website_payment: { mode: "online", status: "pending", expires_at: new Date(Date.now() + PAYMENT_HOLD_MS) } } : {}),
      booking_source: "Website",
      check_in: stay.checkIn,
      check_out: stay.checkOut,
      booker: { ...booker, guest_profile_id: guest._id },
      rooms: [{
        ...room,
        room_type_name: offer.roomName,
        occupancy: ["Single", "Double", "Triple"][stay.adults + stay.children - 1] || "Family",
        rate_plan_id: String(quote.rate_plan_id),
        rate_plan_name: quote.rate_plan_name,
        meal_plan: quote.meal_plan,
        ...(quote.meal_allocation ? { meal_allocation_snapshot: snapshotMealAllocation(quote.meal_allocation) } : {}),
        currency: offer.currency,
        original_nightly_rate: money(quote.average_nightly_rate),
        effective_nightly_rate: money(quote.average_nightly_rate)
      }],
      currency: offer.currency,
      rate_plan_id: String(quote.rate_plan_id),
      rate_plan_name: quote.rate_plan_name,
      meal_plan: quote.meal_plan,
      refundable: quote.refundable,
      cancellation_policy: (quote.cancellation_policy || published.settings.policies?.cancellationPolicy || "").slice(0, 3000),
      financial_summary: { room_total: offer.total, grand_total: offer.total, paid_total: 0 },
      created_by: WEBSITE_ACTOR,
      updated_by: WEBSITE_ACTOR
    });
    await reservation.save({ session });

    // Preserve exact service dates and split included meals inside each night's
    // quoted total. An inclusive meal is never charged a second time.
    const lineItems = quote.nightly_rates.flatMap((rate) => {
      const checkIn = new Date(rate.date);
      return buildAccommodationLines({
        check_in: checkIn, check_out: new Date(checkIn.getTime() + DAY),
        rooms: [{ ...reservation.rooms[0].toObject(), effective_nightly_rate: rate.amount }]
      }).map((line) => ({ ...line, exact_service_date: true, description: line.description + " - " + rate.date }));
    });
    if (online) {
      reservation.website_invoice_lines = lineItems;
      await reservation.save({ session });
    } else {
      await ensureInvoiceForConfirmedReservation({ reservation, session, lineItems, billingSnapshot: booker });
    }
    await writeAuditLog({
      propertyId, entityType: "reservation", entityId: reservation._id,
      action: "reservation_created", description: `Reservation ${reference} ${online ? "held for two hours awaiting online payment" : "booked"} through the property website.`,
      actor: WEBSITE_ACTOR, session
    });
    return { created: true, booking: bookingReceipt(reservation, published.info.hotel_name, published.settings) };
  });
}

async function quoteAvailableRoom(propertyId, context, stay, roomTypeId, ratePlanId, session = null) {
  const plan = context.plans.find((entry) => String(entry._id) === ratePlanId);
  if (!plan || !plan.room_type_rates.some((entry) => String(entry.room_type_id) === roomTypeId)) throw fail(409, "This website pricing plan is unavailable.");
  const quote = await quoteRatePlan({ ...stay, propertyId, ratePlanId, roomTypeId, session });
  if (quote.meal_allocation) {
    const mealTotal = mealAllocationNightlyTotal({ adultAmounts: quote.meal_allocation.adult_amounts,
      childAmounts: quote.meal_allocation.child_amounts, adults: stay.adults, children: stay.children });
    if (quote.nightly_rates.some((rate) => mealTotal > rate.amount)) throw fail(409, "This meal-inclusive rate is unavailable for these dates.");
  }
  const rules = context.settings.minStayRules || {};
  if (quote.nightly_rates.some(({ date }) => quote.nights < (rules[roomTypeId + "::" + date] || 0))) {
    throw fail(409, "A longer stay is required for this room.");
  }
  const room = { room_type_id: roomTypeId, adults: stay.adults, children: stay.children };
  await validateReservationInventory({ propertyId, ...stay, rooms: [room], session });

  const sharing = sharingFor(context.settings);
  const details = sharing.roomDetails ? await RoomType.findOne({ _id: roomTypeId, property_id: propertyId })
    .select("description amenities maximum_adults maximum_children").session(session).lean() : null;
  const offer = {
    roomTypeId,
    roomName: quote.room_type_name,
    ratePlanId: String(quote.rate_plan_id),
    ratePlanName: quote.rate_plan_name,
    mealPlan: quote.meal_plan,
    paymentMode: onlinePaymentMode(context.settings) ? "online" : "at_property",
    nights: quote.nights,
    currency: quote.currency,
    total: money(quote.total),
    ...(sharing.roomDetails ? {
      description: details?.description || "", amenities: details?.amenities || [],
      maximumAdults: details?.maximum_adults, maximumChildren: details?.maximum_children
    } : {}),
    ...(sharing.policies ? {
      refundable: quote.refundable,
      cancellationPolicy: (quote.cancellation_policy || context.settings.policies?.cancellationPolicy || "").slice(0, 3000),
      conditions: [context.settings.policies?.childPolicy, context.settings.policies?.taxPolicy].filter(Boolean)
    } : {}),
    offerKey: ""
  };
  offer.offerKey = hash([propertyId, stay, String(quote.rate_plan_id), offer, quote.nightly_rates.map(({ amount }) => amount),
    quote.refundable, quote.cancellation_policy, quote.meal_allocation]);
  return { quote, offer, room };
}

function parseStay(input, context, { checkCurrentDates = true } = {}) {
  const checkIn = validDate(input?.checkIn);
  const checkOut = validDate(input?.checkOut);
  const nights = (Date.parse(checkOut) - Date.parse(checkIn)) / DAY;
  if (nights < 1 || nights > 30) throw fail(400, "Choose a stay of 1 to 30 nights.");
  if (checkCurrentDates && (checkIn < context.today || Date.parse(checkOut) > Date.parse(context.today) + 365 * DAY)) {
    throw fail(400, "Choose dates from today through the next 365 days.");
  }
  const adults = guestCount(input.adults ?? 1, 1);
  const children = guestCount(input.children ?? 0, 0);
  if (checkCurrentDates && children && !context.settings.config.childFriendly) throw fail(400, "This property does not accept child guests through online booking.");
  return { checkIn, checkOut, adults, children };
}

function guestCount(value, minimum) {
  const count = typeof value === "number" || (typeof value === "string" && /^(?:0|[1-9]\d?)$/.test(value))
    ? Number(value) : NaN;
  if (!Number.isInteger(count) || count < minimum || count > 30) throw fail(400, "Enter a valid guest count.");
  return count;
}

function validDate(value) {
  const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value) : null;
  if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw fail(400, "Enter valid check-in and check-out dates.");
  }
  return value;
}

async function parseContact(propertyId, input) {
  const guest = new Guest({
    property_id: propertyId,
    name: normalizedText(input?.name),
    email: normalizedText(input?.email),
    phone: normalizedText(input?.phone),
    country: normalizedText(input?.country)
  });
  try {
    await guest.validate();
  } catch (error) {
    if (error.name !== "ValidationError") throw error;
    throw fail(400, Object.values(error.errors)[0].message);
  }
  return { name: guest.name, email: guest.email, phone: guest.phone, country: guest.country };
}

function normalizedText(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

function bookingReceipt(reservation, propertyName, settings) {
  return {
    reference: reservation.reservation_no,
    ...(sharingFor(settings).hotelDetails ? { propertyName } : {}),
    roomName: reservation.rooms[0]?.room_type_name || "",
    ratePlanId: reservation.rate_plan_id,
    ratePlanName: reservation.rate_plan_name,
    mealPlan: reservation.meal_plan,
    checkIn: reservation.check_in.toISOString().slice(0, 10),
    checkOut: reservation.check_out.toISOString().slice(0, 10),
    status: reservation.status,
    ...(reservation.website_payment ? { payment: paymentSummary(reservation) } : {}),
    currency: reservation.currency,
    total: reservation.financial_summary.grand_total
  };
}

function todayAt(timeZone) {
  const options = { year: "numeric", month: "2-digit", day: "2-digit" };
  try {
    return new Intl.DateTimeFormat("en-CA", { ...options, timeZone: timeZone || "UTC" }).format();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return new Intl.DateTimeFormat("en-CA", { ...options, timeZone: "UTC" }).format();
  }
}

function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function unavailable() {
  throw fail(404, "Online booking is unavailable for this property.");
}

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

module.exports = { publicPropertyDetails, searchPublicRooms, createPublicBooking };
