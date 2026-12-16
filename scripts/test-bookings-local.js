/**
 * End-to-end checks for multi-item bookings, same-day (day-use) room bookings and venue types.
 *
 * Runs against a LOCAL copy of the app and database only: it creates and changes bookings.
 *   DB_NAME=balai_reserve_test PORT=3055 node app.js          (in one terminal)
 *   DB_NAME=balai_reserve_test node scripts/test-bookings-local.js http://localhost:3055
 *
 * Needs three accounts in the test database (password TestPass123!):
 *   qa-admin@local.test (admin), qa-guest@local.test and qa-guest2@local.test (customers).
 * Uses dates in 2027 so it never collides with the real bookings in the copy.
 */
'use strict';

require('dotenv').config();
const BASE = process.argv[2] || 'http://localhost:3055';
if (!/_test$/.test(process.env.DB_NAME || '') || !/^http:\/\/(localhost|127\.0\.0\.1)/.test(BASE)) {
  console.error('Refusing to run: set DB_NAME to a *_test database and use a localhost URL.');
  process.exit(2);
}
const db = require('../src/config/database');
const PASSWORD = 'TestPass123!';

let passed = 0, failed = 0;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

// ── Tiny HTTP client with a cookie jar ──────────────────────────────────────
function client() {
  const jar = new Map();
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const store = (res) => {
    for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
      const [pair] = c.split(';'); const i = pair.indexOf('=');
      jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  };
  async function request(method, path, form) {
    const body = form ? new URLSearchParams(form).toString() : undefined;
    const res = await fetch(BASE + path, {
      method, redirect: 'manual', body,
      headers: { Cookie: cookieHeader(), ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), Accept: 'text/html,application/json' },
    });
    store(res);
    const text = await res.text();
    return { status: res.status, location: res.headers.get('location') || '', text };
  }
  return {
    _cookie: cookieHeader,
    get: (p) => request('GET', p),
    post: (p, form) => request('POST', p, form),
    async login(email) { const r = await request('POST', '/auth/login', { email, password: PASSWORD }); if (r.status !== 302) throw new Error('login failed ' + email); },
    // The flash message shown after a redirect.
    async flash(location) {
      const r = await request('GET', location.replace(BASE, ''));
      const m = r.text.match(/class="alert[^"]*alert-(danger|success|warning|info)[^"]*"[\s\S]*?<\/(div|span|p)>/);
      return m ? m[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    },
  };
}
// Form fields as an array of pairs so item_ids[] can repeat.
// Guest room / cottage / venue posts need a Day Tour / Night Swimming choice; default it from num_guests.
const form = (obj, ids = []) => { if (obj.contact_phone && obj.reservation_type !== 'event' && !obj.visit_session) obj = { visit_session: 'day', adults: obj.num_guests, ...obj }; const p = Object.entries(obj); for (const id of ids) p.push(['item_ids[]', String(id)]); return p; };
const idFrom = (loc, prefix) => { const m = new RegExp(prefix + '(\\d+)').exec(loc || ''); return m ? Number(m[1]) : null; };

async function itemsOf(resId) {
  return db.prepare('SELECT item_type, item_id, item_name, unit_price, total_price FROM reservation_items WHERE reservation_id = ? ORDER BY id').all(resId);
}
async function statusOf(table, id) { return (await db.prepare(`SELECT status FROM ${table} WHERE id = ?`).get(id)).status; }
async function countReservations() { return (await db.prepare('SELECT COUNT(*) AS n FROM reservations').get()).n; }

function walkIn(extra, ids) {
  return form({
    guest_first_name: 'QA', guest_last_name: 'Walkin', guest_phone: '09171234567', num_guests: '2',
    payment_method: 'cash', initial_status: 'pending', ...extra,
  }, ids);
}

// Bookings left by an earlier run of this script (QA accounts only), so it can run again.
async function cleanup() {
  const ids = (await db.prepare(`SELECT r.id FROM reservations r JOIN customers c ON c.id = r.customer_id
    LEFT JOIN users u ON u.id = c.user_id
    WHERE (c.first_name = 'QA' AND c.last_name = 'Walkin') OR u.email LIKE 'qa-%@local.test'`).all()).map(r => r.id);
  for (const id of ids) {
    for (const t of ['reservation_status_history', 'reservation_items', 'payments', 'qr_codes', 'guests', 'check_ins', 'check_outs', 'refund_requests']) {
      await db.prepare(`DELETE FROM ${t} WHERE reservation_id = ?`).run(id);
    }
    await db.prepare('DELETE FROM reservations WHERE id = ?').run(id);
  }
  await db.prepare('UPDATE rooms SET day_rate = NULL WHERE id = 11').run();
  if (ids.length) console.log(`(removed ${ids.length} booking(s) from an earlier run)`);
}

