import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VERSION,
  FRAME_BYTES,
  FRAME_SYMBOLS,
  PAYLOAD_BYTES,
  crc16,
  hashKey,
  idBit,
  maskToIds,
  idsToMask,
  rsEncode,
  rsDecode,
  encodeFrame,
  decodeSymbols,
} from '../codec.js';

test('CRC-16 vector estándar 123456789', () => {
  assert.equal(crc16(new TextEncoder().encode('123456789')), 0x29b1);
});

test('hashKey normaliza espacios y mayúsculas y distingue claves', () => {
  assert.equal(hashKey(' Clase1 '), hashKey('clase1'));
  assert.notEqual(hashKey('clase1'), hashKey('clase2'));
});

test('round-trip completo de trama epidémica con todos los IDs 1..64, hop e isAck', () => {
  const fullMask = (1n << 64n) - 1n;
  const partial = idBit(1) | idBit(32) | idBit(64);
  for (const mask of [0n, partial, fullMask]) {
    for (const isAck of [false, true]) {
      for (const hop of [0, 1, 3, 7]) {
        for (const sessionId of [0, 1, 42193, 65535]) {
          const syms = encodeFrame({
            sessionId,
            keyHash: hashKey('3B'),
            isAck,
            hop,
            mask,
          });
          assert.equal(syms.length, FRAME_SYMBOLS);
          const rx = decodeSymbols(syms);
          assert.ok(rx);
          assert.equal(rx.version, VERSION);
          assert.equal(rx.isAck, isAck);
          assert.equal(rx.hop, hop);
          assert.equal(rx.isHost, hop === 0);
          assert.equal(rx.sessionId, sessionId);
          assert.equal(rx.keyHash, hashKey('3B'));
          assert.equal(rx.mask, mask);
          assert.equal(rx.corrected, 0);
        }
      }
    }
  }
  assert.deepEqual(maskToIds(idsToMask([5, 1, 64, 32])), [1, 5, 32, 64]);
});

test('Reed-Solomon RS(20,14) corrige 1 a 3 bytes erróneos en cualquier posición', () => {
  const data = Uint8Array.from({ length: PAYLOAD_BYTES }, (_, i) => (i * 19 + 7) & 0xff);
  const code = rsEncode(data);
  assert.equal(code.length, FRAME_BYTES);

  for (const positions of [[0], [19], [0, 19], [2, 10, 18]]) {
    const noisy = Uint8Array.from(code);
    for (const p of positions) noisy[p] ^= 0x5a;
    const res = rsDecode(noisy);
    assert.ok(res, `falló al corregir posiciones ${positions}`);
    assert.deepEqual(res.data, data);
    assert.equal(res.corrected, positions.length);
  }
});

test('Reed-Solomon RS(20,14) corrige hasta 6 erasures y combinación errores + erasures', () => {
  const data = Uint8Array.from({ length: PAYLOAD_BYTES }, (_, i) => (i * 37 + 11) & 0xff);
  const code = rsEncode(data);

  // 6 erasures (máximo teórico = paridad 6)
  const erasures6 = [0, 3, 7, 11, 15, 19];
  const damaged6 = Uint8Array.from(code);
  for (const p of erasures6) damaged6[p] = 0x00;
  const res6 = rsDecode(damaged6, erasures6);
  assert.ok(res6);
  assert.deepEqual(res6.data, data);

  // Combinación: 2 erasures + 2 errores desconocidos (2 + 2*2 = 6)
  const erasures2 = [4, 14];
  const unknown2 = [0, 18];
  const combo = Uint8Array.from(code);
  for (const p of erasures2) combo[p] ^= 0xa7;
  for (const p of unknown2) combo[p] ^= 0x3f;
  const resCombo = rsDecode(combo, erasures2);
  assert.ok(resCombo);
  assert.deepEqual(resCombo.data, data);
});

test('decodeSymbols usa confianzas para recuperar hasta 5 bytes degradados', () => {
  const syms = encodeFrame({
    sessionId: 9912,
    keyHash: 0xab,
    isAck: true,
    hop: 2,
    mask: idsToMask([1, 2, 40, 64]),
  });

  const corrupt = Uint8Array.from(syms);
  const conf = Float64Array.from({ length: FRAME_SYMBOLS }, () => 10.0);
  const badBytes = [1, 5, 9, 13, 18];
  for (const b of badBytes) {
    corrupt[b * 2] = (corrupt[b * 2] + 5) & 0x0f;
    conf[b * 2] = 1.05;
    conf[b * 2 + 1] = 1.1;
  }

  // Sin confianzas debe fallar (5 > 3)
  assert.equal(decodeSymbols(corrupt), null);

  // Con confianzas debe recuperar gracias a borrados RS
  const rx = decodeSymbols(corrupt, conf);
  assert.ok(rx);
  assert.equal(rx.sessionId, 9912);
  assert.equal(rx.isAck, true);
  assert.equal(rx.hop, 2);
  assert.deepEqual(maskToIds(rx.mask), [1, 2, 40, 64]);
});

test('trama irrecuperable (7 erasures o 5 errores aleatorios) es rechazada sin falsos positivos', () => {
  const syms = encodeFrame({
    sessionId: 500,
    keyHash: 17,
    isAck: false,
    hop: 1,
    mask: idBit(7),
  });
  const broken = Uint8Array.from(syms);
  for (const b of [0, 4, 8, 12, 16]) broken[b * 2] ^= 0x0f;
  assert.equal(decodeSymbols(broken), null);

  const data = Uint8Array.from({ length: PAYLOAD_BYTES }, (_, i) => i);
  const code = rsEncode(data);
  const tooMany = [0, 1, 2, 3, 4, 5, 6];
  const broken7 = Uint8Array.from(code);
  for (const p of tooMany) broken7[p] ^= 0xff;
  assert.equal(rsDecode(broken7, tooMany), null);
});
