import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeSymbols, idBit } from '../codec.js';
import { FRAME_MS, WaveProtocol } from '../protocol.js';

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

// Simulador discreto de aula acústica con tiempo de aire real (1690 ms), rango limitado,
// detección retardada de canal (CSMA 95 ms) y colisiones reales entre nodos.
class ClassroomSim {
  constructor({ range, frameMs = FRAME_MS, csmaDetectDelayMs = 95, seed = 42 } = {}) {
    this.range = range;
    this.frameMs = frameMs;
    this.csmaDetectDelayMs = csmaDetectDelayMs;
    this.rand = mulberry32(seed);
    this.time = 0;
    this.nextTimerId = 1;
    this.timers = new Map();
    this.nodes = [];
    this.activeTx = [];
    this.totalTransmissions = 0;
    this.totalCollisions = 0;
  }

  addNode({ id = 0, role = 'participant', key = 'clase1', x = 0, y = 0 }) {
    const node = { id, role, x, y, proto: null, engine: null };
    const sim = this;

    node.engine = {
      isChannelBusy() {
        for (const tx of sim.activeTx) {
          if (tx.sender === node) continue;
          if (sim._dist(tx.sender, node) <= sim.range) {
            if (sim.time >= tx.start + sim.csmaDetectDelayMs && sim.time < tx.end) {
              return true;
            }
          }
        }
        return false;
      },
      sendFrame(symbols) {
        sim.totalTransmissions++;
        const start = sim.time;
        const end = start + sim.frameMs;
        const tx = { sender: node, start, end, symbols, listeners: new Set() };
        for (const other of sim.nodes) {
          if (other !== node && sim._dist(node, other) <= sim.range) {
            tx.listeners.add(other);
          }
        }
        for (const prev of sim.activeTx) {
          if (prev.end > start) {
            for (const r of [...prev.listeners]) {
              if (sim._dist(node, r) <= sim.range) {
                prev.listeners.delete(r);
                tx.listeners.delete(r);
                sim.totalCollisions++;
              }
            }
          }
        }
        sim.activeTx.push(tx);

        return new Promise(resolve => {
          sim._schedule(() => {
            const idx = sim.activeTx.indexOf(tx);
            if (idx >= 0) sim.activeTx.splice(idx, 1);
            // Decodifica únicamente los símbolos reales transmitidos por el aire
            const pkt = decodeSymbols(symbols);
            for (const r of tx.listeners) {
              r.proto.onFrame(pkt, { snrDb: 18, corrected: 0 });
            }
            resolve();
          }, sim.frameMs);
        });
      },
    };

    node.proto = new WaveProtocol(node.engine, {
      now: () => sim.time,
      setTimeout: (fn, ms) => sim._schedule(fn, ms),
      clearTimeout: id => sim.timers.delete(id),
      random: () => sim.rand(),
    });
    node.proto.configure({ role, id, key });
    node.proto.start();
    this.nodes.push(node);
    return node;
  }

  _dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  _schedule(fn, delay) {
    const id = this.nextTimerId++;
    this.timers.set(id, { at: this.time + Math.max(0, delay), fn });
    return id;
  }

  async runUntilIdle(maxMs = 150000) {
    while (this.timers.size > 0) {
      let earliestId = null;
      let earliestAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at < earliestAt) {
          earliestAt = t.at;
          earliestId = id;
        }
      }
      if (earliestAt > maxMs) break;
      this.time = earliestAt;
      const item = this.timers.get(earliestId);
      this.timers.delete(earliestId);
      item.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    return this.time;
  }
}

test('2 nodos (ID 1 e ID 64): confirman rápido sin colisiones y la red silencia', async () => {
  for (const id of [1, 64]) {
    const sim = new ClassroomSim({ range: 10, seed: id });
    const host = sim.addNode({ role: 'host', x: 0, y: 0 });
    const s = sim.addNode({ role: 'participant', id, x: 4, y: 0 });

    assert.equal(s.proto.myStatus(), 'idle');
    host.proto.newSession();
    const doneAt = await sim.runUntilIdle(30000);

    assert.deepEqual(host.proto.ackIds(), [id]);
    assert.equal(s.proto.myStatus(), 'confirmed');
    assert.equal(sim.totalCollisions, 0);
    assert.ok(doneAt < 16000, `ID ${id} tardó ${doneAt} ms`);
    assert.equal(sim.timers.size, 0);
  }
});

