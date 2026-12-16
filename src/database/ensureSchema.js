/**
 * Tables and columns added after a database was first set up. Runs once at start-up and only adds what
 * is missing, so the live database catches up on deploy without a manual migration.
 */
'use strict';
const db = require('../config/database');
const { removeActivityBefore } = require('./removeOldActivity');

const TABLES = [
  // The function hall, rooms and cottages an event package includes (managed on /packages).
  `CREATE TABLE IF NOT EXISTS event_package_items (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    package_id  INT NOT NULL,
    item_type   VARCHAR(20) NOT NULL,
    item_id     INT NOT NULL,
    quantity    INT NOT NULL DEFAULT 1,
    note        VARCHAR(255) NULL,
    sort_order  INT NOT NULL DEFAULT 0,
    KEY idx_epi_package (package_id),
    FOREIGN KEY (package_id) REFERENCES event_packages(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // One-time links sent by email: confirm an email address, reset a password (src/utils/accountEmails.js).
  // Only a hash of the token is stored.
  `CREATE TABLE IF NOT EXISTS email_tokens (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    user_id     INT NOT NULL,
    purpose     VARCHAR(20) NOT NULL,
    token_hash  CHAR(64) NOT NULL,
    expires_at  DATETIME NOT NULL,
    used_at     DATETIME NULL,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_email_token (token_hash),
    KEY idx_email_tokens_user (user_id, purpose),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // Questions and answers for the public FAQ page (src/modules/faqs).
  `CREATE TABLE IF NOT EXISTS faqs (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    question    VARCHAR(255) NOT NULL,
    answer      TEXT NOT NULL,
    sort_order  INT NOT NULL DEFAULT 0,
    is_active   TINYINT NOT NULL DEFAULT 1,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // Every email the app tried to send and what happened (src/utils/mailer.js; Settings → Email).
  `CREATE TABLE IF NOT EXISTS email_log (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    to_address  VARCHAR(255) NOT NULL,
    subject     VARCHAR(255) NOT NULL,
    status      VARCHAR(10) NOT NULL,
    detail      VARCHAR(500) NULL,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    KEY idx_email_log_created (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

// One-time data steps, each recorded in settings so it never runs twice.
const STEPS = [
  {
    // Email confirmation starts now: accounts that already exist (guests and staff) count as confirmed,
    // so nobody is suddenly asked to verify; only new sign-ups are.
    key: 'schema_step_email_verified_existing',
    run: () => db.prepare('UPDATE users SET email_verified = 1 WHERE email_verified = 0').run(),
  },
  {
    // The FAQ starts with the questions the old chat answered, written from the current settings.
    // Staff edit or remove them at /faqs.
    key: 'schema_step_faq_starters',
    run: async () => {
      if ((await db.prepare('SELECT COUNT(*) AS n FROM faqs').get()).n > 0) return { changes: 0 };
      const rows = await db.prepare('SELECT `key`, value FROM settings').all();
      const s = Object.fromEntries(rows.map(r => [r.key, r.value || '']));
      const t = v => { const m = /^(\d{1,2}):(\d{2})/.exec(v || ''); if (!m) return v; const h = +m[1]; return (h % 12 || 12) + ':' + m[2] + ' ' + (h >= 12 ? 'PM' : 'AM'); };
      const dp = Number.parseFloat(s.downpayment_percent) > 0 ? Number.parseFloat(s.downpayment_percent) : 50;
      const starters = [
        ['What time is check-in and check-out?', `Check-in is from ${t(s.check_in_time || '14:00')} and check-out is by ${t(s.check_out_time || '12:00')} for rooms. Cottages and the function hall are booked for the date and hours you choose.`],
        ['How do I book?', 'Choose a room, cottage, the function hall or an event package, pick your dates, and submit your booking. Then pay the downpayment and upload your proof of payment from your booking page. Staff confirm it once the payment is verified.'],
        ['How much is the downpayment and how do I pay it?', `The downpayment is ${dp}% of your total. Pay it by any method shown on the payment step, then upload a screenshot or receipt on your booking page. The balance is paid at the resort before check-out.`],
        ['What is your cancellation policy?', s.cancellation_policy || 'Please contact the resort about cancelling a booking.'],
        ['Where is the resort?', s.resort_address || 'Brgy. San Antonio, Gloria, Oriental Mindoro, Philippines.'],
        ['How do I check in when I arrive?', 'Scan the check-in QR code at the front desk with your phone and tap Check in on your booking, or ask our staff to check you in.'],
      ];
      let n = 0;
      for (const [q, a] of starters) await db.prepare('INSERT INTO faqs (question, answer, sort_order, is_active) VALUES (?, ?, ?, 1)').run(q, a, ++n);
      return { changes: n };
    },
  },
  {
    // Client request (Nov 14): start fresh from Oct 30. Removes bookings, payments, messages, logs and guest
    // accounts made before Oct 30 (Philippine time = 29 Oct 16:00 UTC); copies are kept in zbak_20261030_* tables.
    // Live site only: a local copy of the app (APP_URL on this computer) leaves its data alone.
    key: 'schema_step_remove_before_20261030',
    when: () => !isLocalCopy(),
    run: async () => {
      const removed = await removeActivityBefore('2026-10-29 16:00:00', '20261030');
      console.log('[schema] removed before Oct 30:', JSON.stringify(removed));
      return { changes: Object.values(removed).reduce((a, b) => a + b, 0) };
    },
  },
  {
    key: 'schema_step_restore_orphaned_customers',
    when: () => !isLocalCopy(),
    run: async () => {
      const bak = await db.prepare("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'zbak_20261030_customers'").get();
      if (!bak) return { changes: 0 };
      const r = await db.prepare(`
        INSERT IGNORE INTO customers (id, user_id, customer_code, first_name, last_name, email, phone, status, created_at, updated_at)
        SELECT b.id, b.user_id, b.customer_code, b.first_name, b.last_name, b.email, b.phone, 'active', b.created_at, NOW()
        FROM zbak_20261030_customers b
        JOIN users u ON u.id = b.user_id
        WHERE NOT EXISTS (SELECT 1 FROM customers c WHERE c.user_id = b.user_id)
      `).run();
      if (r.changes) console.log('[schema] restored', r.changes, 'orphaned customer row(s)');
      return r;
    },
  },
  {
    key: 'schema_step_remove_test_reservations_v2',
    when: () => !isLocalCopy(),
    run: async () => {
      const refs = [
        'BK-2026-0027','BK-2026-0028','BK-2026-0029',
        'BK-2026-0032','BK-2026-0033',
        'BK-2026-0035','BK-2026-0036','BK-2026-0037',
      ];
      const ph = refs.map(() => '?').join(',');
      const rows = await db.prepare(`SELECT id FROM reservations WHERE booking_ref IN (${ph})`).all(...refs);
      if (!rows.length) return { changes: 0 };
      const ids = rows.map(r => r.id);
      for (const id of ids) {
        await db.prepare('DELETE FROM reservation_status_history WHERE reservation_id = ?').run(id);
        await db.prepare('DELETE FROM reservation_items WHERE reservation_id = ?').run(id);
        await db.prepare('DELETE FROM payments WHERE reservation_id = ?').run(id);
        await db.prepare('DELETE FROM qr_codes WHERE reservation_id = ?').run(id);
        await db.prepare('DELETE FROM feedback WHERE reservation_id = ?').run(id);
        await db.prepare('DELETE FROM guests WHERE reservation_id = ?').run(id);
        await db.prepare('DELETE FROM crm_activities WHERE description LIKE CONCAT(\'%\', (SELECT booking_ref FROM reservations WHERE id = ?), \'%\')').run(id);
        await db.prepare('DELETE FROM notifications WHERE link LIKE CONCAT(\'/reservations/\', ?)').run(id);
        await db.prepare('DELETE FROM reservations WHERE id = ?').run(id);
      }
      console.log('[schema] removed', ids.length, 'test/dummy reservation(s):', refs.join(', '));
      return { changes: ids.length };
    },
  },
];

function isLocalCopy() {
  return process.env.NODE_ENV === 'development'
    || /\/\/(localhost|127\.0\.0\.1|\[::1\]|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:|\/|$)/i.test(process.env.APP_URL || '');
}

const COLUMNS = [
  // Event packages can have photos (managed on /packages).
  { table: 'event_packages', column: 'images', ddl: 'ALTER TABLE event_packages ADD COLUMN images TEXT NULL AFTER inclusions' },
  // Same-day (day use) room price; NULL charges one night (src/utils/bookingItems.js linePrice).
  { table: 'rooms', column: 'day_rate', ddl: 'ALTER TABLE rooms ADD COLUMN day_rate DECIMAL(10,2) NULL AFTER price' },
  // Day Tour ('day') or Night Swimming ('night') for room, cottage and venue bookings (src/utils/entranceFees.js).
  { table: 'reservations', column: 'visit_session', ddl: 'ALTER TABLE reservations ADD COLUMN visit_session VARCHAR(10) NULL AFTER reservation_type' },
  // 0 = stays on the website, but only the resort can reserve it (src/utils/listingControls.js).
  ...['rooms', 'cottages', 'venues', 'event_packages'].map(table => ({
    table, column: 'guest_booking', ddl: `ALTER TABLE ${table} ADD COLUMN guest_booking TINYINT NOT NULL DEFAULT 1`,
  })),
];

async function ensureSchema() {
  for (const c of COLUMNS) {
    const row = await db.prepare(`
      SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
    `).get(c.table, c.column);
    if (!Number(row.n)) {
      try {
        await db.prepare(c.ddl).run();
        console.log(`[schema] added ${c.table}.${c.column}`);
      } catch (err) {
        if (err.errno !== 1060) throw err;   // another instance starting at the same moment added it first
      }
    }
  }
  for (const ddl of TABLES) await db.prepare(ddl).run();
  await db.prepare('DELETE FROM email_log WHERE created_at < NOW() - INTERVAL 90 DAY').run();
  for (const step of STEPS) {
    if (step.when && !step.when()) continue;
    const done = await db.prepare('SELECT 1 AS d FROM settings WHERE `key` = ?').get(step.key);
    if (done) continue;
    const result = await step.run();
    await db.prepare("INSERT IGNORE INTO settings (`key`, value, label, group_name) VALUES (?, NOW(), 'Database update applied', 'system')").run(step.key);
    console.log(`[schema] ${step.key}: ${result && result.changes != null ? result.changes + ' row(s)' : 'done'}`);
  }
}

module.exports = { ensureSchema };