async function main() {
  await cleanup();
  await setRates(0);   // the older checks expect item prices only; fees are checked at the end
  const staff = client(); await staff.login('qa-admin@local.test');
  const guest = client(); await guest.login('qa-guest@local.test');
  const guest2 = client(); await guest2.login('qa-guest2@local.test');
  const bookPage = await guest.get('/portal/book');
  const payMethod = (/name="payment_method" id="pm_\w+" value="(\w+)"/.exec(bookPage.text) || [])[1] || 'gcash';

  // ═══ CHANGE 1: several items per booking ═══════════════════════════════════
  // 1 item (walk-in)
  let r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-03-01', check_out_date: '2027-03-03', total_amount: '6000' }, [3]));
  const oneId = idFrom(r.location, '/reservations/');
  let it = oneId ? await itemsOf(oneId) : [];
  check('walk-in: one room', !!oneId && it.length === 1 && it[0].item_id === 3, `items=${it.length}`);

  // 3 items (walk-in) — each line priced for 2 nights
  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-03-01', check_out_date: '2027-03-03', total_amount: '21400' }, [1, 8, 9]));
  const threeId = idFrom(r.location, '/reservations/');
  it = threeId ? await itemsOf(threeId) : [];
  check('walk-in: three rooms, one booking, one line each', !!threeId && it.length === 3 && it.map(i => i.item_id).join() === '1,8,9',
    `lines=${it.map(i => i.item_name + ':' + i.total_price).join(', ')}`);
  check('walk-in: each line priced for its nights', it.length === 3 && it[0].total_price === 5400 && it[1].total_price === 6000 && it[2].total_price === 5400);
  const ref3 = threeId && (await db.prepare('SELECT booking_ref FROM reservations WHERE id = ?').get(threeId)).booking_ref;
  const qrCount = threeId && (await new Promise(res => setTimeout(res, 800)).then(() => db.prepare('SELECT COUNT(*) AS n FROM qr_codes WHERE reservation_id = ?').get(threeId))).n;
  check('walk-in: one booking ref and one QR code', /^BK-\d{4}-\d{4}$/.test(ref3 || '') && qrCount === 1, `${ref3}, qr=${qrCount}`);
  for (const id of [1, 8, 9]) check(`walk-in: room ${id} marked reserved`, (await statusOf('rooms', id)) === 'reserved');

  // One conflicting item → whole booking refused, item named
  let before = await countReservations();
  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-03-02', check_out_date: '2027-03-04', total_amount: '9000' }, [10, 3]));
  check('walk-in: one conflicting room refuses the whole booking', r.status === 200 && (await countReservations()) === before);
  check('walk-in: the conflicting room is named', /CD-01 – Casa Deluxe A/.test(r.text) && /already booked/.test(r.text));

  // Guest: 2 cottages; capacity is the sum
  r = await guest.post('/portal/book', form({ reservation_type: 'cottage', check_in_date: '2027-03-05', start_time: '09:00', end_time: '17:00',
    num_guests: '18', payment_method: payMethod, contact_phone: '09171234567' }, [1, 4]));
  const cotId = idFrom(r.location, '/portal/my-reservations/');
  it = cotId ? await itemsOf(cotId) : [];
  const cotRes = cotId && await db.prepare('SELECT total_amount, downpayment_req FROM reservations WHERE id = ?').get(cotId);
  check('guest: two cottages in one booking (18 guests fit 10+10)', !!cotId && it.length === 2, `${r.location} items=${it.length}`);
  check('guest: total = sum of cottage rates, downpayment = ceil(50%)', cotRes && cotRes.total_amount === 1000 && cotRes.downpayment_req === 500, JSON.stringify(cotRes));

  r = await guest.post('/portal/book', form({ reservation_type: 'cottage', check_in_date: '2027-03-06', start_time: '09:00', end_time: '17:00',
    num_guests: '25', payment_method: payMethod, contact_phone: '09171234567' }, [1, 4]));
  check('guest: guest count above the combined capacity is refused', r.status === 302 && /\/portal\/book$/.test(r.location) && /fit 20 guests together/.test(await guest.flash(r.location)));

  // Concurrency: two guests book the same room at the same moment → only one succeeds
  before = await countReservations();
  const both = await Promise.all([guest, guest2].map(c => c.post('/portal/book', form({ reservation_type: 'room', check_in_date: '2027-04-01', check_out_date: '2027-04-02',
    num_guests: '2', payment_method: payMethod, contact_phone: '09171234567' }, [11]))));
  const ok = both.filter(x => /\/portal\/my-reservations\/\d+/.test(x.location)).length;
  check('concurrent: two bookings for the same room → exactly one succeeds', ok === 1 && (await countReservations()) === before + 1, both.map(b => b.location).join(' | '));

  // Guest cancel releases all items
  r = await guest.post(`/portal/my-reservations/${cotId}/cancel`, {});
  check('guest cancel: booking cancelled', (await db.prepare('SELECT status FROM reservations WHERE id = ?').get(cotId)).status === 'cancelled');
  // Maple Cottage 1/2 may also be reserved by real bookings in the copy, so check that nothing of ours still holds them.
  const holds = await db.prepare(`SELECT COUNT(*) AS n FROM reservation_items ri JOIN reservations r ON r.id = ri.reservation_id
    WHERE r.id = ? AND r.status NOT IN ('cancelled','rejected','completed','no_show','checked_out')`).get(cotId);
  check('guest cancel: no item still held by the cancelled booking', holds.n === 0);

  // Check-in occupies all items; checkout frees all items
  r = await staff.post(`/reservations/${threeId}/status`, { status: 'checked_in' });
  const occ = await Promise.all([1, 8, 9].map(id => statusOf('rooms', id)));
  check('check-in: every room occupied', occ.every(s => s === 'occupied'), occ.join(','));
  await staff.post(`/reservations/${threeId}/collect-balance`, { payment_method: 'cash' });
  r = await staff.post(`/reservations/${threeId}/status`, { status: 'completed' });
  const freed = await Promise.all([1, 8, 9].map(id => statusOf('rooms', id)));
  check('checkout: every room available again', freed.every(s => s === 'available'), freed.join(','));

  // performCheckIn (QR / desk check-in) on a multi-room booking for today
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 32 * 3600e3).toISOString().slice(0, 10);
  r = await staff.post('/reservations', walkIn({ reservation_type: 'cottage', check_in_date: today, check_out_date: today, start_time: '00:00', end_time: '23:59', total_amount: '600', payment_now: '600' }, [5, 7]));
  const todayId = idFrom(r.location, '/reservations/');
  if (todayId) {
    const { performCheckIn } = require('../src/utils/checkin');
    const out = await performCheckIn(todayId, 59, 'manual');
    const st = await Promise.all([5, 7].map(id => statusOf('cottages', id)));
    check('performCheckIn: every cottage occupied', out.ok && st.every(s => s === 'occupied'), JSON.stringify(out.reason || '') + ' ' + st.join(','));
    await staff.post(`/reservations/${todayId}/status`, { status: 'cancelled' });
  } else check('performCheckIn: every cottage occupied', false, 'could not create the booking: ' + r.status);

  // Reschedule with a conflict is rejected
  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-03-10', check_out_date: '2027-03-11', total_amount: '3000' }, [3]));
  const resId = idFrom(r.location, '/reservations/');
  r = await staff.post(`/reservations/${resId}/reschedule`, { check_in_date: '2027-03-02', check_out_date: '2027-03-03' });
  const after = await db.prepare('SELECT check_in_date FROM reservations WHERE id = ?').get(resId);
  check('reschedule onto a booked room is refused', String(after.check_in_date).slice(0, 10) === '2027-03-10' && /already booked/.test(await staff.flash(r.location)));

  // An old single-item reservation from production still displays
  const old = await db.prepare(`SELECT r.id FROM reservations r WHERE r.id < 125 AND r.reservation_type = 'room' ORDER BY r.id DESC LIMIT 1`).get();
  r = await staff.get(`/reservations/${old.id}`);
  check('old single-item reservation page loads', r.status === 200 && /Booked items/.test(r.text), `#${old.id}`);
  r = await staff.get('/reservations/view/calendar');
  check('staff calendar loads', r.status === 200);
  r = await guest.get('/portal/calendar');
  check('old availability calendar link redirects to rooms', r.status === 302 && /\/portal\/rooms$/.test(r.location), r.location);
  r = await guest.get('/portal/calendar/feed');
  check('availability calendar feed is gone', r.status === 404, String(r.status));
  r = await staff.get('/reservations/availability?type=room&check_in_date=2027-03-01&check_out_date=2027-03-02');
  check('availability endpoint lists the booked room', r.status === 200 && JSON.parse(r.text).booked.includes(3), r.text);

  await extraChecks({ staff, guest, guest2, payMethod, check, walkIn, form, idFrom, itemsOf, statusOf, db });

  console.log(`\n${passed} passed, ${failed} failed`);
  await db.close?.();
  process.exit(failed ? 1 : 0);
}

