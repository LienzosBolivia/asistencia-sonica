// Protocolo epidémico cooperativo ONDA v2:
// TDMA sincronizado de 3 fases por distancia en saltos (hop % 3) + Q-algorithm con detección
// de colisiones a mitad de ranura + supresión estilo Trickle + auto-curación.
import { encodeFrame, hashKey, idBit, maskToIds } from './codec.js';
import { FRAME_SEC } from './dsp.js';

export const FRAME_MS = Math.round(FRAME_SEC * 1000); // 1390 ms
export const MINI_STEP = 110; // > 95 ms de detección CSMA por bloque FFT
export const SLOT_PERIOD = 2020; // 1390 ms trama + 4*110 ms mini-ranuras + 190 ms guarda

export class WaveProtocol {
  constructor(engine, opts = {}) {
    this.engine = engine;
    this.onUpdate = opts.onUpdate || (() => {});
    this.onLog = opts.onLog || (() => {});
    this._now = opts.now || (() => Date.now());
    this._setTimeout = opts.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
    this._clearTimeout = opts.clearTimeout || (id => globalThis.clearTimeout(id));
    this._random = opts.random || (() => Math.random());

    this.role = 'participant';
    this.id = 1;
    this.key = 'clase1';
    this.keyHash = hashKey(this.key);
    this.listening = false;

    this.sessionId = null;
    this.hop = 7;
    this.present = 0n;
    this.ack = 0n;
    this.heardPresent = 0n;
    this.heardAck = 0n;
    this.recentSessions = [];

    this.slotOrigin = null;
    this.tickTimer = null;
    this.pendingMiniTimer = null;
    this.senseTimer = null;
    this.txInFlight = false;
    this.needPresentTx = false;
    this.needAckTx = false;
    this.lastTxPresent = { mask: null, slot: -99, count: 0 };
    this.lastTxAck = { mask: null, slot: -99, count: 0 };
    this.idleCycles = 0;

    this.qSelf = 1.0;
    this.qRelay = 1.0;
    this.heardSameHopInCycle = false;
    this.sensedBusyInMySlot = false;
    this.txInMySlot = false;
    this.relayAgeP = 0;
    this.relayAgeA = 0;

    this.stats = {
      rxValid: 0,
      txCount: 0,
      txSuppressed: 0,
      csmaDefers: 0,
      lastSnr: null,
      lastCorrected: 0,
    };
  }

  get pendingTx() {
    return this.pendingMiniTimer !== null || this.needAckTx || this.needPresentTx;
  }

  configure({ role, id, key } = {}) {
    if (role !== undefined) {
      this.role = role === 'host' ? 'host' : 'participant';
      if (this.sessionId === null) this.hop = this.role === 'host' ? 0 : 7;
    }
    if (id !== undefined) this.id = Number(id) || 0;
    if (key !== undefined) {
      const nextHash = hashKey(key);
      if (nextHash !== this.keyHash && this.sessionId !== null) {
        this.resetSession();
      }
      this.key = String(key);
      this.keyHash = nextHash;
    }
    this.onUpdate();
  }

  start() {
    this.listening = true;
    this.onUpdate();
  }

  stop() {
    this.listening = false;
    this._clearTimers();
    this.needPresentTx = false;
    this.needAckTx = false;
    this.onUpdate();
  }

  resetSession() {
    this._clearTimers();
    this.sessionId = null;
    this.hop = this.role === 'host' ? 0 : 7;
    this.present = 0n;
    this.ack = 0n;
    this.heardPresent = 0n;
    this.heardAck = 0n;
    this.slotOrigin = null;
    this.needPresentTx = false;
    this.needAckTx = false;
    this.lastTxPresent = { mask: null, slot: -99, count: 0 };
    this.lastTxAck = { mask: null, slot: -99, count: 0 };
    this.idleCycles = 0;
    this.qSelf = 1.0;
    this.qRelay = 1.0;
    this.heardSameHopInCycle = false;
    this.sensedBusyInMySlot = false;
    this.txInMySlot = false;
    this.relayAgeP = 0;
    this.relayAgeA = 0;
    this.onUpdate();
  }

