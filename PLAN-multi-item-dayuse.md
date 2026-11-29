# Plan: multi-item bookings, same-day room bookings, venue types

## Deployment (as found)
Hostinger Node.js app with GitHub auto-deploy from `main`. A push to `main` builds and restarts the app;
`ensureSchema()` runs at start-up. Uploads live in `UPLOAD_PATH` outside the build folder, so deploys
don't touch them.

## Change 1: choose several items in one booking (checklist)
- New `src/utils/bookingItems.js`: loads the items, prices each one, finds conflicts per item, locks rows.
- `POST /portal/book` and `POST /reservations` take `item_ids[]` for room / cottage / venue bookings.
  Each id is checked: it exists, it is active, guests can book it online (guest bookings only), and it is
  not already booked at that time. The capacity check uses the total capacity of the chosen items
  (guests only). In one transaction: `SELECT … FOR UPDATE` on the chosen rows, a conflict check per item,
  one reservation, one booking ref, one `reservation_items` row per item. If any item conflicts, nothing
  is saved and the message names the item.
- Event packages keep their single venue + package flow.
- Views: `reservations/form.xian` and `portal/book.xian` replace the dropdown with a checklist
  (code, name, capacity, rate, day-use rate). Booked items are disabled and labelled. The summary shows
  how many are selected, their combined capacity, the total and the downpayment.
- Places that handle the booked rooms (status, check-in, checkout, cancel, refund, reconciler,
  reschedule, blocked periods) already loop over `reservation_items`; checked one by one. The staff
  calendar now shows one entry per booking with every item name.
- Existing single-item bookings are unchanged (no data migration).

## Change 2: same-day (day-use) room bookings
- Rooms may check out on the check-in date when both times are given and the end is after the start.
- Room overlap uses full date-times: start = check-in date + (start_time or the Settings check-in time),
  end = check-out date + (end_time or the Settings check-out time). This replaces the date-only check in
  the portal, walk-in, reschedule, /stay blocked periods and checklist availability.
- `rooms.day_rate DECIMAL(10,2) NULL` (ensureSchema + schema.sql). A same-day booking costs the
  day_rate, or one night if no day_rate is set.
- Reconciler: a same-day room booking is completed after its end time, not at midnight. Overnight rooms
  keep the current rule.
- UI shows "Day use (date, start–end)" instead of "0 nights".

## Change 3: venue types
- `src/utils/venueTypes.js` holds the one list (Function Hall, Pavilion). The form, the validator and the
  list filter all use it. `venues.venue_type` is already VARCHAR(50), so no ALTER is needed.
- After deploy: set the type of the active "Main House Function Hall" (id 1) to `function_hall`.

## Risks
- Datetime overlap could flag existing bookings. Checked against a copy of production data: no current
  room bookings overlap.
- Reconciler timing: a dry run (`scripts/dry-run-reconciler.js`) compares the old and new rules.
- Concurrency: rows are locked in id order to avoid deadlocks; the lock is the first statement in the
  transaction.
