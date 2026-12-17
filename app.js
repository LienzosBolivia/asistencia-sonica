import { AudioEngine, BANDS } from './audio-engine.js';
import { WaveProtocol } from './protocol.js';
import * as DB from './db.js';

const $ = id => document.getElementById(id);

const CFG_KEY = 'onda-unified-cfg-v2';
const defaultCfg = {
  role: 'participant',
  id: 1,
  name: '',
  key: 'clase1',
  band: 'silenciosa',
  ratio: 5.0,
  txLevel: 1.0,
  url: '',
  autoRe: false,
};

function readCfg() {
  try {
    const saved = JSON.parse(localStorage.getItem(CFG_KEY) || 'null');
    if (saved) {
      const merged = Object.assign({}, defaultCfg, saved);
      // Migrar automáticamente teléfonos que tenían la banda audible anterior
      if (merged.band === 'aula' || merged.band === 'discreta' || !BANDS[merged.band]) {
        merged.band = 'silenciosa';
      }
      if (merged.ratio === 5.5) merged.ratio = 5.0;
      return merged;
    }
    // Migrar ajustes de versiones anteriores si existen
    const oldRoot = JSON.parse(localStorage.getItem('cfg') || '{}');
    const oldPilot = JSON.parse(localStorage.getItem('onda-profile') || '{}');
    return Object.assign({}, defaultCfg, {
      role: oldRoot.role || 'participant',
      id: oldPilot.id || oldRoot.id || 1,
      name: oldPilot.name || '',
      key: oldRoot.key || 'clase1',
      url: oldRoot.url || '',
    });
  } catch {
    return { ...defaultCfg };
  }
}

const S = readCfg();
const saveCfg = () => {
  try {
    localStorage.setItem(CFG_KEY, JSON.stringify(S));
  } catch {
    /* noop */
  }
};

let roster = [];
let currentDbSession = null;
let lastSavedKey = '';
let logs = [];
let lastMeterAt = 0;

// Construir barras de espectro (16) y grilla de 64 alumnos
for (let i = 0; i < 16; i++) $('bars').append(document.createElement('i'));
for (let i = 1; i <= 64; i++) {
  const cell = document.createElement('div');
  cell.textContent = String(i);
  $('grid').append(cell);
}

function addLog(text) {
  logs.push({ at: new Date().toISOString(), text });
  if (logs.length > 250) logs = logs.slice(-250);
  $('log').textContent = logs
    .slice(-14)
    .map(x => `${x.at.slice(11, 19)} ${x.text}`)
    .join('\n');
}

function showError(err) {
  const msg = err?.message || String(err || '');
  $('error').textContent = msg;
  if (msg) addLog('ERROR: ' + msg);
}

const engine = new AudioEngine();
const proto = new WaveProtocol(engine, {
  onUpdate: () => {
    render();
    autosaveSession();
  },
  onLog: addLog,
});

function renderMeter(m) {
  const now = performance.now();
  if (now - lastMeterAt < 85) return;
  lastMeterAt = now;

  $('snr').textContent = `${Math.round(m.snrDb)} dB`;
  const cells = $('bars').children;
  for (let i = 0; i < cells.length; i++) {
    const db = m.bars[i] ?? -95;
    const h = Math.max(5, Math.min(54, ((db + 90) / 70) * 54));
    cells[i].style.height = `${h}px`;
    cells[i].style.background = db > -48 ? '#bfed68' : db > -64 ? '#7ca871' : '#3d5660';
  }

  if (engine.running) {
    $('signalLabel').textContent = engine.tx
      ? 'EMITIENDO OLA · NO BLOQUEES LA PANTALLA'
      : m.busy
        ? 'CANAL OCUPADO · ESCUCHANDO OLA'
        : 'ESCUCHANDO · CANAL LIBRE';
  }
}

function applyConfigToRuntime() {
  engine.setBand(S.band);
  engine.setChirpRatio(S.ratio);
  engine.setTxScale(S.txLevel);
  proto.configure({ role: S.role, id: S.id, key: S.key });
  $('bandWarning').textContent = engine.bandWarning || '';
}

