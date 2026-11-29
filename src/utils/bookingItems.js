/**
 * The rooms, cottages or venues one booking holds.
 *
 * One booking has one type (room, cottage or venue) and one or more items of that type. The guest
 * booking (/portal/book), the walk-in form (/reservations/new) and the reschedule form share these
 * rules: which ids are valid, what each item costs, and whether it is free at the chosen time.
 */
'use strict';

const db = require('../config/database');
const { FINAL_RESERVATION_STATUSES } = require('./reservationAvailability');
const { calculateCottageTotal } = require('./cottagePricing');

const RESOURCE_TABLES = { room: 'rooms', cottage: 'cottages', venue: 'venues' };
const RELEASED_STATUS_SQL = [...FINAL_RESERVATION_STATUSES].map(s => `'${s}'`).join(',');
const MAX_ITEMS = 30;

// Form value (a string, or an array from `item_ids[]`) → unique positive integer ids, in the order given.
function parseIdList(value) {
  const list = Array.isArray(value) ? value : (value === undefined || value === null || value === '' ? [] : [value]);
  const ids = [];
  for (const v of list) {
    const s = String(v).trim();
    if (!/^[1-9]\d{0,9}$/.test(s)) continue;
    const n = Number(s);
    if (!ids.includes(n)) ids.push(n);
  }
  return ids.slice(0, MAX_ITEMS);
}

