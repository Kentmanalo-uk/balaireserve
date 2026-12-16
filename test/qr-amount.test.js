'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const QRCode = require('qrcode');
const { crc16, withAmount, readQr, amountQr } = require('../src/utils/qrPh');

// A made-up static QR Ph payload (not a real account).
const body = '00020101021127360012com.p2pqrpay0116TEST0000000000015204601653036085802PH5909TEST SHOP6006GLORIA6304';
const STATIC = body + crc16(body);

test('the amount is added and the checksum recomputed', () => {
  const out = withAmount(STATIC, 470);
  assert.ok(out.includes('5406470.00'));
  assert.ok(out.includes('010212'));
  assert.ok(out.includes('com.p2pqrpay0116TEST000000000001'));   // same account
  assert.strictEqual(crc16(out.slice(0, -4)), out.slice(-4));
});

test('anything that is not a valid QR Ph code is refused', () => {
  assert.strictEqual(withAmount('https://example.com', 100), null);
  assert.strictEqual(withAmount(STATIC.slice(0, -4) + '0000', 100), null);
  assert.strictEqual(withAmount(STATIC, 0), null);
});

test('reads an uploaded QR picture and writes one with the amount', async () => {
  const file = path.join(os.tmpdir(), 'qr-amount-test.png');
  await QRCode.toFile(file, STATIC, { width: 500 });
  try {
    assert.strictEqual(await readQr(file), STATIC);
    const url = await amountQr(file, 1234.5);
    fs.writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));
    assert.strictEqual(await readQr(file), withAmount(STATIC, 1234.5));
  } finally {
    fs.unlinkSync(file);
  }
});