function syncFormFromState() {
  $('key').value = S.key;
  $('name').value = S.name;
  $('myId').value = S.id;
  $('url').value = S.url;
  $('band').value = BANDS[S.band] ? S.band : 'silenciosa';
  $('txLevel').value = String(S.txLevel ?? 1);
  $('ratio').value = S.ratio;
  $('ratioLabel').textContent = Number(S.ratio).toFixed(1);
  $('autoRe').checked = !!S.autoRe;
}

function setRole(next) {
  if (engine.tx || proto.txInFlight) return;
  S.role = next === 'host' ? 'host' : 'participant';
  saveCfg();
  applyConfigToRuntime();
  render();
}

function render() {
  const isHost = S.role === 'host';
  $('participantTab').setAttribute('aria-selected', String(!isHost));
  $('hostTab').setAttribute('aria-selected', String(isHost));
  $('participantFields').hidden = isHost;
  $('participantActions').hidden = isHost || !engine.running;
  $('hostActions').hidden = !isHost;
  $('results').hidden = !isHost;
  $('hostData').hidden = !isHost;
  $('sheetsPanel').hidden = !isHost;

  $('roleTitle').textContent = isHost ? 'Dirige la toma de asistencia' : 'Prepara tu celular';
  $('roleHint').textContent = isHost
    ? 'Inicia la ola, observa la propagación en vivo y guarda o sincroniza.'
    : 'Usa la misma clave de clase y un ID único entre 1 y 64.';

  // Controles habilitados/deshabilitados
  $('activate').hidden = engine.running;
  $('stop').hidden = !engine.running;
  $('stop').disabled = engine.tx;
  $('startSession').disabled = !engine.running;
  $('rebroadcast').disabled = !engine.running || proto.sessionId === null;
  $('finishSession').disabled = proto.sessionId === null;
  $('pRebroadcast').disabled = !engine.running || proto.sessionId === null;
  $('probe').disabled = !engine.running || engine.tx;
  $('bandWarning').textContent = engine.bandWarning || '';

  if (!engine.running) {
    $('signalLabel').textContent = 'MICRÓFONO INACTIVO';
    $('snr').textContent = '— dB';
  }

  // Métricas de la tarjeta
  $('mSession').textContent = `Sesión: ${proto.sessionId ?? '—'}`;
  $('mTx').textContent = `TX: ${proto.stats.txCount}`;
  $('mRx').textContent = `RX: ${proto.stats.rxValid}`;
  $('mSup').textContent = `Supr: ${proto.stats.txSuppressed}`;
  $('mRs').textContent = `RS: ${proto.stats.lastCorrected}B`;

  // Estado principal y detalle
  const stateEl = $('state');
  const detailEl = $('detail');
  stateEl.classList.remove('confirmed', 'in-wave');

  const presentIds = proto.presentIds();
  const ackIds = proto.ackIds();

  if (!engine.running) {
    stateEl.textContent = 'Todo listo para comenzar';
    detailEl.textContent = 'Activa el micrófono y acepta el permiso del navegador.';
  } else if (isHost) {
    if (proto.sessionId === null) {
      stateEl.textContent = 'Escuchando en espera';
      detailEl.textContent = 'Pulsa "Iniciar nueva toma" cuando los estudiantes tengan el audio activo.';
    } else {
      stateEl.textContent = `Toma activa · ${ackIds.length} confirmado${ackIds.length === 1 ? '' : 's'}`;
      detailEl.textContent = `Sesión #${proto.sessionId} · En la ola: ${presentIds.length}. Mantén la pantalla abierta.`;
      if (ackIds.length > 0) stateEl.classList.add('confirmed');
    }
  } else {
    const st = proto.myStatus();
    if (st === 'idle') {
      stateEl.textContent = 'Esperando ola del anfitrión';
      detailEl.textContent = 'Mantén esta pantalla abierta. La propagación arrancará sola en cuanto escuches la señal.';
    } else if (st === 'propagating') {
      stateEl.textContent = 'Propagando tu ID en la ola…';
      detailEl.textContent = `Sesión #${proto.sessionId} · Compañeros captados: ${presentIds.length}. Esperando que un vecino o el docente te escuche.`;
      stateEl.classList.add('in-wave');
    } else if (st === 'in_wave') {
      stateEl.textContent = 'Tu ID ya entró en la ola';
      detailEl.textContent = `Sesión #${proto.sessionId} · Compañeros en ola: ${presentIds.length}. Esperando acuse de regreso del anfitrión.`;
      stateEl.classList.add('in-wave');
    } else if (st === 'confirmed') {
      stateEl.textContent = '✓ ¡Asistencia confirmada!';
      detailEl.textContent = `El anfitrión confirmó tu ID ${S.id} en la sesión #${proto.sessionId} (${ackIds.length} confirmados).`;
      stateEl.classList.add('confirmed');
    }
  }

  // Grilla de 64 IDs y lista del padrón
  const ackSet = new Set(ackIds);
  const presSet = new Set(presentIds);
  const cells = $('grid').children;
  for (let i = 0; i < 64; i++) {
    const id = i + 1;
    cells[i].className = ackSet.has(id) ? 'ack' : presSet.has(id) ? 'inwave' : '';
  }

  const totalRoster = roster.length || Math.max(presentIds.length, 0);
  $('count').textContent = `${ackIds.length} / ${totalRoster || '—'}`;

  if (roster.length) {
    $('rosterList').replaceChildren(
      ...roster.map(p => {
        const row = document.createElement('div');
        row.className = 'result-row';
        const left = document.createElement('span');
        left.innerHTML = `<strong>${p.id}.</strong> ${escapeHtml(p.nombre)}${
          p.codigo ? ` <small>(${escapeHtml(p.codigo)})</small>` : ''
        }`;
        const pill = document.createElement('span');
        const isAck = ackSet.has(p.id);
        const isPres = presSet.has(p.id);
        pill.className = 'pill' + (isAck ? ' ok' : '');
        pill.textContent = isAck ? '✓ Confirmado' : isPres ? 'En ola' : 'Pendiente';
        row.append(left, pill);
        return row;
      })
    );
  } else {
    $('rosterList').innerHTML =
      '<p class="help" style="padding:12px 0;margin:0">Sin padrón cargado. Usa "Padrón y Google Sheets" para cargar o probar con 20 alumnos.</p>';
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function autosaveSession() {
  if (S.role !== 'host' || !currentDbSession || proto.sessionId !== currentDbSession.nonce) return;
  const ids = proto.ackIds();
  const key = ids.join(',');
  if (key === lastSavedKey) return;
  lastSavedKey = key;
  currentDbSession.presentIds = ids;
  currentDbSession.totalRoster = roster.length || ids.length;
  currentDbSession.sincronizado = false;
  DB.saveSession(currentDbSession).then(renderHistory).catch(showError);
}

async function renderHistory() {
  try {
    const all = await DB.listSessions();
    if (!all.length) {
      $('hist').innerHTML = '<p class="help" style="margin:0">Aún no hay sesiones guardadas en este dispositivo.</p>';
      return;
    }
    $('hist').replaceChildren(
      ...all.slice(0, 20).map(s => {
        const wrap = document.createElement('div');
        wrap.className = 'session-row';

        const meta = document.createElement('div');
        meta.className = 'session-meta';
        meta.innerHTML = `<span><strong>${new Date(s.fecha).toLocaleString()}</strong> · Clave: ${escapeHtml(s.clave || '—')}</span>
          <span>${s.presentIds.length}/${s.totalRoster || s.presentIds.length} ${s.sincronizado ? '☁️ Sync' : ''}</span>`;

        const btns = document.createElement('div');
        btns.className = 'actions';
        const csvBtn = document.createElement('button');
        csvBtn.type = 'button';
        csvBtn.className = 'secondary';
        csvBtn.textContent = 'Descargar CSV';
        csvBtn.dataset.action = 'csv';
        csvBtn.dataset.id = s.id;

        const syncBtn = document.createElement('button');
        syncBtn.type = 'button';
        syncBtn.className = 'secondary';
        syncBtn.textContent = s.sincronizado ? 'Reenviar a Sheets' : 'Enviar a Google Sheets';
        syncBtn.dataset.action = 'sync';
        syncBtn.dataset.id = s.id;

        btns.append(csvBtn, syncBtn);
        wrap.append(meta, btns);
        return wrap;
      })
    );
  } catch (err) {
    showError(err);
  }
}

// Eventos de UI
$('participantTab').onclick = () => setRole('participant');
$('hostTab').onclick = () => setRole('host');

$('key').oninput = () => {
  S.key = $('key').value;
  saveCfg();
  applyConfigToRuntime();
};

$('name').oninput = () => {
  S.name = $('name').value.trim();
  saveCfg();
};

$('myId').oninput = () => {
  S.id = Math.max(1, Math.min(64, Number($('myId').value) || 1));
  saveCfg();
  applyConfigToRuntime();
};

$('url').oninput = () => {
  S.url = $('url').value.trim();
  saveCfg();
};

$('band').onchange = () => {
  S.band = $('band').value;
  saveCfg();
  applyConfigToRuntime();
  addLog(`Banda cambiada a ${BANDS[S.band].label}`);
  render();
};

$('txLevel').onchange = () => {
  S.txLevel = Number($('txLevel').value) || 1.0;
  saveCfg();
  applyConfigToRuntime();
  addLog(`Intensidad ajustada a ${Math.round(S.txLevel * 100)}%`);
};

$('ratio').oninput = () => {
  S.ratio = Number($('ratio').value);
  $('ratioLabel').textContent = S.ratio.toFixed(1);
  saveCfg();
  applyConfigToRuntime();
};

$('autoRe').onchange = () => {
  S.autoRe = $('autoRe').checked;
  saveCfg();
};

$('activate').onclick = async () => {
  try {
    showError('');
    if (S.role === 'participant') {
      const idNum = Number($('myId').value);
      if (!Number.isInteger(idNum) || idNum < 1 || idNum > 64) {
        throw new Error('Tu ID debe ser un número entero entre 1 y 64.');
      }
      S.id = idNum;
      saveCfg();
    }
    $('activate').disabled = true;
    applyConfigToRuntime();
    await engine.init({
      onFrame: (pkt, meta) => proto.onFrame(pkt, meta),
      onMeter: renderMeter,
      onChirp: c => addLog(`Preámbulo detectado · ratio ${c.ratio.toFixed(1)} · ${Math.round(c.snrDb)} dB`),
      onLog: addLog,
    });
    proto.start();
    render();
  } catch (err) {
    showError(err);
  } finally {
    $('activate').disabled = false;
  }
};

$('stop').onclick = async () => {
  proto.stop();
  await engine.stop();
  render();
};

$('startSession').onclick = async () => {
  if (S.role !== 'host' || !engine.running) return;
  showError('');
  applyConfigToRuntime();
  const sid = proto.newSession();
  lastSavedKey = '';
  currentDbSession = {
    id: new Date().toISOString(),
    fecha: new Date().toISOString(),
    clave: S.key,
    nonce: sid,
    presentIds: [],
    totalRoster: roster.length,
    sincronizado: false,
  };
  await DB.saveSession(currentDbSession);
  await renderHistory();
  render();
};

$('rebroadcast').onclick = () => {
  if (!engine.running || proto.sessionId === null) return;
  proto.rebroadcast();
};

$('pRebroadcast').onclick = () => {
  if (!engine.running || proto.sessionId === null) return;
  proto.rebroadcast();
};

$('finishSession').onclick = () => {
  autosaveSession();
  proto.resetSession();
  addLog('Toma finalizada en este dispositivo');
  render();
};

$('probe').onclick = async () => {
  try {
    showError('');
    await engine.playProbe();
    addLog(`Señal de prueba emitida (${BANDS[S.band].label})`);
  } catch (err) {
    showError(err);
  }
};

$('diagnostic').onclick = () => {
  const payload = {
    version: 'onda-unified-2.0',
    userAgent: navigator.userAgent,
    band: S.band,
    txLevel: S.txLevel,
    sampleRate: engine.sampleRate,
    chirpRatio: S.ratio,
    role: S.role,
    sessionId: proto.sessionId,
    presentIds: proto.presentIds(),
    ackIds: proto.ackIds(),
    stats: proto.stats,
    logs,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `diagnostico-onda-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

// Padrón y Google Sheets (conservando contrato db.js)
$('pull').onclick = async () => {
  try {
    if (!S.url) throw new Error('Ingresa primero la URL del Apps Script (/exec).');
    const count = await DB.fetchRosterFromScript(S.url);
    roster = await DB.getRoster();
    $('rosterMsg').textContent = `Padrón actualizado desde Google Sheets: ${count} alumnos.`;
    render();
  } catch (err) {
    $('rosterMsg').textContent = 'Error al descargar: ' + err.message;
  }
};

$('importRoster').onclick = async () => {
  try {
    const count = await DB.importRosterText($('rosterText').value);
    roster = await DB.getRoster();
    $('rosterMsg').textContent = `Importados ${count} alumnos al padrón local.`;
    render();
  } catch (err) {
    $('rosterMsg').textContent = 'Error al importar: ' + err.message;
  }
};

$('loadTest').onclick = async () => {
  await DB.loadTestRoster();
  roster = await DB.getRoster();
  $('rosterMsg').textContent = 'Padrón de prueba cargado (20 alumnos, IDs 1–20).';
  render();
};

$('hist').onclick = async e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const id = btn.dataset.id;
  if (btn.dataset.action === 'csv') return DB.exportSessionCSV(id);
  if (btn.dataset.action === 'sync') {
    if (!S.url) return alert('Pega primero la URL del Apps Script en "Padrón y Google Sheets".');
    try {
      btn.disabled = true;
      const rows = await DB.syncToGoogleSheets(id, S.url);
      alert(`Sincronizado con Google Sheets: ${rows} filas.`);
      await renderHistory();
    } catch (err) {
      alert('No se pudo sincronizar (¿sin internet?): ' + err.message);
    } finally {
      btn.disabled = false;
    }
  }
};

// Reemisión automática opcional del anfitrión para alumnos que lleguen tarde
setInterval(() => {
  if (
    S.role === 'host' &&
    S.autoRe &&
    engine.running &&
    proto.sessionId !== null &&
    !engine.isChannelBusy() &&
    !proto.pendingTx &&
    !proto.txInFlight
  ) {
    proto.rebroadcast();
  }
}, 12000);

// Estado de red y visibilidad (Wake Lock + advertencia)
function updateNetworkBadge() {
  const el = $('network');
  el.textContent = navigator.onLine ? 'En línea' : 'Sin internet';
  el.classList.toggle('offline', !navigator.onLine);
}
addEventListener('online', updateNetworkBadge);
addEventListener('offline', () => {
  updateNetworkBadge();
  addLog('Sin internet: el audio y guardado local siguen funcionando');
});
updateNetworkBadge();

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && engine.running) {
    engine.acquireWakeLock();
  } else if (document.hidden && engine.running) {
    addLog('Pantalla oculta: algunos teléfonos pausan el micrófono en segundo plano');
  }
});

// Service Worker para funcionamiento 100% offline
if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .register('./sw.js')
    .then(async reg => {
      await navigator.serviceWorker.ready;
      const worker = reg.active || reg.waiting || reg.installing;
      if (!worker) return;
      const ch = new MessageChannel();
      ch.port1.onmessage = ev => {
        $('offline').textContent = ev.data?.ready
          ? '✓ Lista para uso sin internet en este navegador'
          : 'Preparando archivos locales…';
      };
      worker.postMessage('CHECK_CACHE', [ch.port2]);
    })
    .catch(() => {
      $('offline').textContent = 'Modo sin conexión no disponible en este contexto.';
    });
} else {
  $('offline').textContent = 'Este navegador no soporta Service Worker.';
}

syncFormFromState();
applyConfigToRuntime();
DB.getRoster().then(r => {
  roster = r;
  render();
});
renderHistory();
render();