// Item rows for these ids, in the order the ids were given (missing ids are left out).
async function loadItems(itemType, ids) {
  const table = RESOURCE_TABLES[itemType];
  if (!table || !ids.length) return [];
  const rows = await db.prepare(`SELECT * FROM ${table} WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  const byId = new Map(rows.map(r => [Number(r.id), r]));
  return ids.map(id => byId.get(id)).filter(Boolean);
}

// Lock the chosen rows until the transaction ends, so two bookings for the same item wait for each
// other instead of both passing the conflict check. Always in id order, to avoid deadlocks.
// Must run inside db.transaction(), before the conflict check.
async function lockItems(itemType, ids) {
  const table = RESOURCE_TABLES[itemType];
  if (!table || !ids.length) return;
  const sorted = [...ids].sort((a, b) => a - b);
  await db.prepare(`SELECT id FROM ${table} WHERE id IN (${sorted.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`).all(...sorted);
}

function nightsBetween(checkIn, checkOut) {
  if (!checkIn || !checkOut) return 0;
  return Math.round((Date.parse(String(checkOut).slice(0, 10)) - Date.parse(String(checkIn).slice(0, 10))) / 86400000);
}

/**
 * What one item costs for this schedule.
 *   room:    nightly price × nights (at least one night)
 *   cottage: its flat rate (the hours never change the price)
 *   venue:   its flat rate
 */
function linePrice(itemType, row, schedule) {
  const price = Number(row.price) || 0;
  if (itemType === 'room') return price * Math.max(nightsBetween(schedule.check_in_date, schedule.check_out_date), 1);
  if (itemType === 'cottage') return calculateCottageTotal(price);
  return price;
}

// "CD-01 – Casa Deluxe A" for rooms, the name for cottages and venues.
function itemLabel(itemType, row) {
  return itemType === 'room' && row.room_number ? `${row.room_number} – ${row.name}` : (row.name || `${itemType} #${row.id}`);
}

// [start, end) of a booking as comparable 'YYYY-MM-DD HH:MM' strings. Missing
// times mean the whole day; older venue rows only carry event_date.
function bookingWindow(row) {
  const startDate = String(row.check_in_date || row.event_date || '').slice(0, 10);
  if (!startDate) return null;
  const endDate   = String(row.check_out_date || startDate).slice(0, 10);
  const startTime = (!row.whole_day && String(row.start_time || '').slice(0, 5)) || '00:00';
  const endTime   = (!row.whole_day && String(row.end_time || '').slice(0, 5)) || '24:00';
  return { start: `${startDate} ${startTime}`, end: `${endDate} ${endTime}` };
}

function schedulesOverlap(itemType, existing, requested) {
  if (itemType === 'room') {
    // Nightly: a check-out day can be the next guest's check-in day.
    return Boolean(
      existing.check_in_date && existing.check_out_date &&
      requested.check_in_date && requested.check_out_date &&
      String(existing.check_in_date).slice(0, 10) < String(requested.check_out_date).slice(0, 10) &&
      String(existing.check_out_date).slice(0, 10) > String(requested.check_in_date).slice(0, 10)
    );
  }
  const a = bookingWindow(existing);
  const b = bookingWindow(requested);
  return Boolean(a && b && a.start < b.end && a.end > b.start);
}

// Umbrella tables are booked for the whole day, whatever times are entered.
const isUmbrellaTable = (itemType, row) => itemType === 'cottage' && (row?.name || '').trim().toLowerCase() === 'umbrella table';

async function isWholeDayItem(itemType, itemId) {
  if (itemType !== 'cottage') return false;
  return isUmbrellaTable(itemType, await db.prepare('SELECT name FROM cottages WHERE id = ?').get(itemId));
}

// Active bookings (pending, pencil, on hold, confirmed, checked in …) that hold items of this type.
async function activeHolds(itemType, itemIds, excludeReservationId) {
  const idFilter = itemIds && itemIds.length ? ` AND ri.item_id IN (${itemIds.map(() => '?').join(',')})` : '';
  return db.prepare(`
    SELECT ri.item_id, r.id, r.booking_ref, r.check_in_date, r.check_out_date, r.event_date, r.start_time, r.end_time
    FROM reservation_items ri
    JOIN reservations r ON r.id = ri.reservation_id
    WHERE ri.item_type = ? AND r.id <> ?${idFilter}
      AND r.status NOT IN (${RELEASED_STATUS_SQL})
  `).all(itemType, excludeReservationId || 0, ...(itemIds || []));
}

/**
 * First active reservation that holds this room / cottage / venue during the requested schedule, or null.
 * requested: { check_in_date, check_out_date, start_time, end_time, event_date?, whole_day? }
 */
async function findBookingConflict(itemType, itemId, requested, excludeReservationId = 0) {
  const rows = await activeHolds(itemType, [Number(itemId)], excludeReservationId);
  return rows.find(row => schedulesOverlap(itemType, row, requested)) || null;
}

/**
 * Every chosen item that is already booked for the schedule → [{ row, conflict }] (empty when all are free).
 * rows are item rows (loadItems); they need `name` so umbrella tables count as booked all day.
 */
async function findConflicts(itemType, rows, schedule, excludeReservationId = 0) {
  if (!rows.length) return [];
  const holds = await activeHolds(itemType, rows.map(r => Number(r.id)), excludeReservationId);
  const out = [];
  for (const row of rows) {
    const requested = { ...schedule, whole_day: isUmbrellaTable(itemType, row) };
    const conflict = holds.find(h => Number(h.item_id) === Number(row.id) && schedulesOverlap(itemType, h, requested));
    if (conflict) out.push({ row, conflict });
  }
  return out;
}

// "Casa Deluxe A (BK-2026-0040) and Casa Standard B (BK-2026-0041) are already booked …"
function conflictMessage(itemType, conflicts) {
  const names = conflicts.map(c => `${itemLabel(itemType, c.row)} (${c.conflict.booking_ref})`);
  const list = names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0];
  return `${list} ${names.length > 1 ? 'are' : 'is'} already booked for the selected dates and times. Nothing was saved; uncheck ${names.length > 1 ? 'them' : 'it'} or choose another time.`;
}

/**
 * Ids of the items of this type that are booked during the schedule (for the checklists).
 * A schedule without dates returns nothing.
 */
async function bookedItemIds(itemType, schedule, excludeReservationId = 0) {
  if (!RESOURCE_TABLES[itemType] || !(schedule.check_in_date || schedule.event_date)) return [];
  const holds = await activeHolds(itemType, null, excludeReservationId);
  if (!holds.length) return [];
  const names = itemType === 'cottage'
    ? new Map((await db.prepare('SELECT id, name FROM cottages').all()).map(r => [Number(r.id), r]))
    : new Map();
  const booked = new Set();
  for (const h of holds) {
    const requested = { ...schedule, whole_day: isUmbrellaTable(itemType, names.get(Number(h.item_id))) };
    if (schedulesOverlap(itemType, h, requested)) booked.add(Number(h.item_id));
  }
  return [...booked];
}

// After a booking stops holding its items (cancelled, rejected …): mark each one available again,
// unless another active booking still holds it.
async function releaseIfFree(itemType, itemId, reservationId) {
  const table = RESOURCE_TABLES[itemType];
  if (!table) return;
  const stillReserved = await db.prepare(`
    SELECT 1 FROM reservation_items ri JOIN reservations r ON r.id = ri.reservation_id
    WHERE ri.item_type = ? AND ri.item_id = ? AND r.id <> ? AND r.status NOT IN (${RELEASED_STATUS_SQL})
    LIMIT 1
  `).get(itemType, itemId, reservationId);
  if (!stillReserved) await db.prepare(`UPDATE ${table} SET status = 'available', updated_at = NOW() WHERE id = ? AND status = 'reserved'`).run(itemId);
}

// The item names of a booking, joined for messages: "Casa Deluxe A, Casa Deluxe B".
async function itemNamesFor(reservationId) {
  const rows = await db.prepare(`
    SELECT item_name FROM reservation_items
    WHERE reservation_id = ? AND item_type IN ('room','cottage','venue','event_package') ORDER BY id
  `).all(reservationId);
  return rows.map(r => r.item_name).filter(Boolean).join(', ');
}

module.exports = {
  RESOURCE_TABLES,
  MAX_ITEMS,
  parseIdList,
  loadItems,
  lockItems,
  nightsBetween,
  linePrice,
  itemLabel,
  bookingWindow,
  schedulesOverlap,
  isWholeDayItem,
  findBookingConflict,
  findConflicts,
  conflictMessage,
  bookedItemIds,
  releaseIfFree,
  itemNamesFor,
};
