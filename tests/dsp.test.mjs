import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, idBit, maskToIds } from '../codec.js';
import { BANDS, FRAME_SEC, AcousticDemodulator, synthesizeFrame } from '../dsp.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussianNoise(rand) {
  const u1 = Math.max(1e-12, rand());
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function runThroughDemod(samples, sampleRate, bandId, opts = {}) {
  const frames = [];
  const demod = new AcousticDemodulator(sampleRate, bandId, {
    chirpRatio: opts.chirpRatio ?? 5.0,
    onFrame: (pkt, meta) => frames.push({ pkt, meta }),
  });

  const chunkSize = opts.chunkSize ?? 1024;
  for (let i = 0; i < samples.length; i += chunkSize) {
    demod.pushSamples(samples.subarray(i, Math.min(samples.length, i + chunkSize)));
  }
  demod.pushSamples(new Float32Array(Math.round(0.4 * sampleRate)));
  return frames;
}

function makeTestPacket(seed = 1) {
  return {
    sessionId: 1000 + seed,
    keyHash: 0x4d,
    isAck: seed % 2 === 0,
    hop: seed % 4,
    mask: idBit(1) | idBit(7) | idBit(19) | idBit(45) | idBit(64),
  };
}

test('duración de trama es ~1.69 s y round-trip limpio en bandas silenciosa, ultra y suave', () => {
  assert.ok(Math.abs(FRAME_SEC - 1.69) < 0.001);
  const cases = [
    ['silenciosa', 48000, 0.137],
    ['ultra', 48000, 0.215],
    ['suave', 48000, 0.081],
    ['silenciosa', 44100, 0.0],
    ['ultra', 44100, 0.302],
    ['suave', 16000, 0.095],
  ];

  for (const [bandId, fs, leadSec] of cases) {
    const pkt = makeTestPacket(3);
    const syms = encodeFrame(pkt);
    const frame = synthesizeFrame(syms, fs, BANDS[bandId]);
    const lead = Math.round(leadSec * fs);
    const pcm = new Float32Array(lead + frame.length);
    for (let i = 0; i < frame.length; i++) pcm[lead + i] = -frame[i];

    const got = runThroughDemod(pcm, fs, bandId);
    assert.equal(got.length, 1, `falló ${bandId} @ ${fs} Hz`);
    assert.equal(got[0].pkt.sessionId, pkt.sessionId);
    assert.equal(got[0].pkt.isAck, pkt.isAck);
    assert.equal(got[0].pkt.hop, pkt.hop);
    assert.equal(got[0].pkt.mask, pkt.mask);
  }
});

test('banda silenciosa decodifica señal débil (-30 dB) con ruido blanco AWGN hasta -4 dB SNR', () => {
  const fs = 48000;
  const rand = mulberry32(2026);

  for (const snrDb of [0, -2, -4]) {
    const pkt = makeTestPacket(snrDb + 10);
    const frame = synthesizeFrame(encodeFrame(pkt), fs, BANDS.silenciosa);
    const atten = 0.03; // simula teléfono distante a varios metros (-30 dB)
    let sigPow = 0;
    for (let i = 0; i < frame.length; i++) sigPow += (frame[i] * atten) ** 2;
    sigPow /= frame.length;

    const noiseStd = Math.sqrt(sigPow / Math.pow(10, snrDb / 10));
    const lead = Math.round(0.35 * fs);
    const pcm = new Float32Array(lead + frame.length);
    for (let i = 0; i < pcm.length; i++) {
      const s = i >= lead ? frame[i - lead] * atten : 0;
      pcm[i] = s + noiseStd * gaussianNoise(rand);
    }

    const got = runThroughDemod(pcm, fs, 'silenciosa');
    assert.equal(got.length, 1, `falló a SNR=${snrDb} dB`);
    assert.deepEqual(maskToIds(got[0].pkt.mask), [1, 7, 19, 45, 64]);
  }
});

