# Create event workflow — 2026-11-29

## Purpose and storage

Create event schedules a venue (for example, a garden hall, restaurant or meeting
room) for a date and time. It does not reserve bedrooms, issue invoices or record
payments. Event data is saved in MongoDB's `events` collection with `property_id`.
Create, edit and delete history is retained in `booking_audit_logs` with
`entity_type: "event"`, the authenticated actor and changed fields.

## Permissions

Property Owner, Administrator and Front Desk can create, edit and delete events.
Existing general-member operational access is preserved. Finance and Housekeeping
cannot open or change events. Demo access remains read-only. All API reads and
writes still pass through the existing authentication and property access checks.

## Behaviour

- Venues are entered by name. Saved venues appear as suggestions and in the venue
  filter. Venue names ignore case and repeated whitespace when checking conflicts.
- All three statuses (Confirmed, Tentative and Blocked) reserve the venue.
- Events at different venues may overlap. At the same venue, one event may start
  exactly when another ends.
- Use an explicit End date for an overnight event. End date must be the Start
  date or the following day. The event appears on each date it occupies, including
  when only its second day is inside the displayed week.
- Existing records without end_date remain same-day events. There is no bulk
  migration or modification of existing hotel events.
- Calendar arithmetic uses calendar dates without local-time-to-UTC drift.
  Today is derived from the selected property's saved timezone.
- Organiser / contact starts with the signed-in user's name and remains editable.
  The audit actor is independently taken from authentication.
- Event listing fetches every API page in the displayed range, not only the first
  200 records.
- Stale edits/deletes are rejected. Close the form, refresh and reopen the event
  before retrying. The UI sends the saved version; direct API PATCH requests must
  provide version in the body and DELETE requests in the query.

## Concurrency and activity

Event mutations use the existing property inventory transaction guard. The guard
is written before reading venue availability; a concurrent transaction retries
with a fresh snapshot. Conflict checking, event mutation and activity logging
commit together. A failed audit-log write rolls back the event change. There is
no fallback to an unprotected save on databases without transaction support.
This requires a MongoDB replica set, as already required for room inventory.

## Manual test

1. Sign in as Owner/Admin or Front Desk and open Reservation → Create event.
2. Create an event at Garden Hall on Nov 29, 22:00, ending Nov 30, 02:00.
3. Refresh; confirm it appears on both dates and opens with its original dates.
4. Try another Garden Hall event on Nov 30, 01:00–03:00: it must be rejected.
   Starting at 02:00 should work. A different venue at 01:00 should also work.
5. Open one event in two tabs. Save a change in the first, then save or delete
   from the second: the stale operation must be rejected.
6. Use two tabs to submit the same venue and time together: only one may save.
7. Edit notes, then delete the test event. As Owner/Admin, open Settings →
   Activity Logs and filter Events. Creation, update and deletion must remain,
   including who performed each action.
8. Check mobile/desktop and light/dark mode. Create event should remain visible
   with the property accent background.

## Automated validation in this change

- Backend project tests: 355 passed.
- Frontend event calendar/API/permission tests: 7 passed.
- Frontend TypeScript check passed.
- Browser tests with fixture API responses passed at 390px and 1440px, in light
  and dark mode: button styling, week dates, overnight rendering, organiser,
  custom venue, date clearing, form submission, stale-edit error and versioned
  deletion.
- A temporary local MongoDB 8 replica set passed eight integration scenarios:
  real HTTP authentication/access, persisted writes, stale versions, overnight
  boundaries, simultaneous requests, legacy records, pagination/activity history
  and rollback when activity logging fails. Five simultaneous same-venue creates
  yielded one 201 and four 409 responses. Temporary records were removed.
- Atlas was unavailable during verification. No existing hotel data was changed.
  The live test can be repeated when Atlas is reachable:
  `npm run smoke:events`. It creates an isolated temporary property and users,
  tests the workflow, and removes its fixtures.

Relevant files: routes/create-event.js, services/event-booking.service.js,
db_models/create-event.model.js, test/event-booking.service.test.js,
scripts/live-events-smoke.js; frontend app/lib/event-calendar.ts,
app/lib/event-api.ts and reservation/create-event/event-bookings-page.tsx.
