/**
 * Exact-amount payment QR. Reads the resort's own QR Ph code from the image uploaded in Settings and
 * makes a copy of it that also carries the amount (EMVCo field 54). The account it pays is unchanged.
 * Returns null whenever that can't be done safely, and the page then shows the uploaded QR as before.
 */
'use strict';

const jsQR = require('jsqr');
const sharp = require('sharp');
const QRCode = require('qrcode');

// CRC-16/CCITT-FALSE, the checksum in field 63.
function crc16(text) {
  let crc = 0xFFFF;
  for (const byte of Buffer.from(text, 'utf8')) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = ((crc & 0x8000) ? (crc << 1) ^ 0x1021 : crc << 1) & 0xFFFF;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

// "IDLLvalue…" → [[id, value]], or null when the text isn't laid out that way.
function fields(text) {
  const out = [];
  for (let i = 0; i < text.length;) {
    const id = text.slice(i, i + 2), len = text.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(id) || !/^\d{2}$/.test(len) || i + 4 + Number(len) > text.length) return null;
    out.push([id, text.slice(i + 4, i + 4 + Number(len))]);
    i += 4 + Number(len);
  }
  return out;
}

const field = ([id, value]) => id + String(value.length).padStart(2, '0') + value;

/** The same QR Ph payload with this amount in it, or null if `payload` isn't a valid QR Ph code. */
function withAmount(payload, amount) {
  const value = Number(amount);
  if (!(value > 0) || !/^000201/.test(payload) || crc16(payload.slice(0, -4)) !== payload.slice(-4).toUpperCase()) return null;
  const list = fields(payload);
  if (!list) return null;
  const kept = list.filter(([id]) => id !== '54' && id !== '63' && id !== '01');
  kept.push(['01', '12'], ['54', value.toFixed(2)]);   // 12 = made for one payment
  kept.sort((a, b) => Number(a[0]) - Number(b[0]));
  const body = kept.map(field).join('') + '6304';
  return body + crc16(body);
}

async function readQr(file) {
  const { data, info } = await sharp(file).rotate().resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const found = jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), info.width, info.height);
  return found ? found.data : null;
}

/** A data: URL of the QR with the amount, or null. */
async function amountQr(file, amount) {
  try {
    const source = file && await readQr(file);
    const payload = source && withAmount(source, amount);
    return payload ? await QRCode.toDataURL(payload, { width: 480, margin: 2 }) : null;
  } catch (error) {
    console.error('[QR] Could not make the amount QR:', error.message);
    return null;
  }
}

module.exports = { crc16, withAmount, readQr, amountQr };
