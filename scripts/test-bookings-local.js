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
const form = (obj, ids = []) => { const p = Object.entries(obj); for (const id of ids) p.push(['item_ids[]', String(id)]); return p; };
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

async function main() {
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
  r = await guest.get('/portal/calendar/feed');
  check('portal calendar feed loads', r.status === 200 && r.text.startsWith('['));
  r = await staff.get('/reservations/availability?type=room&check_in_date=2027-03-01&check_out_date=2027-03-02');
  check('availability endpoint lists the booked room', r.status === 200 && JSON.parse(r.text).booked.includes(3), r.text);

  await extraChecks({ staff, guest, guest2, payMethod, check, walkIn, form, idFrom, itemsOf, statusOf, db });

  console.log(`\n${passed} passed, ${failed} failed`);
  await db.close?.();
  process.exit(failed ? 1 : 0);
}

// Later changes add their checks here.
async function extraChecks() {}

main().catch(e => { console.error(e); process.exit(1); });
