/**
 * Booking Reference Generator
 */
'use strict';

const db = require('../config/database');

async function generateBookingRef() {
  const year = new Date().getFullYear();
  const prefix = `BK-${year}-`;
  const row = await db.prepare(`
    SELECT MAX(CAST(SUBSTRING(booking_ref, ?) AS UNSIGNED)) AS max_seq
    FROM reservations WHERE booking_ref LIKE ?
  `).get(prefix.length + 1, `${prefix}%`);
  const seq = String((row.max_seq || 0) + 1).padStart(4, '0');
  return `${prefix}${seq}`;
}

async function generateTicketNumber() {
  const row = await db.prepare(`
    SELECT MAX(CAST(SUBSTRING(ticket_number, 5) AS UNSIGNED)) AS max_seq FROM support_tickets
  `).get();
  const seq = String((row.max_seq || 0) + 1).padStart(3, '0');
  return `TKT-${seq}`;
}

async function generateCustomerCode() {
  const row = await db.prepare(`
    SELECT MAX(CAST(SUBSTRING(customer_code, 5) AS UNSIGNED)) AS max_seq FROM customers
  `).get();
  const seq = String((row.max_seq || 0) + 1).padStart(3, '0');
  return `CUS-${seq}`;
}

module.exports = { generateBookingRef, generateTicketNumber, generateCustomerCode };