test('banda silenciosa resiste reverberación fuerte multi-trayecto de aula', () => {
  const fs = 48000;
  const pkt = makeTestPacket(77);
  const frame = synthesizeFrame(encodeFrame(pkt), fs, BANDS.silenciosa);
  const lead = Math.round(0.25 * fs);

  const echoes = [
    [0.0, 1.0],
    [0.004, 0.55],
    [0.011, -0.45],
    [0.019, 0.38],
    [0.031, -0.28],
    [0.047, 0.20],
  ];
  const pcm = new Float32Array(lead + frame.length + Math.round(0.06 * fs));
  for (const [delaySec, gain] of echoes) {
    const off = lead + Math.round(delaySec * fs);
    for (let i = 0; i < frame.length; i++) pcm[off + i] += gain * frame[i];
  }

  const rand = mulberry32(99);
  for (let i = 0; i < pcm.length; i++) pcm[i] += 0.04 * gaussianNoise(rand);

  const got = runThroughDemod(pcm, fs, 'silenciosa');
  assert.equal(got.length, 1);
  assert.equal(got[0].pkt.sessionId, pkt.sessionId);
  assert.equal(got[0].pkt.mask, pkt.mask);
});

test('banda ultrasónica resiste caída pronunciada de hardware (-18 dB) y voz fuerte en 440 Hz', () => {
  const fs = 48000;
  const pkt = makeTestPacket(5);
  const clean = synthesizeFrame(encodeFrame(pkt), fs, BANDS.ultra);

  const lead = Math.round(0.2 * fs);
  const raw = new Float32Array(lead + clean.length);
  raw.set(clean, lead);
  const rand = mulberry32(55);
  for (let i = 0; i < raw.length; i++) {
    raw[i] += 0.3 * Math.sin((2 * Math.PI * 440 * i) / fs) + 0.02 * gaussianNoise(rand);
  }

  // Filtro paso-bajo de 3 polos simulando caída fuerte de parlante/micrófono en 17–18.5 kHz
  const tilted = new Float32Array(raw.length);
  let y1 = 0, y2 = 0, y3 = 0;
  const alpha = 0.25;
  for (let i = 0; i < raw.length; i++) {
    y1 += alpha * (raw[i] - y1);
    y2 += alpha * (y1 - y2);
    y3 += alpha * (y2 - y3);
    tilted[i] = y3;
  }

  const got = runThroughDemod(tilted, fs, 'ultra');
  assert.equal(got.length, 1);
  assert.equal(got[0].pkt.sessionId, pkt.sessionId);
});

test('recupera ráfaga impulsiva de ruido de 80 ms en mitad de la trama gracias a Reed-Solomon', () => {
  const fs = 48000;
  const pkt = makeTestPacket(12);
  const frame = synthesizeFrame(encodeFrame(pkt), fs, BANDS.silenciosa);
  const lead = Math.round(0.2 * fs);
  const pcm = new Float32Array(lead + frame.length);
  pcm.set(frame, lead);

  const rand = mulberry32(71);
  const burstStart = lead + Math.round(0.6 * fs);
  const burstEnd = burstStart + Math.round(0.08 * fs);
  for (let i = burstStart; i < burstEnd; i++) {
    pcm[i] = 1.5 * gaussianNoise(rand);
  }

  const got = runThroughDemod(pcm, fs, 'silenciosa');
  assert.equal(got.length, 1);
  assert.equal(got[0].pkt.sessionId, pkt.sessionId);
  assert.equal(got[0].pkt.mask, pkt.mask);
  assert.ok(got[0].meta.corrected > 0, 'esperaba corrección RS > 0 bytes');
});

test('cero falsos positivos ante ruido blanco y golpes impulsivos durante 5 segundos', () => {
  const fs = 48000;
  const rand = mulberry32(31415);
  const pcm = new Float32Array(5 * fs);
  for (let i = 0; i < pcm.length; i++) pcm[i] = 0.25 * gaussianNoise(rand);
  for (const t of [0.5, 1.3, 2.7, 3.9]) {
    const idx = Math.round(t * fs);
    for (let k = 0; k < 200; k++) pcm[idx + k] += 0.9 * Math.exp(-k / 40);
  }

  const got = runThroughDemod(pcm, fs, 'silenciosa');
  assert.equal(got.length, 0);
});