test('cadena lineal de 5 nodos (4 saltos): la ola llega al fondo y regresa confirmando a todos', async () => {
  const sim = new ClassroomSim({ range: 1.1, seed: 7 });
  const host = sim.addNode({ role: 'host', x: 0, y: 0 });
  const students = [1, 2, 3, 4].map(i =>
    sim.addNode({ role: 'participant', id: i, x: i, y: 0 })
  );

  host.proto.newSession();
  const doneAt = await sim.runUntilIdle(70000);

  assert.deepEqual(host.proto.ackIds(), [1, 2, 3, 4]);
  for (const s of students) {
    assert.equal(s.proto.myStatus(), 'confirmed', `ID ${s.id} no confirmó`);
  }
  assert.equal(sim.totalCollisions, 0);
  assert.ok(doneAt < 60000, `convergencia lenta: ${doneAt} ms`);
  assert.equal(sim.timers.size, 0);
});

test('aula de 25 alumnos en grilla 5x5 con IDs continuos y dispersos converge y silencia', async () => {
  const continuous = Array.from({ length: 25 }, (_, i) => i + 1);
  const sparse = [3, 6, 9, 11, 14, 17, 19, 22, 25, 28, 31, 33, 36, 39, 41, 44, 47, 49, 52, 54, 56, 58, 60, 62, 64];

  for (const [label, ids, seed] of [
    ['continuos', continuous, 101],
    ['dispersos', sparse, 42],
  ]) {
    const sim = new ClassroomSim({ range: 2.3, seed });
    const host = sim.addNode({ role: 'host', x: 2, y: -1 });
    const students = [];
    let k = 0;
    for (let row = 0; row < 5; row++) {
      for (let col = 0; col < 5; col++) {
        students.push(sim.addNode({ role: 'participant', id: ids[k++], x: col, y: row }));
      }
    }

    host.proto.newSession();
    const doneAt = await sim.runUntilIdle(170000);

    assert.equal(host.proto.ackIds().length, 25, `${label}: solo llegaron ${host.proto.ackIds().length}/25`);
    for (const s of students) {
      assert.equal(s.proto.myStatus(), 'confirmed', `${label}: alumno ${s.id} sin confirmación`);
    }
    assert.ok(doneAt < 170000, `${label}: tardó ${doneAt} ms`);
    assert.equal(sim.timers.size, 0, `${label}: quedaron ${sim.timers.size} timers activos`);
  }
});

test('aislamiento de aulas cercanas por keyHash y confirmación estricta solo por isAck', async () => {
  const sim = new ClassroomSim({ range: 10, seed: 12 });
  const hostA = sim.addNode({ role: 'host', key: 'matematica', x: 0, y: 0 });
  const studentA1 = sim.addNode({ role: 'participant', id: 1, key: 'matematica', x: 1, y: 0 });
  const studentA2 = sim.addNode({ role: 'participant', id: 2, key: 'matematica', x: 1, y: 1 });
  const intruderB = sim.addNode({ role: 'participant', id: 5, key: 'historia', x: 0.5, y: 0.5 });

  // Estado intermedio 'in_wave' cuando vecino envía isAck=false
  studentA1.proto.onFrame({
    sessionId: 777,
    keyHash: hostA.proto.keyHash,
    isAck: false,
    hop: 1,
    mask: idBit(1) | idBit(2),
  });
  assert.equal(studentA1.proto.myStatus(), 'in_wave', 'no debe confirmar sin isAck');

  studentA1.proto.resetSession();
  studentA2.proto.resetSession();
  hostA.proto.newSession();
  await sim.runUntilIdle(30000);

  assert.deepEqual(hostA.proto.ackIds(), [1, 2]);
  assert.equal(studentA1.proto.myStatus(), 'confirmed');
  assert.equal(studentA2.proto.myStatus(), 'confirmed');
  assert.equal(intruderB.proto.sessionId, null);
  assert.equal(intruderB.proto.myStatus(), 'idle');
});
