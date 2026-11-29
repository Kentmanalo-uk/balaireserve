/**
 * Read-only check of the reservation reconciler before deploying a change to it.
 *
 *   TZ=UTC node scripts/dry-run-reconciler.js            (uses the .env database)
 *   TZ=UTC DB_NAME=balai_reserve_test node scripts/dry-run-reconciler.js
 *
 * Nothing is written. It lists:
 *   1. which active reservations the NEW rule (src/utils/reservationAvailability.js) would auto-complete
 *      and release right now, next to the OLD rule (copied below);
 *   2. the same comparison hour by hour for the next 60 days: any reservation the new rule would
 *      complete EARLIER than the old one;
 *   3. active room bookings that the new date-and-time overlap rule sees as overlapping each other
 *      (they would block each other's reschedule).
 * Run it with TZ=UTC: the live server's clock is UTC, and the old rule used the server's local time.
 * Exit code 1 when the new rule would change a reservation the old one would not.
 */
'use strict';

require('dotenv').config();
const db = require('../src/config/database');
const { findExpiredReservations, FINAL_RESERVATION_STATUSES, ADMIN_HELD_STATUSES } = require('../src/utils/reservationAvailability');
const { schedulesOverlap, settingTimes } = require('../src/utils/bookingItems');

const SKIPPED = [...FINAL_RESERVATION_STATUSES, ...ADMIN_HELD_STATUSES].map(s => `'${s}'`).join(', ');

// The reconciler query as it was before this change.
async function oldExpired(at) {
  const today = at.toISOString().slice(0, 10);
  const currentTime = at.toTimeString().slice(0, 5);
  return db.prepare(`
    SELECT id, booking_ref, status, reservation_type, check_in_date, check_out_date, event_date, start_time, end_time
    FROM reservations
    WHERE status NOT IN (${SKIPPED})
      AND (
        (reservation_type = 'room' AND check_out_date IS NOT NULL AND check_out_date <= ?)
        OR
        (reservation_type IN ('cottage', 'venue', 'event')
          AND COALESCE(check_out_date, check_in_date, event_date) IS NOT NULL
          AND (
            COALESCE(check_out_date, check_in_date, event_date) < ?
            OR (
              COALESCE(check_out_date, check_in_date, event_date) = ?
              AND end_time IS NOT NULL AND end_time <> '' AND end_time <= ?
            )
          ))
      )
  `).all(today, today, today, currentTime);
}

const fmt = r => `${r.booking_ref} #${r.id} ${r.reservation_type} ${r.status} ${String(r.check_in_date || r.event_date || '').slice(0, 10)}→${String(r.check_out_date || '').slice(0, 10)} ${r.start_time || ''}-${r.end_time || ''}`;

async function main() {
  const now = new Date();
  console.log(`Database: ${process.env.DB_NAME}   now: ${now.toISOString()} (TZ=${process.env.TZ || 'local'})\n`);

  // 1. Right now
  const [oldNow, newNow] = [await oldExpired(now), await findExpiredReservations(db, now)];
  const oldIds = new Set(oldNow.map(r => r.id)), newIds = new Set(newNow.map(r => r.id));
  console.log(`1. Right now — old rule would complete ${oldNow.length}, new rule ${newNow.length}.`);
  for (const r of newNow) console.log(`   ${oldIds.has(r.id) ? 'both' : 'NEW ONLY'}  ${fmt(r)}`);
  for (const r of oldNow) if (!newIds.has(r.id)) console.log(`   old only  ${fmt(r)}  (new rule waits for its end time)`);
  const extraNow = newNow.filter(r => !oldIds.has(r.id));

  // 2. Hour by hour for 60 days: first moment each rule would complete each reservation
  const firstOld = new Map(), firstNew = new Map();
  for (let h = 0; h <= 60 * 24; h++) {
    const at = new Date(now.getTime() + h * 3600000);
    for (const r of await oldExpired(at)) if (!firstOld.has(r.id)) firstOld.set(r.id, { at, r });
    for (const r of await findExpiredReservations(db, at)) if (!firstNew.has(r.id)) firstNew.set(r.id, { at, r });
  }
  const earlier = [];
  for (const [id, n] of firstNew) {
    const o = firstOld.get(id);
    if (!o || n.at < o.at) earlier.push({ r: n.r, newAt: n.at, oldAt: o ? o.at : null });
  }
  console.log(`\n2. Next 60 days — reservations the new rule would complete earlier than the old rule: ${earlier.length}`);
  for (const e of earlier) console.log(`   ${fmt(e.r)}  new ${e.newAt.toISOString()}  old ${e.oldAt ? e.oldAt.toISOString() : 'never'}`);
  const later = [...firstOld].filter(([id, o]) => firstNew.has(id) && firstNew.get(id).at > o.at);
  console.log(`   (completed later by the new rule: ${later.length}${later.length ? ' — ' + later.map(([, o]) => o.r.booking_ref).join(', ') : ''})`);

  // 3. Active room bookings that overlap under the date + time rule
  const times = await settingTimes();
  const holds = await db.prepare(`
    SELECT ri.item_id, r.id, r.booking_ref, r.check_in_date, r.check_out_date, r.start_time, r.end_time
    FROM reservation_items ri JOIN reservations r ON r.id = ri.reservation_id
    WHERE ri.item_type = 'room' AND r.status NOT IN ('completed','cancelled','rejected','no_show','checked_out')
  `).all();
  const clashes = [];
  for (let i = 0; i < holds.length; i++) for (let j = i + 1; j < holds.length; j++) {
    const a = holds[i], b = holds[j];
    if (a.item_id === b.item_id && a.id !== b.id && schedulesOverlap('room', a, b, times)) clashes.push([a, b]);
  }
  console.log(`\n3. Active room bookings that overlap under the date + time rule: ${clashes.length}`);
  for (const [a, b] of clashes) console.log(`   room ${a.item_id}: ${fmt({ ...a, reservation_type: 'room', status: '' })}  ×  ${fmt({ ...b, reservation_type: 'room', status: '' })}`);

  const changed = extraNow.length + earlier.length;
  console.log(`\nResult: ${changed ? 'STOP — the new rule changes ' + changed + ' reservation(s) the old rule would not.' : 'OK — the new rule never completes or releases a reservation before the old rule would.'}`);
  process.exit(changed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(2); });