  newSession() {
    if (this.role !== 'host') return null;
    this._clearTimers();
    if (this.sessionId !== null) this._rememberSession(this.sessionId);

    let sid = 1 + Math.floor(this._random() * 65534);
    if (sid === this.sessionId) sid = (sid % 65534) + 1;

    this.sessionId = sid;
    this.hop = 0;
    this.present = 0n;
    this.ack = 0n;
    this.heardPresent = 0n;
    this.heardAck = 0n;
    this.lastTxPresent = { mask: null, slot: -99, count: 0 };
    this.lastTxAck = { mask: null, slot: -99, count: 0 };
    this.slotOrigin = this._now();
    this.idleCycles = 0;
    this.qSelf = 1.0;
    this.qRelay = 1.0;
    this.needAckTx = true;
    this.needPresentTx = false;

    this.onLog(`Nueva sesión #${sid} iniciada (anfitrión)`);
    this._scheduleSlot(0);
    this.onUpdate();
    return sid;
  }

  rebroadcast() {
    if (this.sessionId === null) return false;
    const now = this._now();
    if (this.role === 'host') {
      this.ack |= this.present;
      this.needAckTx = true;
      this.idleCycles = 0;
      if (this.tickTimer === null) {
        this.slotOrigin = now;
        this._scheduleSlot(0);
      }
      this.onUpdate();
      return true;
    }

    if (this.id >= 1 && this.id <= 64) {
      this.present |= idBit(this.id);
    }
    this.needPresentTx = true;
    this.relayAgeP = 0;
    this.lastTxPresent.count = 0;
    this.idleCycles = 0;
    if (this.slotOrigin === null) {
      this.slotOrigin = now - (this.hop % 3) * SLOT_PERIOD;
    }
    if (this.tickTimer === null) {
      const cur = Math.max(0, Math.floor((now - this.slotOrigin) / SLOT_PERIOD));
      this._scheduleSlot(cur + 1);
    }
    this.onUpdate();
    return true;
  }

  presentIds() {
    return this.sessionId === null ? [] : maskToIds(this.present);
  }

  ackIds() {
    return this.sessionId === null ? [] : maskToIds(this.ack);
  }

  myStatus() {
    if (this.sessionId === null) return 'idle';
    if (this.role === 'host') return 'host';
    const bit = idBit(this.id);
    if (!bit) return 'idle';
    if ((this.ack & bit) !== 0n) return 'confirmed';
    if ((this.heardPresent & bit) !== 0n || (this.heardAck & bit) !== 0n) return 'in_wave';
    return 'propagating';
  }

  _rememberSession(sid) {
    if (sid === null || sid === undefined) return;
    if (!this.recentSessions.includes(sid)) {
      this.recentSessions.push(sid);
      if (this.recentSessions.length > 8) this.recentSessions.shift();
    }
  }

  _clearTimers() {
    if (this.tickTimer !== null) {
      this._clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.pendingMiniTimer !== null) {
      this._clearTimeout(this.pendingMiniTimer);
      this.pendingMiniTimer = null;
    }
    if (this.senseTimer !== null) {
      this._clearTimeout(this.senseTimer);
      this.senseTimer = null;
    }
  }

  _scheduleSlot(slotIdx) {
    if (this.tickTimer !== null) {
      this._clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.sessionId === null || !this.listening || this.slotOrigin === null) return;
    const at = this.slotOrigin + slotIdx * SLOT_PERIOD;
    const delay = Math.max(0, at - this._now());
    this.tickTimer = this._setTimeout(() => {
      this.tickTimer = null;
      this._onSlotStart(slotIdx);
    }, delay);
  }

