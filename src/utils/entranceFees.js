/**
 * Entrance fees for room, cottage and venue bookings: the guest picks Day Tour or Night Swimming and
 * says how many adults, kids and seniors are coming. Rates are editable under Settings → Booking.
 * Each person is charged once per booking. Event packages have no entrance fee.
 */
'use strict';

const db = require('../config/database');

const SESSIONS = { day: 'Day Tour', night: 'Night Swimming' };
const GUEST_KINDS = [['adults', 'adult', 'Adult'], ['kids', 'kid', 'Kid'], ['seniors', 'senior', 'Senior']];
const DEFAULT_RATES = { day: { adult: 120, kid: 100, senior: 100 }, night: { adult: 140, kid: 120, senior: 120 } };
const ENTRANCE_TYPES = ['room', 'cottage', 'venue'];
const rateKey = (session, kind) => `entrance_${session}_${kind}`;

async function entranceRates() {
  const rows = await db.prepare("SELECT `key`, value FROM settings WHERE `key` LIKE 'entrance\\_%'").all();
  const saved = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const rates = {};
  for (const session of Object.keys(SESSIONS)) {
    rates[session] = {};
    for (const [, kind] of GUEST_KINDS) {
      const raw = saved[rateKey(session, kind)];
      const n = Number(raw);
      rates[session][kind] = raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 ? n : DEFAULT_RATES[session][kind];
    }
  }
  return rates;
}

/**
 * Reads visit_session / adults / kids / seniors from a form.
 * → { session, adults, kids, seniors, guests } or { error }.
 */
function readVisit(body) {
  const one = v => String((Array.isArray(v) ? v[0] : v) ?? '').trim();
  const session = one(body.visit_session);
  if (!Object.prototype.hasOwnProperty.call(SESSIONS, session)) return { error: 'Please choose Day Tour or Night Swimming.' };
  const visit = { session };
  for (const [field] of GUEST_KINDS) {
    const raw = one(body[field]) || '0';
    if (!/^\d{1,3}$/.test(raw)) return { error: 'Adults, kids and seniors must be whole numbers.' };
    visit[field] = Number(raw);
  }
  visit.guests = visit.adults + visit.kids + visit.seniors;
  if (visit.guests < 1) return { error: 'Enter at least one adult, kid or senior.' };
  if (visit.guests > 500) return { error: 'A booking takes up to 500 guests.' };
  return visit;
}

/** The fee lines for a visit (only the kinds that are coming) and their total. */
function entranceFee(rates, visit) {
  const lines = GUEST_KINDS
    .filter(([field, kind]) => visit[field] > 0 && rates[visit.session][kind] > 0)   // free entrance adds no line
    .map(([field, kind, label]) => {
      const unit = rates[visit.session][kind];
      return { name: `${SESSIONS[visit.session]} entrance: ${label}`, quantity: visit[field], unit, total: unit * visit[field] };
    });
  return { lines, total: lines.reduce((s, l) => s + l.total, 0) };
}

/** Saves the fee as booking lines, so every breakdown and total shows it. */
async function saveEntranceLines(reservationId, fee) {
  for (const l of fee.lines) {
    await db.prepare('INSERT INTO reservation_items (reservation_id, item_type, item_id, item_name, quantity, unit_price, total_price) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(reservationId, 'entrance', 0, l.name, l.quantity, l.unit, l.total);
  }
}

module.exports = { SESSIONS, GUEST_KINDS, DEFAULT_RATES, ENTRANCE_TYPES, rateKey, entranceRates, readVisit, entranceFee, saveEntranceLines };