// ═══ CHANGE 2: same-day (day-use) room bookings and the day-use rate ═══════════
async function extraChecks({ staff, guest, payMethod }) {
  const { findExpiredReservations } = require('../src/utils/reservationAvailability');
  const resOf = (id) => db.prepare('SELECT * FROM reservations WHERE id = ?').get(id);
  const guestRoom = (extra, ids) => form({ reservation_type: 'room', num_guests: '2', payment_method: payMethod, contact_phone: '09171234567', ...extra }, ids);

  // Day-use rate saved through the room form (multipart, like the browser), and validated
  const room11 = await db.prepare('SELECT r.*, rt.id AS rt FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id WHERE r.id = 11').get();
  const editRoom = async (dayRate) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ name: room11.name, description: room11.description || '', room_type_id: room11.room_type_id,
      capacity: room11.capacity, price: room11.price, day_rate: dayRate, floor: room11.floor || '', status: room11.status })) fd.append(k, String(v));
    return fetch(BASE + '/rooms/11/edit', { method: 'POST', body: fd, redirect: 'manual', headers: { Cookie: staff._cookie() } });
  };
  let r = await editRoom('-5');
  check('room form: a negative day-use rate is refused', (await db.prepare('SELECT day_rate FROM rooms WHERE id = 11').get()).day_rate === null);
  r = await editRoom('2500');
  check('room form: day-use rate saved', (await db.prepare('SELECT day_rate FROM rooms WHERE id = 11').get()).day_rate === 2500, 'status ' + r.status);
  r = await staff.get('/rooms/11/edit');
  check('room form shows the day-use field', /name="day_rate"[^>]*value="2500/.test(r.text.replace(/\s+/g, ' ')) && /Leave blank to charge the nightly rate/.test(r.text));

  // Walk-in day tour, MH-01 (room 7), 08:00–17:00
  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-06-01', check_out_date: '2027-06-01', start_time: '08:00', end_time: '17:00', total_amount: '12000' }, [7]));
  const tourId = idFrom(r.location, '/reservations/');
  check('walk-in: same-day room booking 08:00–17:00 succeeds', !!tourId, r.status + ' ' + (r.text.match(/<li>([^<]+)<\/li>/) || [])[1]);

  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-06-05', check_out_date: '2027-06-05', start_time: '17:00', end_time: '08:00', total_amount: '12000' }, [7]));
  check('walk-in: same-day with time-out before time-in is refused', r.status === 200 && /Time-out must be after time-in/.test(r.text));
  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-06-05', check_out_date: '2027-06-05', total_amount: '12000' }, [7]));
  check('walk-in: same-day without times is refused', r.status === 200 && /enter the time-in and time-out/.test(r.text));
  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-06-01', check_out_date: '2027-06-01', start_time: '16:00', end_time: '20:00', total_amount: '12000' }, [7]));
  check('walk-in: overlapping day tour is refused', r.status === 200 && /already booked/.test(r.text));
  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-06-01', check_out_date: '2027-06-02', total_amount: '12000' }, [7]));
  check('walk-in: overnight arriving 14:00 the same day as a day tour is refused', r.status === 200 && /already booked/.test(r.text));

  // Back-to-back: stay ends 12:00, the next starts 14:00 (room 8); a day tour 12:00–14:00 fits between
  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-06-10', check_out_date: '2027-06-11', total_amount: '3000' }, [8]));
  const a8 = idFrom(r.location, '/reservations/');
  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-06-11', check_out_date: '2027-06-12', total_amount: '3000' }, [8]));
  check('back-to-back stays (12:00 out → 14:00 in) are allowed', !!a8 && !!idFrom(r.location, '/reservations/'));
  r = await staff.post('/reservations', walkIn({ reservation_type: 'room', check_in_date: '2027-06-11', check_out_date: '2027-06-11', start_time: '12:00', end_time: '14:00', total_amount: '3000' }, [8]));
  check('day tour 12:00–14:00 between two stays is allowed', !!idFrom(r.location, '/reservations/'));

  // Guest day use: nightly rate when no day-use rate (MV-01), the day-use rate when set (MV-02)
  r = await guest.post('/portal/book', guestRoom({ check_in_date: '2027-06-02', check_out_date: '2027-06-02', start_time: '08:00', end_time: '17:00' }, [10]));
  const g10 = idFrom(r.location, '/portal/my-reservations/');
  check('guest: same-day room booking 08:00–17:00 succeeds', !!g10, r.location);
  check('guest: day use without a day-use rate costs one night', g10 && (await resOf(g10)).total_amount === 5000);
  r = await guest.post('/portal/book', guestRoom({ check_in_date: '2027-06-02', check_out_date: '2027-06-02', start_time: '08:00', end_time: '17:00' }, [11]));
  const g11 = idFrom(r.location, '/portal/my-reservations/');
  check('guest: day use with a day-use rate costs the day-use rate', g11 && (await resOf(g11)).total_amount === 2500, g11 && String((await resOf(g11)).total_amount));
  r = await guest.post('/portal/book', guestRoom({ check_in_date: '2027-06-02', check_out_date: '2027-06-03' }, [11]));
  check('guest: overnight after the day tour (arriving 14:00) is refused', /\/portal\/book$/.test(r.location) && /already reserved/.test(await guest.flash(r.location)));
  r = await guest.post('/portal/book', guestRoom({ check_in_date: '2027-06-04', check_out_date: '2027-06-04', start_time: '15:00', end_time: '09:00' }, [11]));
  check('guest: same-day with time out before time in is refused', /\/portal\/book$/.test(r.location) && /Time out must be after time in/.test(await guest.flash(r.location)));
  r = await guest.post('/portal/book', guestRoom({ check_in_date: '2027-06-04', check_out_date: '2027-06-04' }, [11]));
  check('guest: same-day without times is refused', /\/portal\/book$/.test(r.location) && /choose your time in and time out/.test(await guest.flash(r.location)));
  r = await guest.post('/portal/book', guestRoom({ check_in_date: '2027-06-20', check_out_date: '2027-06-22' }, [11]));
  const g11n = idFrom(r.location, '/portal/my-reservations/');
  check('guest: overnight ignores the day-use rate (2 nights × nightly)', g11n && (await resOf(g11n)).total_amount === 10000);

  // Availability for the checklist sees the day tour
  r = await guest.get('/portal/book/availability?type=room&check_in_date=2027-06-02&check_out_date=2027-06-03');
  check('availability: overnight arriving the day of a day tour shows the room as booked', JSON.parse(r.text).booked.includes(10), r.text);
  r = await guest.get('/portal/book/availability?type=room&check_in_date=2027-06-02&check_out_date=2027-06-02&start_time=17:00&end_time=20:00');
  check('availability: a later day tour the same day is free', !JSON.parse(r.text).booked.includes(10), r.text);

  // Reschedule a same-day booking on /reservations/:id
  r = await staff.post(`/reservations/${tourId}/reschedule`, { check_in_date: '2027-06-03', check_out_date: '2027-06-03', start_time: '09:00', end_time: '15:00' });
  const moved = await resOf(tourId);
  check('reschedule: same-day booking moves to a new day and hours', String(moved.check_in_date).slice(0, 10) === '2027-06-03' && String(moved.start_time).slice(0, 5) === '09:00', await staff.flash(r.location));
  r = await staff.post(`/reservations/${tourId}/reschedule`, { check_in_date: '2027-06-03', check_out_date: '2027-06-03', start_time: '15:00', end_time: '09:00' });
  check('reschedule: same-day with time-out before time-in is refused', /Time-out must be after time-in/.test(await staff.flash(r.location)));
  r = await staff.get(`/reservations/${tourId}`);
  check('staff page shows "Day use"', /<dt>Day use<\/dt>/.test(r.text));
  r = await guest.get(`/portal/my-reservations/${g11}`);
  check('guest page shows "Day use"', /<dt>Day use<\/dt>/.test(r.text));
  r = await guest.get('/portal/my-reservations');
  check('guest list shows "Day use" instead of 0 nights', /Day use/.test(r.text) && !/\b0 nights\b/.test(r.text));

  // Reconciler: completes the day tour after its end time (15:00 resort time), not at midnight
  const at = (resortIso) => new Date(Date.parse(resortIso + ':00+08:00'));
  const has = async (iso) => (await findExpiredReservations(db, at(iso))).some(x => x.id === tourId);
  check('reconciler: not completed at midnight of the day', !(await has('2027-06-03T00:30')));
  check('reconciler: not completed during the day tour', !(await has('2027-06-03T14:59')));
  check('reconciler: completed after the end time', await has('2027-06-03T15:01'));

  // /stay room page and portal cards show both prices
  r = await guest.get('/stay/room/11');
  check('/stay room page shows "Day use ₱X · Overnight ₱Y"', /Day use ₱2,500 · Overnight ₱5,000/.test(r.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')));
  r = await guest.get('/portal/rooms');
  check('portal room card shows the day-use rate', /Day use\s*<\/span>\s*<strong>₱2,500/.test(r.text));

  if (typeof venueChecks === 'function') await venueChecks({ staff, guest });
  await entranceChecks({ staff, guest, payMethod });
}

// ═══ Entrance fees ═══════════════════════════════════════════════════════════
async function setRates(on) {
  await db.prepare("DELETE FROM settings WHERE `key` LIKE 'entrance\\_%'").run();
  if (on === 0) for (const k of ['day_adult', 'day_kid', 'day_senior', 'night_adult', 'night_kid', 'night_senior']) {
    await db.prepare("INSERT INTO settings (`key`, value, label, group_name) VALUES (?, '0', 'Entrance rate', 'booking')").run('entrance_' + k);
  }
}

async function entranceChecks({ staff, guest, payMethod }) {
  await setRates('default');
  const book = (extra, ids) => guest.post('/portal/book', form({ reservation_type: 'cottage', check_in_date: '2027-07-01', num_guests: '1', payment_method: payMethod, contact_phone: '09171234567', ...extra }, ids));
  const resOf = (id) => db.prepare('SELECT visit_session, num_guests, total_amount, downpayment_req FROM reservations WHERE id = ?').get(id);
  const cottage = await db.prepare('SELECT price FROM cottages WHERE id = 1').get();

  let r = await book({ visit_session: 'day', adults: '2', kids: '1', seniors: '1', start_time: '08:00', end_time: '17:00' }, [1]);
  let id = idFrom(r.location, '/portal/my-reservations/');
  let row = id && await resOf(id);
  const day = cottage.price + 2 * 120 + 100 + 100;
  check('day tour: total = cottage + adults×120 + kids×100 + seniors×100', row && row.total_amount === day && row.visit_session === 'day' && row.num_guests === 4, JSON.stringify(row) + ' expected ' + day);
  check('day tour: downpayment is 50% of the total including entrance', row && row.downpayment_req === Math.ceil(day / 2));
  let lines = id ? (await itemsOf(id)).filter(i => i.item_type === 'entrance') : [];
  check('day tour: one breakdown line per kind of guest', lines.length === 3 && lines.reduce((s, l) => s + l.total_price, 0) === 440);
  r = await guest.get('/portal/my-reservations/' + id);
  check('guest booking page shows the breakdown', /Day Tour entrance: Adult/.test(r.text) && /<dt>Visit<\/dt><dd>Day Tour/.test(r.text) && /id="proofImageInput"/.test(r.text));
  r = await staff.get('/reservations/' + id);
  check('staff page shows the breakdown', /Night Swimming|Day Tour entrance: Senior/.test(r.text));

  r = await book({ visit_session: 'night', adults: '1', kids: '1', seniors: '1', start_time: '18:00', end_time: '22:00' }, [1]);
  id = idFrom(r.location, '/portal/my-reservations/');
  row = id && await resOf(id);
  check('night swimming after a day tour on the same cottage: 140 + 120 + 120', row && row.total_amount === cottage.price + 380, JSON.stringify(row));

  r = await book({ check_in_date: '2027-07-02', visit_session: '', adults: '1', start_time: '08:00', end_time: '17:00', num_guests: '1' }, [1]);
  check('no Day Tour / Night Swimming choice is refused', /\/portal\/book$/.test(r.location), r.location);
  r = await book({ check_in_date: '2027-07-02', visit_session: 'day', adults: '0', start_time: '08:00', end_time: '17:00' }, [1]);
  check('nobody coming is refused', /\/portal\/book$/.test(r.location), r.location);

  r = await staff.post('/reservations', walkIn({ reservation_type: 'cottage', check_in_date: '2027-07-03', check_out_date: '2027-07-03', start_time: '08:00', end_time: '17:00', total_amount: '740', visit_session: 'day', adults: '2', kids: '0', seniors: '0' }, [1]));
  id = idFrom(r.location, '/reservations/');
  lines = id ? await itemsOf(id) : [];
  check('walk-in: entrance line saved and lines add up to the total', lines.length === 2 && lines.reduce((s, l) => s + l.total_price, 0) === 740, JSON.stringify(lines.map(l => l.total_price)));

  r = await guest.get('/portal/book?type=cottage');
  check('booking page offers Day Tour and Night Swimming', /name="visit_session"/.test(r.text) && /Night Swimming/.test(r.text) && /name="seniors"/.test(r.text));
  r = await staff.get('/reservations/new');
  check('walk-in form offers Day Tour and Night Swimming', /name="visit_session"/.test(r.text));
  r = await staff.get('/settings?tab=booking');
  check('settings show the entrance rates', /name="entrance_night_adult"[\s\S]{0,120}value="140"/.test(r.text));
  r = await guest.get('/portal/rooms');
  check('guest pages no longer link to the availability calendar', !/portal\/calendar/.test(r.text));
}

// ═══ CHANGE 3: venue types ═══════════════════════════════════════════════════
async function venueChecks({ staff, guest }) {
  const v3 = await db.prepare('SELECT * FROM venues WHERE id = 3').get();
  const save = (type) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ name: v3.name, venue_type: type, capacity: v3.capacity, description: v3.description || '', location: v3.location || '',
      price: v3.price, price_note: v3.price_note || '', amenities: '', status: v3.status })) fd.append(k, String(v));
    for (const img of JSON.parse(v3.images || '[]')) fd.append('keep_images', img);
    return fetch(BASE + '/reservations'.replace('/reservations', '/venues/3/edit'), { method: 'POST', body: fd, redirect: 'manual', headers: { Cookie: staff._cookie() } });
  };
  let r = await staff.get('/venues/1/edit');
  check('edit venue: Type offers Function Hall and Pavilion', /value="function_hall"[^>]*>Function Hall/.test(r.text) && /value="pavilion"[^>]*>Pavilion/.test(r.text));
  r = await save('castle');
  check('edit venue: an unknown type is refused', (await db.prepare('SELECT venue_type FROM venues WHERE id = 3').get()).venue_type === v3.venue_type);
  r = await save('function_hall');
  check('edit venue: saved as Function Hall', (await db.prepare('SELECT venue_type FROM venues WHERE id = 3').get()).venue_type === 'function_hall', 'status ' + r.status);
  r = await staff.get('/venues');
  check('venues list shows "Function Hall"', /data-label="Type">Function Hall</.test(r.text));
  r = await staff.get('/venues/3');
  check('venue page shows "Function Hall"', /<dt>Type<\/dt><dd>Function Hall<\/dd>/.test(r.text));
  r = await guest.get('/stay/venue/3');
  check('/stay venue page shows "Function Hall"', /class="sd-kicker">Function Hall/.test(r.text));
  r = await guest.get('/portal/venues?type=function_hall');
  check('portal venues: filtering by Function Hall finds the venue', r.status === 200 && r.text.includes(v3.name));
  await save(v3.venue_type);   // back as it was in the copy
}

main().catch(e => { console.error(e); process.exit(1); });