  onFrame(rx, meta = {}) {
    if (!this.listening || !rx) return;
    if (rx.keyHash !== this.keyHash) return;

    this.stats.rxValid++;
    this.stats.lastSnr = meta.snrDb ?? this.stats.lastSnr;
    this.stats.lastCorrected = meta.corrected ?? 0;

    if (this.role === 'host') {
      if (this.sessionId === null || rx.sessionId !== this.sessionId) return;
    } else {
      if (this.sessionId === null) {
        if (this.recentSessions.includes(rx.sessionId)) return;
        this._adoptSession(rx.sessionId, rx.mask);
      } else if (rx.sessionId !== this.sessionId) {
        if (this.recentSessions.includes(rx.sessionId)) return;
        this._rememberSession(this.sessionId);
        this._adoptSession(rx.sessionId, rx.mask);
      }
    }

    const rxHop = rx.hop ?? (rx.isHost ? 0 : 1);
    if (this.role === 'participant') {
      this.hop = Math.min(this.hop, Math.min(7, rxHop + 1));
    }
    if (rxHop === this.hop) this.heardSameHopInCycle = true;

    // Sincronización de reloj TDMA sin campos extra en cabecera
    const now = this._now();
    const expectedMini = rxHop === 0 ? 0 : rx.isAck ? 385 : 200;
    const estStart = now - FRAME_MS - expectedMini;

    if (this.slotOrigin === null) {
      const rxPhase = rxHop % 3;
      this.slotOrigin = estStart - rxPhase * SLOT_PERIOD;
      this._scheduleSlot(rxPhase + 1);
    } else if (this.role === 'participant') {
      const estSlot = Math.max(0, Math.round((estStart - this.slotOrigin) / SLOT_PERIOD));
      if (estSlot % 3 !== rxHop % 3) {
        const nextPhase = (rxHop + 1) % 3;
        const targetSlot = estSlot + 1 + ((nextPhase - ((estSlot + 1) % 3) + 3) % 3);
        this.slotOrigin = estStart + SLOT_PERIOD - targetSlot * SLOT_PERIOD;
        this._scheduleSlot(targetSlot);
      } else {
        const err = estStart - (this.slotOrigin + estSlot * SLOT_PERIOD);
        if (Math.abs(err) < 400) {
          this.slotOrigin += Math.round(err * (rxHop === 0 ? 0.6 : 0.1));
        }
      }
    }

    const prevP = this.present;
    const prevA = this.ack;
    if (rx.isAck) {
      this.ack |= rx.mask;
      this.present |= rx.mask;
      this.heardAck |= rx.mask;
      this.heardPresent |= rx.mask;
    } else {
      this.present |= rx.mask;
      this.heardPresent |= rx.mask;
    }

    if (this.role === 'participant' && this.id >= 1 && this.id <= 64) {
      this.present |= idBit(this.id);
    } else if (this.role === 'host') {
      this.ack |= this.present;
    }

    const learnedP = this.present !== prevP;
    const learnedA = this.ack !== prevA;
    if (learnedP || learnedA) this.idleCycles = 0;

    this.onLog(
      `RX ${rx.isAck ? 'ACK' : 'OLA'} #${rx.sessionId} (h${rxHop}) · ${maskToIds(rx.mask).length} IDs` +
        (meta.snrDb !== undefined ? ` · ${Math.round(meta.snrDb)} dB` : '') +
        (meta.corrected ? ` · RS:${meta.corrected}B` : '')
    );

    if (this.role === 'host') {
      const curSlot = Math.max(0, Math.floor((now - this.slotOrigin) / SLOT_PERIOD));
      const needAck =
        learnedP ||
        (rx.isAck && (this.ack & ~rx.mask) !== 0n) ||
        (!rx.isAck &&
          (this.lastTxAck.mask !== this.ack || curSlot - this.lastTxAck.slot >= 6));
      if (needAck) {
        this.needAckTx = true;
        this.idleCycles = 0;
        if (this.tickTimer === null) {
          const nextHost = curSlot + 1 + ((3 - ((curSlot + 1) % 3)) % 3);
          this._scheduleSlot(nextHost);
        }
      }
      this.onUpdate();
      return;
    }

    const myBit = idBit(this.id);
    const myInAir = myBit === 0n || (this.heardPresent & myBit) !== 0n;
    const myConf = myBit !== 0n && (this.ack & myBit) !== 0n;

    // Supresión estilo Trickle
    if (
      !rx.isAck &&
      this.needPresentTx &&
      myInAir &&
      (this.present & ~rx.mask) === 0n &&
      rxHop <= this.hop
    ) {
      this.needPresentTx = false;
      this.relayAgeP = 0;
      this.stats.txSuppressed++;
      this.onLog('TX presencia suprimida (vecino ya propagó estado)');
    }
    if (rx.isAck && this.needAckTx && (this.ack & ~rx.mask) === 0n) {
      this.needAckTx = false;
      this.relayAgeA = 0;
      this.stats.txSuppressed++;
      this.onLog('TX ACK suprimida (vecino ya propagó confirmación)');
    }

    const canRelayP = !(
      myConf &&
      this.lastTxPresent.mask === this.present &&
      this.lastTxPresent.count >= 2
    );
    const canRelayA = !(this.lastTxAck.mask === this.ack && this.lastTxAck.count >= 2);

    if (!myInAir) {
      this.needPresentTx = true;
    } else {
      if (
        canRelayP &&
        ((learnedP && rxHop > this.hop && (this.present & ~this.ack) !== 0n) ||
          (rx.isAck && rxHop < this.hop && (this.present & ~rx.mask) !== 0n) ||
          (!rx.isAck && rxHop > this.hop && (rx.mask & ~this.ack) !== 0n))
      ) {
        this.needPresentTx = true;
        this.relayAgeP = 0;
      }
      if (
        canRelayA &&
        this.ack !== 0n &&
        ((learnedA && rxHop <= this.hop) ||
          (rx.isAck && (this.ack & ~rx.mask) !== 0n) ||
          (!rx.isAck &&
            rxHop >= this.hop &&
            (this.ack & rx.mask) !== 0n &&
            (this.ack & ~this.heardAck) === 0n))
      ) {
        this.needAckTx = true;
        this.relayAgeA = 0;
      }
    }

    if (myConf && !this.needPresentTx && !this.needAckTx) {
      if (this.tickTimer !== null) {
        this._clearTimeout(this.tickTimer);
        this.tickTimer = null;
      }
      this.onUpdate();
      return;
    }

    if ((!myConf || this.needPresentTx || this.needAckTx) && this.tickTimer === null) {
      const cur = Math.max(0, Math.floor((now - this.slotOrigin) / SLOT_PERIOD));
      this._scheduleSlot(cur + 1);
    }
    this.onUpdate();
  }

  _adoptSession(sid, initialMask = 0n) {
    this._clearTimers();
    this.sessionId = sid;
    this.hop = 7;
    this.present = this.role === 'participant' ? idBit(this.id) : 0n;
    this.ack = 0n;
    this.heardPresent = 0n;
    this.heardAck = 0n;
    this.slotOrigin = null;
    this.lastTxPresent = { mask: null, slot: -99, count: 0 };
    this.lastTxAck = { mask: null, slot: -99, count: 0 };
    this.idleCycles = 0;
    this.needPresentTx = this.role === 'participant';
    this.needAckTx = false;

    const ic = this._popcount(initialMask);
    this.qSelf = ic >= 4 ? Math.min(4.5, ic * 0.45) : 1.0;
    this.qRelay = Math.max(this.qSelf, ic >= 3 ? 3.0 : 1.0);
    this.heardSameHopInCycle = false;
    this.sensedBusyInMySlot = false;
    this.txInMySlot = false;
    this.relayAgeP = 0;
    this.relayAgeA = 0;
    this.onLog(`Ola recibida · sesión #${sid}`);
  }

  _popcount(x) {
    let c = 0;
    let m = x;
    while (m) {
      m &= m - 1n;
      c++;
    }
    return c;
  }

  _onSlotStart(slotIdx) {
    if (!this.listening || this.sessionId === null) return;
    const myPhase = this.hop % 3;
    const isMyPhase = slotIdx % 3 === myPhase;

    if (this.role === 'host') {
      if (isMyPhase && this.needAckTx && !this.txInFlight) {
        this.needAckTx = false;
        this.idleCycles = 0;
        this._transmit(slotIdx, true);
      }
      if (this.needAckTx) this._scheduleSlot(slotIdx + 1);
      return;
    }

    const myBit = idBit(this.id);
    const myInAir = myBit === 0n || (this.heardPresent & myBit) !== 0n;
    const myConf = myBit !== 0n && (this.ack & myBit) !== 0n;
    const known = this._popcount(this.present);

    if (isMyPhase && !this.txInFlight) {
      // Actualización Q-algorithm respecto al ciclo anterior
      if (this.sensedBusyInMySlot && !this.heardSameHopInCycle && !this.txInMySlot) {
        this.qSelf = Math.min(5.0, Math.max(this.qSelf * 1.6, 3.2));
        this.qRelay = Math.min(5.5, Math.max(this.qRelay * 1.6, 3.8));
      } else if (this.heardSameHopInCycle) {
        this.qSelf = Math.min(5.0, Math.max(this.qSelf, 2.5));
        this.qRelay = Math.min(5.5, Math.max(this.qRelay, 3.2));
      } else if (!this.sensedBusyInMySlot && !this.txInMySlot) {
        this.qSelf = Math.max(1.0, this.qSelf * 0.55);
        this.qRelay = Math.max(1.0, this.qRelay * 0.55);
      }
      this.heardSameHopInCycle = false;
      this.sensedBusyInMySlot = false;
      this.txInMySlot = false;

      if (this.senseTimer !== null) this._clearTimeout(this.senseTimer);
      this.senseTimer = this._setTimeout(() => {
        this.senseTimer = null;
        if (!this.txInFlight && this.engine.isChannelBusy?.()) {
          this.sensedBusyInMySlot = true;
        }
      }, 560);

      // Auto-curación si aún no fuimos escuchados o confirmados
      if (!myInAir && !this.needPresentTx && this.idleCycles >= 1) {
        this.qSelf = Math.min(5.0, Math.max(this.qSelf * 1.6, 3.2));
        this.qRelay = Math.min(5.5, Math.max(this.qRelay, 3.2));
        this.needPresentTx = true;
      } else if (myInAir && !myConf && !this.needPresentTx && this.idleCycles >= 2) {
        this.needPresentTx = true;
        this.relayAgeP = 0;
      }

      let want = null;
      if (!myInAir && this.needPresentTx) want = 'self';
      else if (this.needPresentTx && (this.present & ~this.ack) !== 0n) want = 'present';
      else if (this.needAckTx) want = 'ack';
      else if (this.needPresentTx) want = 'present';

      if (
        want === 'present' &&
        ((this.lastTxPresent.mask === this.present &&
          this.lastTxPresent.count >= (myConf ? 2 : 5)) ||
          (myConf && this.relayAgeP >= 2))
      ) {
        this.needPresentTx = false;
        this.relayAgeP = 0;
        want = this.needAckTx ? 'ack' : null;
      }
      if (
        want === 'ack' &&
        ((this.lastTxAck.mask === this.ack && this.lastTxAck.count >= 2) ||
          this.relayAgeA >= 2)
      ) {
        this.needAckTx = false;
        this.relayAgeA = 0;
        want = null;
      }

      if (want) {
        const effQ =
          want === 'self' ? this.qSelf : Math.max(this.qRelay, known > 4 ? 2.8 : 1.0);
        const p = Math.min(1.0, 1.0 / effQ);

        if (this._random() < p) {
          const cycle = Math.floor(slotIdx / 3);
          const mini =
            want === 'self'
              ? (this.id * 7 + cycle * 3 + Math.floor(this._random() * 2)) % 3
              : 3 + ((this.id + cycle) % 2);
          const jitter = Math.floor(this._random() * 10);

          if (this.pendingMiniTimer !== null) this._clearTimeout(this.pendingMiniTimer);
          this.pendingMiniTimer = this._setTimeout(() => {
            this.pendingMiniTimer = null;
            if (!this.listening || this.txInFlight) return;
            if (want === 'ack' ? !this.needAckTx : !this.needPresentTx) return;
            if (this.engine.isChannelBusy?.()) {
              this.sensedBusyInMySlot = true;
              this.stats.csmaDefers++;
              this.qSelf = Math.min(5.0, this.qSelf + 1.0);
              this.qRelay = Math.min(5.5, this.qRelay + 1.0);
              if (want === 'ack') this.relayAgeA++;
              else if (want === 'present') this.relayAgeP++;
              this.onUpdate();
              return;
            }
            if (want === 'ack') {
              this.needAckTx = false;
              this.relayAgeA = 0;
            } else {
              this.needPresentTx = false;
              this.relayAgeP = 0;
            }
            this.idleCycles = 0;
            this.txInMySlot = true;
            if (myConf && !this.needPresentTx && !this.needAckTx && this.tickTimer !== null) {
              this._clearTimeout(this.tickTimer);
              this.tickTimer = null;
            }
            this._transmit(slotIdx, want === 'ack');
          }, mini * MINI_STEP + jitter);
        } else {
          if (want === 'ack') this.relayAgeA++;
          else if (want === 'present') this.relayAgeP++;
        }
      } else {
        this.idleCycles++;
      }
    }

    if (!myConf || this.needPresentTx || this.needAckTx) {
      if (this.idleCycles < 16) this._scheduleSlot(slotIdx + 1);
    }
  }

  async _transmit(slotIdx, isAck) {
    this.txInFlight = true;
    const mask = isAck ? this.ack : this.present;
    const symbols = encodeFrame({
      sessionId: this.sessionId,
      keyHash: this.keyHash,
      isAck,
      hop: this.hop,
      mask,
    });
    this.onLog(
      `TX ${isAck ? 'ACK' : 'OLA'} #${this.sessionId} (h${this.hop}) · ${maskToIds(mask).length} IDs`
    );
    this.onUpdate();

    try {
      await this.engine.sendFrame(symbols);
      this.stats.txCount++;
      if (isAck) {
        const same = this.lastTxAck.mask === mask;
        this.lastTxAck = { mask, slot: slotIdx, count: same ? this.lastTxAck.count + 1 : 1 };
      } else {
        const same = this.lastTxPresent.mask === mask;
        this.lastTxPresent = {
          mask,
          slot: slotIdx,
          count: same ? this.lastTxPresent.count + 1 : 1,
        };
      }
    } catch (err) {
      this.onLog(`TX omitida: ${err?.message || err}`);
    } finally {
      this.txInFlight = false;
      this.onUpdate();
    }
  }
}
