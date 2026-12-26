// ============================================
// FIREBASE CONFIG
// ============================================
const firebaseConfig = {
  apiKey: "AIzaSyBQNZNKtm1H13dBOVMxASshPeZgbQCPkrg",
  authDomain: "base-de-datos-1-880b2.firebaseapp.com",
  projectId: "base-de-datos-1-880b2",
  storageBucket: "base-de-datos-1-880b2.firebasestorage.app",
  messagingSenderId: "119206858948",
  appId: "1:119206858948:web:4ac0339a061da74b63b991"
};

firebase.initializeApp(firebaseConfig);
const auth = firebase.auth();
const db = firebase.firestore();

const COL_GUIAS = 'guias';
const COL_REGISTRO = 'registro';
const DOC_RESUMEN = 'meta/resumen';
// Guías vigiladas: al escanearlas suena una alarma. Vive en su propio
// documento, así que no toca las guías ni el historial de escaneos.
const DOC_ALERTAS = 'meta/alertas';
const CACHE_ALERTAS = 'crsAlertas';

const ACCENTS = {
  'PALET 01': 'var(--loc-palet01)',
  'PALET 02': 'var(--loc-palet02)',
  'PALET 03': 'var(--loc-palet03)',
  'ESTANTE 04': 'var(--loc-estante04)',
  'PISO': 'var(--loc-piso)',
  'GARAJE EVY': 'var(--loc-garaje)',
  'REVISAR PESO': 'var(--loc-revisar)',
  'YA_COMPLETA': 'var(--loc-revisar)',
  'MIXTA': 'var(--loc-estante04)'
};

// ============================================
// LÓGICA DE NEGOCIO
// ============================================
function calcularUbicacion(pesoTotal, tipoCliente) {
  const peso = parseFloat(pesoTotal);
  if (isNaN(peso)) return 'REVISAR PESO';
  if (peso < 1.5) return 'ESTANTE 04';
  if (tipoCliente === 'RECURRENTE') return 'PALET 01';
  if (tipoCliente === 'RETRASO') return 'PALET 03';
  return 'PALET 02';
}

function limpiarNombre(n) {
  return String(n || '').trim().replace(/\s+/g, ' ').toUpperCase();
}

// Igual que en escanearAwb: sin espacios a los lados y en mayúsculas
function normalizarAwb(s) {
  return String(s == null ? '' : s).trim().toUpperCase();
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str == null ? '' : str;
  return div.innerHTML;
}

// Resume las ubicaciones de todas las cajas de una guía en un texto.
// Si todas están en el mismo sitio → "PALET 01".
// Si están repartidas → "PALET 01 + PALET 02".
function resumenUbicaciones(g) {
  const ubis = g.ubicaciones || [];
  if (!ubis.length) return g.ubicacionSugerida || '—';
  const unicas = [...new Set(ubis.map(u => u.ubicacion))];
  return unicas.join(' + ');
}

// ============================================
// ESTADO LOCAL
// ============================================
let currentAwb = null;
let currentCaja = null;      // número de caja recién escaneada (para corregir esa, no toda la guía)
let currentGuia = null;
let resumenLocal = { totalGuias: 0, totalCompletas: 0, porManifiesto: {} };
let guiasParsadas = [];
let formatoDetectado = 'sheets';
let fechaDetectada = '';
let html5QrCode = null;
let camaraActiva = false;
let archivadosAbiertos = false;
let mesesAbiertos = null;
let alertas = {};             // AWB → { motivo, creadoPor, creado, escaneos, ultimoEscaneo, ultimoOperador }
let alertasCargadas = false;  // true cuando llegó la lista desde Firestore
let alertasError = '';
let escuchandoAlertas = false;
let alarmaTimer = null;
let alarmaFin = null;
let fechasActuales = {};          // caja → { fecha, operador } de la guía en pantalla
let buscandoFechas = false;
let fechaEnGuiaPermitida = true;  // se apaga si las reglas de Firestore rechazan el campo nuevo
let guiasDetalle = [];            // guías del manifiesto abierto en "Detalle"
const cacheFechasHistorial = new Map();  // AWB → horas leídas del historial

const MESES_ES = ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"];

function hoyISO() {
  const d = new Date();
  const p = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

function claveMes(fechaISO) {
  return fechaISO ? fechaISO.slice(0, 7) : "sin-fecha";
}

function nombreMes(clave) {
  if (clave === "sin-fecha") return "Sin fecha asignada";
  const partes = clave.split("-");
  const nombre = MESES_ES[parseInt(partes[1], 10) - 1] || "";
  return nombre.charAt(0).toUpperCase() + nombre.slice(1) + " " + partes[0];
}

function diaCorto(fechaISO) {
  if (!fechaISO) return "";
  const partes = fechaISO.split("-");
  const nombre = MESES_ES[parseInt(partes[1], 10) - 1] || "";
  return parseInt(partes[2], 10) + " " + nombre.slice(0, 3);
}

// --- Fecha y hora de escaneo ---
// Acepta un Timestamp de Firestore, un Date o {seconds}
function aDate(ts) {
  if (!ts) return null;
  if (typeof ts.toDate === 'function') return ts.toDate();
  if (ts instanceof Date) return ts;
  if (typeof ts.seconds === 'number') return new Date(ts.seconds * 1000);
  return null;
}

function msDe(ts) {
  const d = aDate(ts);
  return d ? d.getTime() : 0;
}

// "23 dic 2026, 09:40"
function fechaHoraLarga(ts) {
  const d = aDate(ts);
  if (!d) return '';
  const p = n => String(n).padStart(2, '0');
  return d.getDate() + ' ' + MESES_ES[d.getMonth()].slice(0, 3) + ' ' + d.getFullYear() +
    ', ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// Horas guardadas en la propia guía (escaneos hechos desde esta versión).
// Solo cuentan las cajas que siguen escaneadas: tras un "Reiniciar" las
// horas viejas quedan fuera aunque sigan en el documento.
function fechasGuardadas(g) {
  const out = {};
  const mapa = g.escaneosCajas || {};
  const n = g.cajasEscaneadas || 0;
  Object.keys(mapa).forEach(k => {
    const caja = parseInt(k, 10);
    if (caja >= 1 && caja <= n && mapa[k] && mapa[k].fecha) {
      out[caja] = { fecha: mapa[k].fecha, operador: mapa[k].operador || '' };
    }
  });
  return out;
}

function faltanFechas(g, fechas) {
  const n = g.cajasEscaneadas || 0;
  const f = fechas || fechasGuardadas(g);
  for (let c = 1; c <= n; c++) if (!f[c]) return true;
  return false;
}

// Para cada caja, el escaneo más reciente de una lista de eventos del historial
function fechasDeEventos(eventos) {
  const out = {};
  eventos.forEach(e => {
    if (e.tipoEvento !== 'ESCANEO' || !e.timestamp || !e.cajaActual) return;
    const prev = out[e.cajaActual];
    if (!prev || msDe(e.timestamp) > msDe(prev.fecha)) {
      out[e.cajaActual] = { fecha: e.timestamp, operador: e.operador || '' };
    }
  });
  return out;
}

// Guías escaneadas antes de esta versión: la hora sale del historial
// (solo se LEE; no se modifica nada). Se guarda en memoria por sesión.
async function fechasDesdeHistorial(awb) {
  if (cacheFechasHistorial.has(awb)) return cacheFechasHistorial.get(awb);
  const snap = await db.collection(COL_REGISTRO).where('awb', '==', awb).get();
  const eventos = [];
  snap.forEach(d => eventos.push(d.data()));
  const out = fechasDeEventos(eventos);
  cacheFechasHistorial.set(awb, out);
  return out;
}

function combinarFechas(g, guardadas, historial) {
  const out = Object.assign({}, guardadas);
  const n = g.cajasEscaneadas || 0;
  for (let c = 1; c <= n; c++) if (!out[c] && historial && historial[c]) out[c] = historial[c];
  return out;
}

async function obtenerFechas(g) {
  const guardadas = fechasGuardadas(g);
  if (!faltanFechas(g, guardadas)) return guardadas;
  try {
    return combinarFechas(g, guardadas, await fechasDesdeHistorial(g.awb));
  } catch (e) {
    console.warn('No se pudo leer la hora desde el historial:', e);
    return guardadas;
  }
}

function ultimaFecha(fechas) {
  let u = null;
  Object.keys(fechas).forEach(k => {
    const f = fechas[k];
    if (!u || msDe(f.fecha) > msDe(u.fecha)) u = { caja: parseInt(k, 10), fecha: f.fecha, operador: f.operador };
  });
  return u;
}

// Texto para las listas ("Por cliente" y detalle del manifiesto)
function textoFechaItem(g, fechas) {
  const u = ultimaFecha(fechas);
  if (!u) return '';
  return (g.completa ? 'Escaneada: ' : 'Último escaneo: ') + fechaHoraLarga(u.fecha) +
    (u.operador ? ' · ' + u.operador : '');
}

function pintarFechaEnLista(contenedor, g, fechas) {
  const el = contenedor.querySelector('[data-fecha-awb="' + encodeURIComponent(g.awb) + '"]');
  if (el) el.textContent = textoFechaItem(g, fechas);
}

function fechaValida(s) {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(s)) return false;
  return !isNaN(new Date(s + "T00:00:00").getTime());
}

// ============================================
// ELEMENTOS
// ============================================
const els = {
  statusDot: document.getElementById('statusDot'),
  statusLabel: document.getElementById('statusLabel'),
  operadorInput: document.getElementById('operadorInput'),
  progressLabel: document.getElementById('progressLabel'),
  progressFill: document.getElementById('progressFill'),
  tabs: document.querySelectorAll('.tab'),
  tabEscanear: document.getElementById('tabEscanear'),
  tabCliente: document.getElementById('tabCliente'),
  tabManifiestos: document.getElementById('tabManifiestos'),
  tabImportar: document.getElementById('tabImportar'),
  tabExportar: document.getElementById('tabExportar'),
  exportFecha: document.getElementById('exportFecha'),
  exportVerBtn: document.getElementById('exportVerBtn'),
  exportResumen: document.getElementById('exportResumen'),
  exportMsg: document.getElementById('exportMsg'),
  tabConsultar: document.getElementById('tabConsultar'),
  consultaForm: document.getElementById('consultaForm'),
  consultaInput: document.getElementById('consultaInput'),
  consultaCamaraBtn: document.getElementById('consultaCamaraBtn'),
  readerConsulta: document.getElementById('readerConsulta'),
  consultaCabecera: document.getElementById('consultaCabecera'),
  consultaLimpiarBtn: document.getElementById('consultaLimpiarBtn'),
  consultaResultados: document.getElementById('consultaResultados'),
  manualForm: document.getElementById('manualForm'),
  awbInput: document.getElementById('awbInput'),
  btnBuscar: document.getElementById('btnBuscar'),
  toggleCamaraBtn: document.getElementById('toggleCamaraBtn'),
  reader: document.getElementById('reader'),
  errorMsg: document.getElementById('errorMsg'),
  result: document.getElementById('result'),
  placard: document.getElementById('placard'),
  placardLabel: document.getElementById('placardLabel'),
  placardValue: document.getElementById('placardValue'),
  cajaBadge: document.getElementById('cajaBadge'),
  dataAwb: document.getElementById('dataAwb'),
  dataManifiesto: document.getElementById('dataManifiesto'),
  dataEscaneo: document.getElementById('dataEscaneo'),
  dataCliente: document.getElementById('dataCliente'),
  dataPeso: document.getElementById('dataPeso'),
  dataTipo: document.getElementById('dataTipo'),
  dataCasillero: document.getElementById('dataCasillero'),
  ubicacionesCajas: document.getElementById('ubicacionesCajas'),
  overrideLabel: document.getElementById('overrideLabel'),
  overridePills: document.getElementById('overridePills'),
  nextBtn: document.getElementById('nextBtn'),
  confirmOverlay: document.getElementById('confirmOverlay'),
  confirmCard: document.getElementById('confirmCard'),
  confirmValue: document.getElementById('confirmValue'),
  clienteForm: document.getElementById('clienteForm'),
  clienteInput: document.getElementById('clienteInput'),
  clienteResultados: document.getElementById('clienteResultados'),
  manifiestosResultados: document.getElementById('manifiestosResultados'),
  importFecha: document.getElementById('importFecha'),
  importTextarea: document.getElementById('importTextarea'),
  importPreview: document.getElementById('importPreview'),
  importPrevisualizarBtn: document.getElementById('importPrevisualizarBtn'),
  importCargarBtn: document.getElementById('importCargarBtn'),
  importLog: document.getElementById('importLog'),
  tabAlertas: document.getElementById('tabAlertas'),
  alertasBadge: document.getElementById('alertasBadge'),
  alertasTextarea: document.getElementById('alertasTextarea'),
  alertasMotivo: document.getElementById('alertasMotivo'),
  alertasAgregarBtn: document.getElementById('alertasAgregarBtn'),
  alertasProbarBtn: document.getElementById('alertasProbarBtn'),
  alertasMsg: document.getElementById('alertasMsg'),
  alertasLista: document.getElementById('alertasLista'),
  alertasQuitarTodasBtn: document.getElementById('alertasQuitarTodasBtn'),
  alertaBanner: document.getElementById('alertaBanner'),
  alertaBannerMotivo: document.getElementById('alertaBannerMotivo'),
  alarmaOverlay: document.getElementById('alarmaOverlay'),
  alarmaAwb: document.getElementById('alarmaAwb'),
  alarmaMotivo: document.getElementById('alarmaMotivo'),
  alarmaDetalle: document.getElementById('alarmaDetalle'),
  alarmaOk: document.getElementById('alarmaOk')
};

// ============================================
// FEEDBACK: SONIDO + VIBRACIÓN
// ============================================
let audioCtx = null;

function obtenerAudio() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

// Los navegadores solo dejan sonar audio después de un toque o una tecla.
// Lo activamos en cada interacción para que la alarma suene también cuando
// el código llega por la cámara (que no cuenta como toque).
function desbloquearAudio() {
  try { obtenerAudio(); } catch (e) { /* sin audio */ }
}
document.addEventListener('pointerdown', desbloquearAudio, true);
document.addEventListener('keydown', desbloquearAudio, true);

function beep(exito) {
  try {
    obtenerAudio();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.type = 'sine';
    osc.frequency.value = exito ? 880 : 300;   // agudo = ok, grave = problema
    gain.gain.setValueAtTime(0.25, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.18);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.18);
  } catch (e) { /* audio no disponible, no es crítico */ }
}

function vibrar(exito) {
  if (navigator.vibrate) navigator.vibrate(exito ? 120 : [80, 60, 80]);
}

function feedback(exito) {
  beep(exito);
  vibrar(exito);
}

// ============================================
// HELPERS UI
// ============================================
function setStatus(state) {
  const textos = { conectando: 'conectando', ok: 'conectado', error: 'sin conexión' };
  els.statusDot.dataset.state = state === 'ok' ? 'ok' : (state === 'error' ? 'error' : '');
  els.statusLabel.textContent = textos[state] || state;
}

function showError(msg) {
  els.errorMsg.textContent = msg;
  els.errorMsg.hidden = false;
}

function hideError() { els.errorMsg.hidden = true; }

function hideResult() {
  els.result.hidden = true;
  els.alertaBanner.hidden = true;
  fechasActuales = {};
  buscandoFechas = false;
  currentAwb = null;
  currentCaja = null;
  currentGuia = null;
}

function pintarProgreso(r) {
  resumenLocal = r;
  els.progressLabel.textContent = (r.totalCompletas || 0) + ' / ' + (r.totalGuias || 0) + ' guías completas';
  const pct = r.totalGuias > 0 ? (r.totalCompletas / r.totalGuias) * 100 : 0;
  els.progressFill.style.width = pct + '%';
}

function pintarPlacard(accentKey, label, valor) {
  els.placard.style.setProperty('--loc-accent', ACCENTS[accentKey] || 'var(--text-muted)');
  els.placardLabel.textContent = label;
  els.placardValue.textContent = valor;
}

function actualizarPills(ubicacionActiva) {
  document.querySelectorAll('.pill').forEach(btn => {
    btn.dataset.active = btn.dataset.loc === ubicacionActiva ? 'true' : 'false';
  });
}

let overlayTimer = null;
function mostrarConfirmacion(mensaje, accentKey) {
  clearTimeout(overlayTimer);
  els.confirmCard.style.setProperty('--loc-accent', ACCENTS[accentKey] || 'var(--loc-palet01)');
  els.confirmValue.textContent = mensaje;
  els.confirmOverlay.hidden = false;
  overlayTimer = setTimeout(() => { els.confirmOverlay.hidden = true; }, 1800);
}

els.confirmOverlay.addEventListener('click', () => {
  clearTimeout(overlayTimer);
  els.confirmOverlay.hidden = true;
});

// ============================================
// OPERADOR
// ============================================
function cargarOperador() {
  const g = localStorage.getItem('crsOperador');
  if (g) els.operadorInput.value = g;
}
function guardarOperador() {
  localStorage.setItem('crsOperador', els.operadorInput.value.trim());
}
els.operadorInput.addEventListener('change', guardarOperador);
els.operadorInput.addEventListener('blur', guardarOperador);

// ============================================
// PROGRESO
// ============================================
async function actualizarProgreso() {
  try {
    const doc = await db.doc(DOC_RESUMEN).get();
    if (doc.exists) pintarProgreso(doc.data());
  } catch (e) { /* silencioso */ }
}

// ============================================
// CÁMARA (html5-qrcode)
// ============================================
async function toggleCamara() {
  if (camaraActiva) { await detenerCamara(); return; }

  els.reader.hidden = false;
  els.toggleCamaraBtn.textContent = '✕ Detener cámara';
  els.toggleCamaraBtn.dataset.activa = 'true';
  camaraActiva = true;

  html5QrCode = new Html5Qrcode('reader');
  try {
    await html5QrCode.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: { width: 250, height: 150 } },
      (texto) => { onCodigoEscaneado(texto); },
      () => { /* fotograma sin código legible */ }
    );
  } catch (err) {
    showError('No se pudo activar la cámara. Revisa los permisos del navegador.');
    await detenerCamara();
  }
}

async function detenerCamara() {
  camaraActiva = false;
  els.toggleCamaraBtn.textContent = '📷 Escanear con cámara';
  els.toggleCamaraBtn.dataset.activa = 'false';
  els.reader.hidden = true;
  if (html5QrCode) {
    try {
      await html5QrCode.stop();
      html5QrCode.clear();
    } catch (e) { /* ya estaba detenida */ }
    html5QrCode = null;
  }
}

function onCodigoEscaneado(texto) {
  detenerCamara();
  els.awbInput.value = texto.trim();
  procesarEscaneo(texto.trim());
}

els.toggleCamaraBtn.addEventListener('click', toggleCamara);

// ============================================
// ESCANEO — transacción atómica
// Ahora guarda la ubicación DE CADA CAJA en el array `ubicaciones`,
// no solo un contador — así dos cajas de la misma guía pueden estar
// en palets distintos y el sistema lo refleja correctamente.
// ============================================
// Si las reglas de Firestore no aceptan el campo nuevo (escaneosCajas), se
// repite el escaneo como antes: la transacción rechazada no escribió nada,
// así que no hay doble conteo. La hora sigue quedando en el historial.
async function escanearAwb(awbRaw, operador) {
  try {
    return await transaccionEscaneo(awbRaw, operador, fechaEnGuiaPermitida);
  } catch (err) {
    if (fechaEnGuiaPermitida && err && err.code === 'permission-denied') {
      fechaEnGuiaPermitida = false;
      console.warn('Las reglas no permiten guardar la hora en la guía; se usará el historial.');
      return transaccionEscaneo(awbRaw, operador, false);
    }
    throw err;
  }
}

async function transaccionEscaneo(awbRaw, operador, guardarFecha) {
  const awb = awbRaw.toString().trim().toUpperCase();
  const guiaRef = db.collection(COL_GUIAS).doc(awb);
  const resumenRef = db.doc(DOC_RESUMEN);

  return db.runTransaction(async (tx) => {
    const guiaDoc = await tx.get(guiaRef);
    if (!guiaDoc.exists) {
      return { ok: false, error: 'AWB "' + awb + '" no encontrado. Verifica que el manifiesto esté importado.' };
    }

    const g = guiaDoc.data();
    const ubicaciones = g.ubicaciones || [];
    const yaEscaneadas = g.cajasEscaneadas || 0;

    if (yaEscaneadas >= g.cajas) {
      return {
        ok: true, registrado: false, completa: true, guia: g,
        cajaActual: yaEscaneadas, cajasTotal: g.cajas
      };
    }

    const cajaActual = yaEscaneadas + 1;
    const completa = cajaActual >= g.cajas;
    const nuevasUbicaciones = ubicaciones.concat([{ caja: cajaActual, ubicacion: g.ubicacionSugerida }]);

    const cambios = {
      cajasEscaneadas: cajaActual,
      completa: completa,
      ubicaciones: nuevasUbicaciones
    };
    // Hora (del servidor) y operador de esta caja, para mostrarlos sin leer el historial
    if (guardarFecha) {
      cambios['escaneosCajas.' + cajaActual] = {
        fecha: firebase.firestore.FieldValue.serverTimestamp(),
        operador: operador || 'SIN NOMBRE'
      };
    }
    tx.update(guiaRef, cambios);

    const registroRef = db.collection(COL_REGISTRO).doc();
    tx.set(registroRef, {
      timestamp: firebase.firestore.FieldValue.serverTimestamp(),
      awb: g.awb, cliente: g.cliente, pesoTotal: g.pesoTotal,
      tipoCliente: g.tipoCliente, ubicacionFinal: g.ubicacionSugerida,
      operador: operador || 'SIN NOMBRE', tipoEvento: 'ESCANEO',
      cajaActual: cajaActual, cajasTotal: g.cajas, manifiesto: g.manifiesto
    });

    if (completa) {
      tx.update(resumenRef, {
        totalCompletas: firebase.firestore.FieldValue.increment(1),
        ['porManifiesto.' + g.manifiesto + '.completas']: firebase.firestore.FieldValue.increment(1)
      });
    }

    // Para la pantalla: la hora de este equipo (la del servidor llega al releer)
    const escaneosCajas = Object.assign({}, g.escaneosCajas || {});
    escaneosCajas[cajaActual] = { fecha: new Date(), operador: operador || 'SIN NOMBRE' };
    const gActualizada = Object.assign({}, g, {
      cajasEscaneadas: cajaActual, completa: completa, ubicaciones: nuevasUbicaciones,
      escaneosCajas: escaneosCajas
    });

    return { ok: true, registrado: true, completa, guia: gActualizada, cajaActual, cajasTotal: g.cajas };
  });
}

// ============================================
// RENDER RESULTADO
// ============================================
function renderResultado(data) {
  const g = data.guia;
  currentAwb = g.awb;
  currentGuia = g;
  currentCaja = data.registrado ? data.cajaActual : null;

  const yaCompleta = data.registrado === false && data.completa === true;
  const ubicacionEstaCaja = data.registrado ? g.ubicacionSugerida : resumenUbicaciones(g);

  // Feedback físico
  feedback(!yaCompleta);

  // Overlay
  if (yaCompleta) {
    mostrarConfirmacion('YA ESTABA COMPLETA (' + data.cajaActual + '/' + data.cajasTotal + ')', 'YA_COMPLETA');
  } else if (data.cajasTotal <= 1) {
    mostrarConfirmacion('GUÍA ÚNICA COMPLETA', 'PALET 01');
  } else if (data.completa) {
    mostrarConfirmacion('GUÍA COMPLETADA (' + data.cajaActual + '/' + data.cajasTotal + ')', 'PALET 01');
  } else {
    mostrarConfirmacion('REGISTRADO ' + data.cajaActual + '/' + data.cajasTotal, 'ESTANTE 04');
  }

  // Placard
  if (yaCompleta) {
    pintarPlacard('YA_COMPLETA', 'UBICACIÓN REGISTRADA', ubicacionEstaCaja);
  } else {
    pintarPlacard(ubicacionEstaCaja, 'UBICACIÓN CAJA ' + data.cajaActual, ubicacionEstaCaja);
  }

  // Badge
  if (data.cajasTotal <= 1) {
    els.cajaBadge.textContent = 'GUÍA ÚNICA COMPLETA';
    els.cajaBadge.dataset.completa = 'true';
  } else if (data.cajaActual >= data.cajasTotal) {
    els.cajaBadge.textContent = 'GUÍA COMPLETA (' + data.cajaActual + '/' + data.cajasTotal + ')';
    els.cajaBadge.dataset.completa = 'true';
  } else {
    els.cajaBadge.textContent = 'CAJA ' + data.cajaActual + ' / ' + data.cajasTotal;
    els.cajaBadge.dataset.completa = 'false';
  }

  els.dataAwb.textContent = g.awb;
  els.dataManifiesto.textContent = textoManifiesto(g.manifiesto);
  pintarBannerAlerta(g.awb);
  els.dataCliente.textContent = g.cliente || '—';
  els.dataPeso.textContent = (typeof g.pesoTotal === 'number' ? g.pesoTotal.toFixed(2) : g.pesoTotal) + ' kg';
  els.dataTipo.textContent = g.tipoCliente;
  els.dataCasillero.textContent = g.casillero || '—';

  fechasActuales = fechasGuardadas(g);
  buscandoFechas = faltanFechas(g, fechasActuales);
  renderUbicacionesCajas(g);
  pintarFechaEscaneo();
  actualizarPanelCorreccion(g);

  els.result.hidden = false;

  // Guía escaneada antes de esta versión: completa las horas desde el historial
  if (buscandoFechas) {
    const awbPedido = g.awb;
    obtenerFechas(g).then(f => {
      if (!currentGuia || currentGuia.awb !== awbPedido) return;
      fechasActuales = f;
      buscandoFechas = false;
      renderUbicacionesCajas(currentGuia);
      pintarFechaEscaneo();
    });
  }

  if (data.registrado === true && data.completa === true) {
    resumenLocal.totalCompletas = Math.min((resumenLocal.totalCompletas || 0) + 1, resumenLocal.totalGuias);
    pintarProgreso(resumenLocal);
  }
}

// Nombre del manifiesto + su fecha de recepción ("M045 · 18 dic").
// La fecha sale del resumen que ya está en memoria, así que no cuesta
// ninguna lectura adicional a Firestore.
function textoManifiesto(manifiesto) {
  if (!manifiesto) return '—';
  const info = (resumenLocal.porManifiesto || {})[manifiesto] || {};
  const dia = diaCorto(info.fecha);
  return dia ? manifiesto + ' · ' + dia : manifiesto;
}

// Muestra dónde quedó cada caja. Cada fila es un botón: al tocarla se
// selecciona esa caja y las pastillas de abajo corrigen SU ubicación.
// Esto permite reubicar cajas de guías ya completas.
// Fila "Fecha de escaneo": el escaneo más reciente de la guía
function pintarFechaEscaneo() {
  const u = ultimaFecha(fechasActuales);
  if (!u) {
    els.dataEscaneo.textContent = buscandoFechas ? 'Buscando en el historial…' : 'Sin hora registrada';
    return;
  }
  const total = currentGuia ? currentGuia.cajas : 1;
  els.dataEscaneo.textContent = fechaHoraLarga(u.fecha) + (total > 1 ? ' (caja ' + u.caja + ')' : '');
}

function textoFechaCaja(caja) {
  const f = fechasActuales[caja];
  if (f) return fechaHoraLarga(f.fecha) + (f.operador ? ' · ' + f.operador : '');
  return buscandoFechas ? 'buscando hora…' : '';
}

function renderUbicacionesCajas(g) {
  const ubis = g.ubicaciones || [];
  if (!ubis.length) {
    els.ubicacionesCajas.hidden = true;
    return;
  }
  const filas = ubis.map(u =>
    '<button type="button" class="ubicacion-caja" data-caja="' + u.caja + '" data-actual="' + (u.caja === currentCaja) + '">' +
    '<span class="ubicacion-caja__info">' +
      '<span class="ubicacion-caja__num">Caja ' + u.caja + ' / ' + g.cajas + '</span>' +
      '<span class="ubicacion-caja__fecha">' + escapeHtml(textoFechaCaja(u.caja)) + '</span>' +
    '</span>' +
    '<span class="ubicacion-caja__loc">' + escapeHtml(u.ubicacion) + '</span>' +
    '</button>'
  ).join('');
  els.ubicacionesCajas.innerHTML =
    '<div class="ubicaciones-cajas__titulo">Ubicación por caja — toca una para corregirla</div>' + filas;
  els.ubicacionesCajas.hidden = false;
}

// Habilita o no las pastillas según haya una caja seleccionada
function actualizarPanelCorreccion(g) {
  const ubis = g.ubicaciones || [];
  if (!ubis.length) {
    els.overridePills.parentElement.hidden = true;
    return;
  }
  els.overridePills.parentElement.hidden = false;

  if (currentCaja) {
    const actual = ubis.find(u => u.caja === currentCaja);
    els.overrideLabel.textContent = 'Corregir ubicación de la caja ' + currentCaja + ' de ' + g.cajas;
    actualizarPills(actual ? actual.ubicacion : null);
  } else {
    els.overrideLabel.textContent = 'Toca una caja arriba para corregir su ubicación';
    actualizarPills(null);
  }
  document.querySelectorAll('.pill').forEach(p => { p.disabled = !currentCaja; });
}

// Selección de caja desde la lista
els.ubicacionesCajas.addEventListener('click', (e) => {
  const btn = e.target.closest('.ubicacion-caja');
  if (!btn || !currentGuia) return;
  currentCaja = parseInt(btn.dataset.caja, 10);
  renderUbicacionesCajas(currentGuia);
  actualizarPanelCorreccion(currentGuia);
});

// ============================================
// PROCESAR ESCANEO
// ============================================
async function procesarEscaneo(awb) {
  hideError();
  const operador = els.operadorInput.value.trim();
  if (!operador) {
    showError('Escribe el nombre del operador antes de escanear.');
    els.operadorInput.focus();
    return;
  }

  // ¿Es una guía vigilada? Se revisa contra la lista en memoria,
  // así que no cuesta lecturas extra a Firestore.
  const awbNorm = normalizarAwb(awb);
  const alerta = alertas[awbNorm];

  els.btnBuscar.disabled = true;
  els.btnBuscar.textContent = 'Buscando…';

  try {
    const data = await escanearAwb(awb, operador);
    if (!data.ok) {
      if (alerta) dispararAlertaGuia(awbNorm, alerta, 'No está en ningún manifiesto importado: el escaneo no se registró.', operador);
      else feedback(false);
      showError(data.error);
      return;
    }
    els.awbInput.value = '';
    renderResultado(data);
    if (alerta) dispararAlertaGuia(awbNorm, alerta, detalleAlerta(data), operador);
  } catch (err) {
    if (alerta) dispararAlertaGuia(awbNorm, alerta, 'Error de conexión: el escaneo no se registró.', null);
    else feedback(false);
    showError('Error de conexión. Intenta de nuevo.');
    console.error(err);
  } finally {
    els.btnBuscar.disabled = false;
    els.btnBuscar.textContent = 'Buscar';
  }
}

els.manualForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!els.alarmaOverlay.hidden) return;   // primero hay que tocar ENTENDIDO
  const awb = els.awbInput.value.trim();
  if (awb) procesarEscaneo(awb);
});

// ============================================
// CORRECCIÓN MANUAL — ahora SÍ actualiza el documento de la guía,
// no solo el historial. Corrige la caja recién escaneada.
// ============================================
els.overridePills.addEventListener('click', async (e) => {
  const btn = e.target.closest('.pill');
  if (!btn || !currentAwb || !currentCaja) return;

  const nuevaUbicacion = btn.dataset.loc;
  const operador = els.operadorInput.value.trim();
  const guiaRef = db.collection(COL_GUIAS).doc(currentAwb);

  document.querySelectorAll('.pill').forEach(p => p.disabled = true);

  try {
    await db.runTransaction(async (tx) => {
      const doc = await tx.get(guiaRef);
      if (!doc.exists) throw new Error('Guía no encontrada');
      const g = doc.data();
      const ubicaciones = (g.ubicaciones || []).map(u =>
        u.caja === currentCaja ? { caja: u.caja, ubicacion: nuevaUbicacion } : u
      );
      tx.update(guiaRef, { ubicaciones: ubicaciones });

      const regRef = db.collection(COL_REGISTRO).doc();
      tx.set(regRef, {
        timestamp: firebase.firestore.FieldValue.serverTimestamp(),
        awb: currentAwb, cliente: g.cliente, operador: operador || 'SIN NOMBRE',
        tipoEvento: 'CORRECCION', ubicacionFinal: nuevaUbicacion,
        cajaActual: currentCaja, cajasTotal: g.cajas, manifiesto: g.manifiesto
      });

      currentGuia = Object.assign({}, g, { ubicaciones: ubicaciones });
    });

    pintarPlacard(nuevaUbicacion, 'CAJA ' + currentCaja + ' — CORREGIDA', nuevaUbicacion);
    renderUbicacionesCajas(currentGuia);
    actualizarPanelCorreccion(currentGuia);
    feedback(true);
  } catch (err) {
    showError('No se pudo guardar la corrección.');
    console.error(err);
  } finally {
    document.querySelectorAll('.pill').forEach(p => p.disabled = false);
  }
});

els.nextBtn.addEventListener('click', () => {
  hideResult();
  hideError();
  els.awbInput.value = '';
  els.awbInput.focus();
});

// ============================================
// BÚSQUEDA POR CLIENTE
// ============================================
async function buscarCliente(nombre) {
  els.clienteResultados.innerHTML = '<p class="cliente-loading">Buscando…</p>';
  const buscado = limpiarNombre(nombre);

  try {
    // Filtra los archivados en la consulta, no en el navegador: Firestore
    // solo cobra los documentos que devuelve, así que los manifiestos
    // archivados dejan de consumir cuota de lectura por completo.
    const snapshot = await db.collection(COL_GUIAS).where('archivado', '==', false).get();
    const resultados = [];
    snapshot.forEach(doc => {
      const g = doc.data();
      if (limpiarNombre(g.cliente).includes(buscado)) resultados.push(g);
    });

    if (!resultados.length) {
      els.clienteResultados.innerHTML = '<p class="cliente-empty">No se encontraron guías para "' + escapeHtml(nombre) + '".</p>';
      return;
    }

    els.clienteResultados.innerHTML =
      '<p class="cliente-total">' + resultados.length + ' guía(s) encontradas</p>' +
      resultados.map(g => renderItemGuia(g, g.manifiesto)).join('');
    completarFechasCliente(resultados);
  } catch (err) {
    els.clienteResultados.innerHTML = '<p class="error">No se pudo buscar. Revisa la conexión.</p>';
  }
}

// Item compartido entre "Por cliente" y "Detalle de manifiesto".
// Lee de `ubicaciones` (donde vive la corrección), no de ubicacionSugerida.
function renderItemGuia(g, contexto) {
  const completa = g.completa || false;
  const cajaActual = g.cajasEscaneadas || 0;
  const alerta = alertas[normalizarAwb(g.awb)];
  const estadoTexto = completa
    ? escapeHtml(resumenUbicaciones(g))
    : (cajaActual > 0
        ? 'Parcial ' + cajaActual + '/' + g.cajas + ' · ' + escapeHtml(resumenUbicaciones(g))
        : 'Pendiente (0/' + g.cajas + ')');
  return '<div class="cliente-item">' +
    '<div class="cliente-item__awb">' + escapeHtml(g.awb) + '</div>' +
    '<div class="cliente-item__meta">' + escapeHtml(contexto || '') + ' · ' +
      parseFloat(g.pesoTotal).toFixed(2) + ' kg · ' + escapeHtml(g.tipoCliente) + '</div>' +
    '<span class="cliente-item__estado" data-estado="' + (completa ? 'completa' : 'pendiente') + '">' +
      estadoTexto + '</span>' +
    (alerta ? '<span class="cliente-item__alerta">⚠ Alerta: ' + escapeHtml(alerta.motivo || 'sin motivo') + '</span>' : '') +
    (cajaActual > 0
      ? '<div class="cliente-item__fecha" data-fecha-awb="' + encodeURIComponent(g.awb) + '">' +
          escapeHtml(textoFechaItem(g, fechasGuardadas(g))) + '</div>'
      : '') +
    '</div>';
}

async function completarFechasCliente(guias) {
  const contenedor = els.clienteResultados;
  const faltan = guias.filter(g => (g.cajasEscaneadas || 0) > 0 && faltanFechas(g)).slice(0, 40);
  await Promise.all(faltan.map(async g => {
    const f = await obtenerFechas(g);
    pintarFechaEnLista(contenedor, g, f);
  }));
}

els.clienteForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const nombre = els.clienteInput.value.trim();
  if (nombre) buscarCliente(nombre);
});

// ============================================
// MANIFIESTOS
// ============================================
async function buscarManifiestos() {
  els.manifiestosResultados.innerHTML = '<p class="cliente-loading">Cargando…</p>';
  try {
    const doc = await db.doc(DOC_RESUMEN).get();
    if (!doc.exists) {
      els.manifiestosResultados.innerHTML = '<p class="cliente-empty">Sin datos. Importa un manifiesto primero.</p>';
      return;
    }
    renderManifiestos(doc.data());
  } catch (err) {
    els.manifiestosResultados.innerHTML = '<p class="error">No se pudo cargar.</p>';
  }
}

function tarjetaManifiesto(nombre, m, archivado) {
  const total = m.total || 0;
  const completas = m.completas || 0;
  const pct = total > 0 ? (completas / total * 100) : 0;
  const completado = total > 0 && completas === total;
  const n = escapeHtml(nombre);

  const dia = diaCorto(m.fecha);
  const etiquetaDia = dia ? '<span class="manifiesto-item__dia">' + dia + '</span>' : '';

  const botonesComunes =
    '<button type="button" class="manifiesto-item__conteo-btn" data-hoja="' + n + '">' + completas + ' / ' + total + '</button>' +
    '<button type="button" class="manifiesto-item__exportar" data-exportar="' + n + '">Exportar</button>';

  if (archivado) {
    return '<div class="manifiesto-item manifiesto-item--archivado">' +
      '<div class="manifiesto-item__header">' +
        '<span class="manifiesto-item__nombre">' + n + '</span>' + etiquetaDia +
        '<div class="manifiesto-item__acciones">' + botonesComunes +
          '<button type="button" class="manifiesto-item__desarchivar" data-desarchivar="' + n + '">Desarchivar</button>' +
        '</div>' +
      '</div></div>';
  }

  const badge = completado ? '<span class="manifiesto-item__badge">MANIFIESTO COMPLETADO</span>' : '';
  return '<div class="manifiesto-item" data-completo="' + completado + '">' +
    '<div class="manifiesto-item__header">' +
      '<span class="manifiesto-item__nombre">' + n + '</span>' + etiquetaDia +
      '<div class="manifiesto-item__acciones">' + botonesComunes +
        '<div class="menu-wrap">' +
          '<button type="button" class="manifiesto-item__menu" data-menu="' + n + '" aria-label="Más acciones">⋮</button>' +
          '<div class="menu-desplegable" data-menu-de="' + n + '">' +
            '<button type="button" class="menu-item" data-editar-fecha="' + n + '">Editar fecha</button>' +
            '<button type="button" class="menu-item" data-archivar="' + n + '">Archivar</button>' +
            '<button type="button" class="menu-item menu-item--aviso" data-reiniciar="' + n + '">Reiniciar</button>' +
            '<div class="menu-sep"></div>' +
            '<button type="button" class="menu-item menu-item--peligro" data-borrar="' + n + '">Borrar manifiesto</button>' +
            '<button type="button" class="menu-item menu-item--peligro" data-borrar-historial="' + n + '">Borrar historial de pruebas</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div class="manifiesto-item__track"><div class="manifiesto-item__fill" style="width:' + pct + '%"></div></div>' +
    badge + '</div>';
}

function renderManifiestos(data) {
  const por = data.porManifiesto || {};
  const nombres = Object.keys(por).sort();
  if (!nombres.length) {
    els.manifiestosResultados.innerHTML = '<p class="cliente-empty">Sin manifiestos registrados.</p>';
    return;
  }

  // El mes en curso arranca abierto; los anteriores plegados
  if (mesesAbiertos === null) mesesAbiertos = new Set([claveMes(hoyISO())]);

  const activos = nombres.filter(n => !por[n].archivado);
  const archivados = nombres.filter(n => por[n].archivado);

  // Agrupar activos por mes de recepción
  const grupos = {};
  activos.forEach(n => {
    const k = claveMes(por[n].fecha);
    if (!grupos[k]) grupos[k] = [];
    grupos[k].push(n);
  });

  // Meses más recientes primero; "sin fecha" siempre al final
  const claves = Object.keys(grupos).sort((a, b) => {
    if (a === 'sin-fecha') return 1;
    if (b === 'sin-fecha') return -1;
    return b.localeCompare(a);
  });

  let html = '';

  if (!activos.length) {
    html += '<p class="cliente-empty">No hay manifiestos activos.</p>';
  }

  claves.forEach(k => {
    const lista = grupos[k].sort((a, b) => {
      const fa = por[a].fecha || '';
      const fb = por[b].fecha || '';
      return fb.localeCompare(fa) || b.localeCompare(a);
    });
    const totalGuias = lista.reduce((s, n) => s + (por[n].total || 0), 0);
    const abierto = mesesAbiertos.has(k);

    html += '<button type="button" class="mes-header" data-mes="' + k + '" data-abierto="' + abierto + '">' +
      '<span class="mes-header__titulo">' +
        '<span class="mes-header__flecha">' + (abierto ? '\u25be' : '\u25b8') + '</span>' +
        escapeHtml(nombreMes(k)) +
      '</span>' +
      '<span class="mes-header__conteo">' + lista.length + ' manifiesto' + (lista.length === 1 ? '' : 's') +
        ' \u00b7 ' + totalGuias + ' gu\u00edas</span>' +
      '</button>';

    if (abierto) {
      html += '<div class="mes-lista">' +
        lista.map(n => tarjetaManifiesto(n, por[n], false)).join('') + '</div>';
    }
  });

  if (archivados.length) {
    html += '<button type="button" class="archivados-toggle" data-abierto="' + archivadosAbiertos + '">' +
      '<span class="archivados-toggle__flecha">' + (archivadosAbiertos ? '\u25be' : '\u25b8') + '</span>' +
      'Archivados (' + archivados.length + ')</button>';
    if (archivadosAbiertos) {
      html += '<div class="archivados-lista">' +
        archivados.map(n => tarjetaManifiesto(n, por[n], true)).join('') + '</div>';
    }
  }

  els.manifiestosResultados.innerHTML = html;
}

async function verDetalleManifiesto(manifiesto) {
  els.manifiestosResultados.innerHTML = '<p class="cliente-loading">Cargando ' + escapeHtml(manifiesto) + '…</p>';
  try {
    const snapshot = await db.collection(COL_GUIAS).where('manifiesto', '==', manifiesto).get();
    const guias = [];
    snapshot.forEach(doc => guias.push(doc.data()));
    guias.sort((a, b) => (a.completa === b.completa) ? a.awb.localeCompare(b.awb) : (a.completa ? 1 : -1));

    guiasDetalle = guias;
    const sinHora = guias.filter(g => (g.cajasEscaneadas || 0) > 0 && faltanFechas(g)).length;
    const encabezado = '<button type="button" class="manifiesto-detalle__volver">← Volver</button>' +
      '<p class="cliente-total">' + escapeHtml(manifiesto) + ' — ' + guias.length + ' guía(s)</p>' +
      (sinHora
        ? '<button type="button" class="manifiesto-detalle__horas" data-horas="' + encodeURIComponent(manifiesto) + '">' +
            'Mostrar la hora de ' + sinHora + ' guía(s) escaneadas antes de esta versión</button>'
        : '');

    els.manifiestosResultados.innerHTML = encabezado +
      (guias.length ? guias.map(g => renderItemGuia(g, g.cliente)).join('') : '<p class="cliente-empty">Sin guías.</p>');
  } catch (err) {
    els.manifiestosResultados.innerHTML = '<p class="error">No se pudo cargar el detalle.</p>';
  }
}

// Lee el historial del manifiesto en UNA consulta y completa las horas que
// faltan en la lista. No modifica ninguna guía ni el historial.
async function cargarHorasManifiesto(manifiesto, boton) {
  boton.disabled = true;
  boton.textContent = 'Leyendo historial…';
  try {
    const snap = await db.collection(COL_REGISTRO).where('manifiesto', '==', manifiesto).get();
    const porAwb = {};
    snap.forEach(d => {
      const e = d.data();
      if (!e.awb) return;
      (porAwb[e.awb] = porAwb[e.awb] || []).push(e);
    });
    let completadas = 0;
    guiasDetalle.forEach(g => {
      if (!((g.cajasEscaneadas || 0) > 0 && faltanFechas(g))) return;
      const hist = fechasDeEventos(porAwb[g.awb] || []);
      cacheFechasHistorial.set(g.awb, hist);
      const f = combinarFechas(g, fechasGuardadas(g), hist);
      if (ultimaFecha(f)) completadas++;
      pintarFechaEnLista(els.manifiestosResultados, g, f);
    });
    boton.textContent = 'Horas cargadas (' + completadas + ')';
  } catch (err) {
    showError('No se pudo leer el historial: ' + err.message);
    boton.disabled = false;
    boton.textContent = 'Reintentar: mostrar horas';
  }
}

// ============================================
// REINICIAR MANIFIESTO — deja las guías en la app pero borra su
// estado de escaneo: vuelven todas a "pendiente 0/N" y se limpian
// las ubicaciones por caja. Útil para repetir una recepción o
// deshacer un turno de pruebas sin volver a importar nada.
// ============================================
async function reiniciarManifiesto(manifiesto, boton) {
  const confirmar = confirm(
    'REINICIAR "' + manifiesto + '"\n\n' +
    'Las guías se conservan, pero vuelven todas a estado pendiente (0/N) ' +
    'y se borran las ubicaciones por caja ya asignadas.\n\n' +
    'No hace falta volver a importar el manifiesto.\n' +
    'El historial de escaneos se conserva como bitácora.\n\n¿Continuar?'
  );
  if (!confirmar) return;

  boton.disabled = true;
  boton.textContent = 'Reiniciando…';

  try {
    const snapshot = await db.collection(COL_GUIAS).where('manifiesto', '==', manifiesto).get();
    const docs = snapshot.docs;

    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch();
      docs.slice(i, i + 400).forEach(d => {
        batch.update(d.ref, { cajasEscaneadas: 0, completa: false, ubicaciones: [] });
      });
      await batch.commit();
    }

    // Deja constancia del reinicio en la bitácora
    await db.collection(COL_REGISTRO).add({
      timestamp: firebase.firestore.FieldValue.serverTimestamp(),
      operador: els.operadorInput.value.trim() || 'SIN NOMBRE',
      tipoEvento: 'REINICIO_MANIFIESTO',
      manifiesto: manifiesto,
      guiasAfectadas: docs.length
    });

    await recalcularResumen();
    await buscarManifiestos();
  } catch (err) {
    showError('No se pudo reiniciar el manifiesto: ' + err.message);
    boton.disabled = false;
    boton.textContent = 'Reiniciar';
  }
}

// ============================================
// EDITAR FECHA DE RECEPCION
// La fecha vive en el documento de resumen (una sola escritura) y es
// lo que agrupa los manifiestos por mes en la pestaña Manifiestos.
// ============================================
async function editarFechaManifiesto(manifiesto, boton) {
  const doc = await db.doc(DOC_RESUMEN).get();
  const actual = (doc.exists && doc.data().porManifiesto && doc.data().porManifiesto[manifiesto])
    ? (doc.data().porManifiesto[manifiesto].fecha || '') : '';

  const respuesta = prompt(
    'Fecha de recepcion de ' + manifiesto + '\n\n' +
    'Formato: AAAA-MM-DD (por ejemplo 2026-02-18).\n' +
    'Es la fecha que agrupa el manifiesto por mes.',
    actual || hoyISO()
  );
  if (respuesta === null) return;

  const limpia = respuesta.trim();
  if (!fechaValida(limpia)) {
    showError('Fecha invalida. Usa el formato AAAA-MM-DD.');
    return;
  }

  boton.disabled = true;
  try {
    await db.doc(DOC_RESUMEN).set({
      porManifiesto: { [manifiesto]: { fecha: limpia } }
    }, { merge: true });
    mesesAbiertos = mesesAbiertos || new Set();
    mesesAbiertos.add(claveMes(limpia));
    cerrarMenus();
    await buscarManifiestos();
  } catch (err) {
    showError('No se pudo guardar la fecha: ' + err.message);
  } finally {
    boton.disabled = false;
  }
}

// ============================================
// ARCHIVAR / DESARCHIVAR
// Marca las guías con archivado=true y lo refleja en el resumen.
// La búsqueda por cliente filtra por ese campo en la consulta, así que
// un manifiesto archivado deja de consumir cuota de lectura.
// No se borra nada: sigue consultable desde su propia sección.
// ============================================
async function cambiarArchivado(manifiesto, archivar, boton) {
  boton.disabled = true;
  boton.textContent = archivar ? 'Archivando…' : 'Restaurando…';

  try {
    const snapshot = await db.collection(COL_GUIAS).where('manifiesto', '==', manifiesto).get();
    const docs = snapshot.docs;
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch();
      docs.slice(i, i + 400).forEach(d => batch.update(d.ref, { archivado: archivar }));
      await batch.commit();
    }

    await db.doc(DOC_RESUMEN).set({
      porManifiesto: { [manifiesto]: { archivado: archivar } }
    }, { merge: true });

    if (archivar) archivadosAbiertos = true;
    await buscarManifiestos();
  } catch (err) {
    showError('No se pudo ' + (archivar ? 'archivar' : 'desarchivar') + ': ' + err.message);
    boton.disabled = false;
    boton.textContent = archivar ? 'Archivar' : 'Desarchivar';
  }
}

// ============================================
// BORRAR HISTORIAL — SOLO PARA DATOS DE PRUEBA
// El historial es el respaldo de auditoría a 5 años. Esta acción lo
// destruye sin posibilidad de recuperación, por eso exige escribir el
// nombre del manifiesto a mano antes de ejecutarse.
// ============================================
async function borrarHistorialManifiesto(manifiesto, boton) {
  const advertencia =
    'BORRAR HISTORIAL DE "' + manifiesto + '"\n\n' +
    'Esto elimina de forma permanente todos los escaneos, correcciones y ' +
    'reinicios registrados para este manifiesto.\n\n' +
    'El historial es el respaldo de auditoría. Usa esto ÚNICAMENTE sobre ' +
    'manifiestos de prueba, nunca sobre operaciones reales.\n\n' +
    'No se puede deshacer.\n\n' +
    'Escribe ' + manifiesto + ' para confirmar:';

  const respuesta = prompt(advertencia);
  if (respuesta === null) return;

  if (respuesta.trim().toUpperCase() !== manifiesto.trim().toUpperCase()) {
    showError('El nombre no coincide. No se borró nada.');
    return;
  }

  boton.disabled = true;
  boton.textContent = 'Borrando historial…';

  try {
    const snapshot = await db.collection(COL_REGISTRO).where('manifiesto', '==', manifiesto).get();
    const docs = snapshot.docs;

    if (!docs.length) {
      showError('No se encontró historial para ' + manifiesto + '.');
      return;
    }

    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch();
      docs.slice(i, i + 400).forEach(d => batch.delete(d.ref));
      await batch.commit();
    }

    cerrarMenus();
    mostrarConfirmacion('HISTORIAL BORRADO (' + docs.length + ' eventos)', 'YA_COMPLETA');
  } catch (err) {
    showError('No se pudo borrar el historial: ' + err.message);
  } finally {
    boton.disabled = false;
    boton.textContent = 'Borrar historial de pruebas';
  }
}

// ============================================
// EXPORTACIÓN A CSV
// Genera dos archivos: el listado de guías con su ubicación real por
// caja, y el historial completo de escaneos y correcciones. CSV plano
// para que se pueda abrir en cualquier equipo dentro de 5 años sin
// depender de esta aplicación ni de Firebase.
// ============================================
function csvCampo(v) {
  const s = (v === null || v === undefined) ? '' : String(v);
  return '"' + s.replace(/"/g, '""') + '"';
}

function csvLinea(campos) {
  return campos.map(csvCampo).join(',');
}

function descargarCSV(nombreArchivo, contenido) {
  // El BOM inicial hace que Excel lea bien las tildes y la Ñ
  const blob = new Blob(['\ufeff' + contenido], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nombreArchivo;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatearFecha(ts) {
  if (!ts) return '';
  const d = aDate(ts) || new Date(ts);
  if (isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

// Formato CSV anterior: se usa solo si no se puede cargar el generador de Excel
async function exportarManifiestoCSV(manifiesto, boton) {
  const textoOriginal = boton.textContent;
  boton.disabled = true;
  boton.textContent = 'Generando…';

  try {
    const snapGuias = await db.collection(COL_GUIAS).where('manifiesto', '==', manifiesto).get();

    const filasGuias = [csvLinea([
      'AWB', 'Consignatario', 'Cliente', 'Tipo de cliente', 'Peso Total (kg)',
      'Cajas', 'Casillero', 'Manifiesto', 'Cajas escaneadas', 'Estado',
      'Ubicacion sugerida', 'Ubicacion real por caja', 'Fecha de recepcion'
    ])];

    // La fecha vive en el resumen; la incluimos para que el CSV sea
    // un respaldo completo y la restauracion no la pierda.
    const docResumen = await db.doc(DOC_RESUMEN).get();
    const infoManifiesto = (docResumen.exists && docResumen.data().porManifiesto)
      ? (docResumen.data().porManifiesto[manifiesto] || {}) : {};
    const fechaManifiesto = infoManifiesto.fecha || '';

    snapGuias.forEach(doc => {
      const g = doc.data();
      const detalle = (g.ubicaciones || []).map(u => 'Caja ' + u.caja + ': ' + u.ubicacion).join(' | ');
      filasGuias.push(csvLinea([
        g.awb, g.consignatario, g.cliente, g.tipoCliente, g.pesoTotal,
        g.cajas, g.casillero, g.manifiesto, g.cajasEscaneadas || 0,
        g.completa ? 'COMPLETA' : 'PENDIENTE', g.ubicacionSugerida, detalle,
        fechaManifiesto
      ]));
    });

    const snapReg = await db.collection(COL_REGISTRO).where('manifiesto', '==', manifiesto).get();
    const eventos = [];
    snapReg.forEach(doc => eventos.push(doc.data()));
    eventos.sort((a, b) => {
      const ta = a.timestamp && a.timestamp.seconds ? a.timestamp.seconds : 0;
      const tb = b.timestamp && b.timestamp.seconds ? b.timestamp.seconds : 0;
      return ta - tb;
    });

    const filasHist = [csvLinea([
      'Fecha y hora', 'AWB', 'Cliente', 'Operador', 'Tipo de evento',
      'Caja', 'Cajas totales', 'Ubicacion asignada', 'Manifiesto'
    ])];
    eventos.forEach(e => {
      filasHist.push(csvLinea([
        formatearFecha(e.timestamp), e.awb, e.cliente, e.operador, e.tipoEvento,
        e.cajaActual, e.cajasTotal, e.ubicacionFinal, e.manifiesto
      ]));
    });

    descargarCSV(manifiesto + '_guias.csv', filasGuias.join('\n'));
    setTimeout(() => descargarCSV(manifiesto + '_historial.csv', filasHist.join('\n')), 600);
  } catch (err) {
    showError('No se pudo exportar: ' + err.message);
  } finally {
    boton.disabled = false;
    boton.textContent = textoOriginal;
  }
}

// ============================================
// MIGRACIÓN — marca archivado=false en las guías que se crearon antes
// de que existiera este campo. Sin esto, la consulta filtrada no las
// devolvería y desaparecerían de la búsqueda por cliente.
// Corre una sola vez; queda registrada en el documento de resumen.
// ============================================
async function migrarCampoArchivado() {
  try {
    const resumenDoc = await db.doc(DOC_RESUMEN).get();
    if (resumenDoc.exists && resumenDoc.data().migracionArchivado) return;

    const snap = await db.collection(COL_GUIAS).get();
    const pendientes = snap.docs.filter(d => d.data().archivado === undefined);

    for (let i = 0; i < pendientes.length; i += 400) {
      const batch = db.batch();
      pendientes.slice(i, i + 400).forEach(d => batch.update(d.ref, { archivado: false }));
      await batch.commit();
    }

    await db.doc(DOC_RESUMEN).set({ migracionArchivado: true }, { merge: true });
  } catch (e) {
    console.warn('Migración de campo archivado pendiente:', e);
  }
}

// ============================================
// BORRAR MANIFIESTO — elimina sus guías y recalcula el resumen.
// El historial en `registro` NO se borra: queda como bitácora.
// ============================================
async function borrarManifiesto(manifiesto, boton) {
  const confirmar = confirm(
    'Vas a borrar TODAS las guías del manifiesto "' + manifiesto + '".\n\n' +
    'El historial de escaneos se conserva, pero las guías desaparecen de la app ' +
    'y habría que volver a importarlas.\n\n¿Continuar?'
  );
  if (!confirmar) return;

  boton.disabled = true;
  boton.textContent = 'Borrando…';

  try {
    const snapshot = await db.collection(COL_GUIAS).where('manifiesto', '==', manifiesto).get();

    // Borrado en lotes de 400 (límite Firestore = 500 por lote)
    const docs = snapshot.docs;
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch();
      docs.slice(i, i + 400).forEach(d => batch.delete(d.ref));
      await batch.commit();
    }

    await recalcularResumen();
    await buscarManifiestos();
  } catch (err) {
    showError('No se pudo borrar el manifiesto: ' + err.message);
    boton.disabled = false;
    boton.textContent = 'Borrar';
  }
}

// Recalcula el resumen leyendo las guías reales — evita que los
// contadores se desincronicen tras importar o borrar.
async function recalcularResumen() {
  const snapshot = await db.collection(COL_GUIAS).get();
  const porManifiesto = {};
  let totalGuias = 0;
  let totalCompletas = 0;

  snapshot.forEach(doc => {
    const g = doc.data();
    totalGuias++;
    if (g.completa) totalCompletas++;
    const m = g.manifiesto || 'SIN MANIFIESTO';
    if (!porManifiesto[m]) porManifiesto[m] = { total: 0, completas: 0 };
    porManifiesto[m].total++;
    if (g.completa) porManifiesto[m].completas++;
  });

  // Preserva el estado archivado que ya tuviera cada manifiesto
  const previo = await db.doc(DOC_RESUMEN).get();
  const porManifiestoPrevio = previo.exists ? (previo.data().porManifiesto || {}) : {};
  Object.keys(porManifiesto).forEach(m => {
    if (!porManifiestoPrevio[m]) return;
    if (porManifiestoPrevio[m].archivado) porManifiesto[m].archivado = true;
    if (porManifiestoPrevio[m].fecha) porManifiesto[m].fecha = porManifiestoPrevio[m].fecha;
  });

  await db.doc(DOC_RESUMEN).set({ totalGuias, totalCompletas, porManifiesto, migracionArchivado: true });
  pintarProgreso({ totalGuias, totalCompletas, porManifiesto });
}

function cerrarMenus() {
  document.querySelectorAll('.menu-desplegable').forEach(m => m.dataset.abierto = 'false');
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.menu-wrap')) cerrarMenus();
});

els.manifiestosResultados.addEventListener('click', (e) => {
  const btnMenu = e.target.closest('.manifiesto-item__menu');
  if (btnMenu) {
    const menu = els.manifiestosResultados.querySelector('.menu-desplegable[data-menu-de="' + btnMenu.dataset.menu + '"]');
    const estaAbierto = menu && menu.dataset.abierto === 'true';
    cerrarMenus();
    if (menu && !estaAbierto) menu.dataset.abierto = 'true';
    return;
  }

  const btnMes = e.target.closest('.mes-header');
  if (btnMes) {
    const k = btnMes.dataset.mes;
    if (mesesAbiertos.has(k)) mesesAbiertos.delete(k); else mesesAbiertos.add(k);
    buscarManifiestos();
    return;
  }

  const btnFecha = e.target.closest('[data-editar-fecha]');
  if (btnFecha) { editarFechaManifiesto(btnFecha.dataset.editarFecha, btnFecha); return; }

  const btnToggle = e.target.closest('.archivados-toggle');
  if (btnToggle) { archivadosAbiertos = !archivadosAbiertos; buscarManifiestos(); return; }

  const btnExportar = e.target.closest('.manifiesto-item__exportar');
  if (btnExportar) { exportarManifiesto(btnExportar.dataset.exportar, btnExportar); return; }

  const btnArchivar = e.target.closest('[data-archivar]');
  if (btnArchivar) { cerrarMenus(); cambiarArchivado(btnArchivar.dataset.archivar, true, btnArchivar); return; }

  const btnDesarchivar = e.target.closest('.manifiesto-item__desarchivar');
  if (btnDesarchivar) { cambiarArchivado(btnDesarchivar.dataset.desarchivar, false, btnDesarchivar); return; }

  const btnReiniciar = e.target.closest('[data-reiniciar]');
  if (btnReiniciar) { cerrarMenus(); reiniciarManifiesto(btnReiniciar.dataset.reiniciar, btnReiniciar); return; }
  const btnBorrarHist = e.target.closest('[data-borrar-historial]');
  if (btnBorrarHist) { borrarHistorialManifiesto(btnBorrarHist.dataset.borrarHistorial, btnBorrarHist); return; }
  const btnBorrar = e.target.closest('[data-borrar]');
  if (btnBorrar) { cerrarMenus(); borrarManifiesto(btnBorrar.dataset.borrar, btnBorrar); return; }
  const btnConteo = e.target.closest('.manifiesto-item__conteo-btn');
  if (btnConteo) { verDetalleManifiesto(btnConteo.dataset.hoja); return; }
  const btnHoras = e.target.closest('.manifiesto-detalle__horas');
  if (btnHoras) { cargarHorasManifiesto(decodeURIComponent(btnHoras.dataset.horas), btnHoras); return; }
  const btnVolver = e.target.closest('.manifiesto-detalle__volver');
  if (btnVolver) buscarManifiestos();
});

// ============================================
// IMPORTACIÓN DESDE TSV
// ============================================
// Normaliza saltos de linea (Windows deja \r que ensucia el ultimo campo)
function normalizarLineas(texto) {
  return texto.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().split('\n');
}

// Divide una linea CSV respetando comillas (los nombres y descripciones
// pueden contener comas, por eso no basta con split(","))
function parsearLineaCSV(linea) {
  const campos = [];
  let actual = '';
  let dentroComillas = false;
  for (let i = 0; i < linea.length; i++) {
    const c = linea[i];
    if (c === '"') {
      if (dentroComillas && linea[i + 1] === '"') { actual += '"'; i++; }
      else dentroComillas = !dentroComillas;
    } else if (c === ',' && !dentroComillas) {
      campos.push(actual); actual = '';
    } else {
      actual += c;
    }
  }
  campos.push(actual);
  return campos;
}

// Reconstruye el array de ubicaciones desde "Caja 1: PALET 01 | Caja 2: PISO"
function parsearUbicacionesTexto(texto) {
  if (!texto || !texto.trim()) return [];
  return texto.split('|').map(parte => {
    const m = parte.trim().match(/^Caja\s+(\d+)\s*:\s*(.+)$/i);
    return m ? { caja: parseInt(m[1], 10), ubicacion: m[2].trim() } : null;
  }).filter(Boolean);
}

// Lee un CSV generado por la propia exportacion de esta aplicacion.
// Restaura el estado real: cuantas cajas van y en que palet quedo cada una.
function parsearExportacion(texto) {
  const lineas = normalizarLineas(texto);
  const guias = [];
  let fechaDetectada = '';

  // Si el archivo se abrio en Excel y se copiaron las filas, llega
  // separado por tabulaciones en vez de comas. Aceptamos ambos.
  const porTabulacion = (lineas[0] || '').indexOf('\t') !== -1;

  lineas.forEach((linea, idx) => {
    if (idx === 0) return; // encabezado
    if (!linea.trim()) return;
    const c = porTabulacion ? linea.split('\t') : parsearLineaCSV(linea);
    const awb = (c[0] || '').trim();
    if (!awb) return;

    const pesoTotal = parseFloat((c[4] || '').replace(',', '.')) || 0;
    const cajas = parseInt(c[5], 10) || 1;
    const tipoCliente = (c[3] || 'SIN CLASIFICAR').trim().toUpperCase();
    const cajasEscaneadas = parseInt(c[8], 10) || 0;
    const ubicaciones = parsearUbicacionesTexto(c[11] || '');
    if (!fechaDetectada && c[12]) fechaDetectada = c[12].trim();

    guias.push({
      awb: awb.toUpperCase(),
      consignatario: (c[1] || '').trim(),
      cliente: (c[2] || '').trim(),
      clienteNorm: limpiarNombre(c[2] || ''),
      pesoTotal: pesoTotal,
      cajas: cajas,
      tipoCliente: tipoCliente,
      manifiesto: (c[7] || '').trim(),
      casillero: (c[6] || '').trim(),
      ubicacionSugerida: calcularUbicacion(pesoTotal, tipoCliente),
      cajasEscaneadas: cajasEscaneadas,
      completa: (c[9] || '').trim().toUpperCase() === 'COMPLETA',
      ubicaciones: ubicaciones,
      archivado: false
    });
  });

  return { guias: guias, fecha: fechaDetectada };
}

// Decide que formato se pego: la exportacion propia o el TSV de Sheets
function parsearEntrada(texto) {
  const primeraLinea = (normalizarLineas(texto)[0] || '');
  const esExportacion = primeraLinea.indexOf('Ubicacion real por caja') !== -1;
  if (esExportacion) {
    const r = parsearExportacion(texto);
    return { guias: r.guias, fecha: r.fecha, formato: 'exportacion' };
  }
  return { guias: parsearTSV(texto), fecha: '', formato: 'sheets' };
}

function parsearTSV(texto) {
  const lineas = normalizarLineas(texto);
  const guias = [];

  lineas.forEach(linea => {
    const cols = linea.split('\t');
    const awb = (cols[0] || '').trim();
    if (!awb || /^awb$/i.test(awb)) return;

    const pesoTotal = parseFloat((cols[10] || '').replace(',', '.')) || 0;
    const cajas = parseInt(cols[6], 10) || 1;
    const tipoCliente = (cols[14] || 'SIN CLASIFICAR').trim().toUpperCase();
    const manifiesto = (cols[15] || '').trim();
    const estadoTexto = (cols[16] || '').trim().toUpperCase();
    const ubicacionSugerida = calcularUbicacion(pesoTotal, tipoCliente);

    let cajasEscaneadas = 0;
    if (estadoTexto === 'REGISTRADO') {
      cajasEscaneadas = cajas;
    } else {
      cajasEscaneadas = parseInt(estadoTexto.split('/')[0], 10) || 0;
    }
    const completa = cajasEscaneadas >= cajas;

    // Para guías que llegan ya escaneadas, asumimos la ubicación sugerida
    // en cada caja (no hay dato histórico por caja en la hoja de origen).
    const ubicaciones = [];
    for (let c = 1; c <= cajasEscaneadas; c++) {
      ubicaciones.push({ caja: c, ubicacion: ubicacionSugerida });
    }

    guias.push({
      awb: awb.toUpperCase(),
      consignatario: (cols[1] || '').trim(),
      cliente: (cols[13] || '').trim(),
      clienteNorm: limpiarNombre(cols[13] || ''),
      pesoTotal, cajas, tipoCliente, manifiesto,
      casillero: (cols[9] || '').trim(),
      ubicacionSugerida, cajasEscaneadas, completa, ubicaciones,
      archivado: false
    });
  });

  return guias;
}

function logImport(msg, tipo) {
  const p = document.createElement('p');
  p.textContent = msg;
  if (tipo) p.className = tipo;
  els.importLog.appendChild(p);
  els.importLog.scrollTop = els.importLog.scrollHeight;
}

els.importPrevisualizarBtn.addEventListener('click', () => {
  const r = parsearEntrada(els.importTextarea.value);
  guiasParsadas = r.guias;
  formatoDetectado = r.formato;
  fechaDetectada = r.fecha;

  if (!guiasParsadas.length) {
    els.importPreview.textContent = 'No se detectaron guías válidas. Revisa el formato.';
    els.importCargarBtn.disabled = true;
    return;
  }

  // Si es un respaldo propio, la fecha viene dentro del archivo
  if (formatoDetectado === 'exportacion' && fechaDetectada && els.importFecha) {
    els.importFecha.value = fechaDetectada;
  }

  const manifiestos = [...new Set(guiasParsadas.map(g => g.manifiesto).filter(Boolean))];
  const completas = guiasParsadas.filter(g => g.completa).length;
  const etiqueta = formatoDetectado === 'exportacion'
    ? 'RESTAURACIÓN desde respaldo — se recuperan las ubicaciones por caja'
    : 'Importación desde Sheets';

  els.importPreview.textContent = etiqueta + ' · ' + guiasParsadas.length + ' guías · Manifiestos: ' +
    (manifiestos.join(', ') || '(sin dato)') + ' · Ya registradas: ' + completas;
  els.importCargarBtn.disabled = false;
});

els.importCargarBtn.addEventListener('click', async () => {
  if (!guiasParsadas.length) return;

  els.importCargarBtn.disabled = true;
  els.importPrevisualizarBtn.disabled = true;
  els.importLog.innerHTML = '';

  try {
    const LOTE = 400;
    let escritas = 0;
    for (let i = 0; i < guiasParsadas.length; i += LOTE) {
      const batch = db.batch();
      guiasParsadas.slice(i, i + LOTE).forEach(g => {
        batch.set(db.collection(COL_GUIAS).doc(g.awb), g);
      });
      await batch.commit();
      escritas += Math.min(LOTE, guiasParsadas.length - i);
      logImport('✅ ' + escritas + ' / ' + guiasParsadas.length + ' guías cargadas…', 'ok');
    }

    // Guarda la fecha de recepcion del formulario para cada manifiesto importado
    const fechaImport = (formatoDetectado === 'exportacion' && fechaDetectada)
      ? fechaDetectada
      : (els.importFecha.value || hoyISO());
    const manifiestosImportados = [...new Set(guiasParsadas.map(g => g.manifiesto).filter(Boolean))];
    const fechasPorManifiesto = {};
    manifiestosImportados.forEach(m => { fechasPorManifiesto[m] = { fecha: fechaImport }; });
    if (manifiestosImportados.length) {
      await db.doc(DOC_RESUMEN).set({ porManifiesto: fechasPorManifiesto }, { merge: true });
      mesesAbiertos = mesesAbiertos || new Set();
      mesesAbiertos.add(claveMes(fechaImport));
    }

    // Recalcula desde los datos reales — así reimportar el mismo
    // manifiesto no duplica los contadores.
    await recalcularResumen();
    logImport('✅ Resumen recalculado. Importación completa.', 'ok');

    guiasParsadas = [];
    formatoDetectado = 'sheets';
    fechaDetectada = '';
    els.importTextarea.value = '';
    els.importPreview.textContent = '';
  } catch (err) {
    logImport('❌ Error: ' + err.message, 'err');
    console.error(err);
  } finally {
    els.importPrevisualizarBtn.disabled = false;
  }
});

// ============================================
// ALERTAS DE GUÍAS ESPECÍFICAS
// Lista de AWB vigilados en el documento meta/alertas. Cuando se escanea
// uno, suena una alarma y aparece un aviso rojo que solo se cierra
// tocando ENTENDIDO. El escaneo se registra normal: esto NO modifica las
// guías ni el historial; solo anota en meta/alertas cuántas veces se
// escaneó la guía vigilada, cuándo y quién.
// ============================================
const MSG_PERMISO_ALERTAS = 'Firestore no dio permiso para usar meta/alertas. ' +
  'Revisa las reglas de seguridad: deben permitir leer y escribir en la colección meta.';

function fechaHoraCorta(ts) {
  const d = aDate(ts);
  if (!d) return '';
  const p = n => String(n).padStart(2, '0');
  return d.getDate() + ' ' + MESES_ES[d.getMonth()].slice(0, 3) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// --- Sonido y aviso ---
function sonarSirena() {
  try {
    const ctx = obtenerAudio();
    const t0 = ctx.currentTime + 0.02;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.connect(gain);
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.18, t0);
    for (let i = 0; i < 4; i++) osc.frequency.setValueAtTime(i % 2 ? 640 : 1000, t0 + i * 0.24);
    gain.gain.setValueAtTime(0.18, t0 + 0.92);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.98);
    osc.start(t0);
    osc.stop(t0 + 1);
  } catch (e) { /* audio no disponible */ }
}

function detenerSonidoAlarma() {
  clearInterval(alarmaTimer);
  clearTimeout(alarmaFin);
  alarmaTimer = null;
  alarmaFin = null;
  if (navigator.vibrate) navigator.vibrate(0);
}

function activarAlarma(awb, info, detalle) {
  clearTimeout(overlayTimer);
  els.confirmOverlay.hidden = true;
  els.alarmaAwb.textContent = awb;
  els.alarmaMotivo.textContent = (info && info.motivo) ? info.motivo : 'Sin motivo indicado';
  els.alarmaDetalle.textContent = detalle || '';
  els.alarmaOverlay.hidden = false;

  // Sin foco en ningún campo: así la pistola no cierra el aviso por error
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();

  detenerSonidoAlarma();
  const ciclo = () => {
    sonarSirena();
    if (navigator.vibrate) navigator.vibrate([300, 100, 300, 100, 300]);
  };
  ciclo();
  alarmaTimer = setInterval(ciclo, 1300);
  alarmaFin = setTimeout(detenerSonidoAlarma, 20000);  // el sonido para a los 20 s; el aviso sigue
}

function cerrarAlarma() {
  detenerSonidoAlarma();
  els.alarmaOverlay.hidden = true;
  if (!els.tabEscanear.hidden) els.awbInput.focus();
}

els.alarmaOk.addEventListener('click', cerrarAlarma);

function pintarBannerAlerta(awb) {
  const info = alertas[normalizarAwb(awb)];
  if (!info) { els.alertaBanner.hidden = true; return; }
  els.alertaBannerMotivo.textContent = info.motivo || 'Sin motivo indicado';
  els.alertaBanner.hidden = false;
}

function detalleAlerta(data) {
  const g = data.guia;
  const partes = [];
  if (g.manifiesto) partes.push('Manifiesto ' + textoManifiesto(g.manifiesto));
  partes.push(data.registrado
    ? 'Caja ' + data.cajaActual + '/' + data.cajasTotal + ' registrada en ' + g.ubicacionSugerida
    : 'La guía ya estaba completa');
  return partes.join(' · ');
}

function dispararAlertaGuia(awb, info, detalle, operador) {
  activarAlarma(awb, info, detalle);
  if (operador) registrarDeteccion(awb, operador);
}

// Anota la detección solo dentro de meta/alertas. Usa una transacción para
// no "revivir" una alerta que alguien acaba de quitar desde otro equipo.
async function registrarDeteccion(awb, operador) {
  const ref = db.doc(DOC_ALERTAS);
  const FP = firebase.firestore.FieldPath;
  const FV = firebase.firestore.FieldValue;
  try {
    await db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      const lista = doc.exists ? (doc.data().guias || {}) : {};
      if (!lista[awb]) return;
      tx.update(ref,
        new FP('guias', awb, 'escaneos'), FV.increment(1),
        new FP('guias', awb, 'ultimoEscaneo'), FV.serverTimestamp(),
        new FP('guias', awb, 'ultimoOperador'), operador);
    });
  } catch (e) {
    console.warn('No se pudo anotar la detección de la alerta:', e);
  }
}

// --- Lista en vivo (todos los equipos ven los mismos cambios) ---
function actualizarBadgeAlertas() {
  const n = Object.keys(alertas).length;
  els.alertasBadge.textContent = n;
  els.alertasBadge.hidden = n === 0;
}

// Copia mínima en el equipo: si la conexión tarda, la alarma igual funciona
function cargarAlertasCache() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_ALERTAS) || 'null');
    if (c && typeof c === 'object' && !alertasCargadas) {
      alertas = c;
      actualizarBadgeAlertas();
    }
  } catch (e) { /* sin copia local */ }
}

function guardarAlertasCache() {
  try {
    const mini = {};
    Object.keys(alertas).forEach(a => { mini[a] = { motivo: alertas[a].motivo || '' }; });
    localStorage.setItem(CACHE_ALERTAS, JSON.stringify(mini));
  } catch (e) { /* sin copia local */ }
}

function escucharAlertas() {
  if (escuchandoAlertas) return;
  escuchandoAlertas = true;
  db.doc(DOC_ALERTAS).onSnapshot(doc => {
    alertas = (doc.exists && doc.data().guias) || {};
    alertasCargadas = true;
    alertasError = '';
    guardarAlertasCache();
    actualizarBadgeAlertas();
    if (!els.tabAlertas.hidden) renderAlertas();
  }, err => {
    escuchandoAlertas = false;
    alertasError = err && err.code === 'permission-denied'
      ? MSG_PERMISO_ALERTAS
      : 'No se pudo cargar la lista de alertas. Revisa la conexión.';
    console.warn(err);
    if (!els.tabAlertas.hidden) renderAlertas();
  });
}

function renderAlertas() {
  const awbs = Object.keys(alertas);
  let html = '';

  if (alertasError) {
    html += '<p class="error">' + escapeHtml(alertasError) + '</p>';
  } else if (!alertasCargadas) {
    html += '<p class="cliente-loading">' + (awbs.length
      ? 'Conectando… se muestra la última lista guardada en este equipo.'
      : 'Cargando alertas…') + '</p>';
  }

  els.alertasQuitarTodasBtn.hidden = !(alertasCargadas && awbs.length);

  if (!awbs.length) {
    if (alertasCargadas) html += '<p class="cliente-empty">No hay guías con alerta.</p>';
    els.alertasLista.innerHTML = html;
    return;
  }

  // Las recién agregadas primero
  const seg = ts => (ts && ts.seconds) ? ts.seconds : Infinity;
  awbs.sort((a, b) => (seg(alertas[b].creado) - seg(alertas[a].creado)) || a.localeCompare(b));

  html += '<p class="cliente-total">' + awbs.length + ' guía(s) con alerta</p>';
  html += awbs.map(a => {
    const x = alertas[a] || {};
    const escaneos = x.escaneos || 0;
    const estado = escaneos > 0
      ? 'Escaneada ' + escaneos + (escaneos === 1 ? ' vez' : ' veces') +
        (x.ultimoEscaneo ? ' · última ' + fechaHoraCorta(x.ultimoEscaneo) : '') +
        (x.ultimoOperador ? ' por ' + x.ultimoOperador : '')
      : 'Aún no escaneada';
    const alta = 'Agregada' + (x.creado ? ' el ' + fechaHoraCorta(x.creado) : '') +
      (x.creadoPor ? ' por ' + x.creadoPor : '');
    return '<div class="alerta-item" data-escaneada="' + (escaneos > 0) + '">' +
      '<div class="alerta-item__fila">' +
        '<span class="alerta-item__awb">' + escapeHtml(a) + '</span>' +
        '<button type="button" class="alerta-item__quitar" data-quitar-alerta="' + encodeURIComponent(a) + '">Quitar</button>' +
      '</div>' +
      '<div class="alerta-item__motivo">' + escapeHtml(x.motivo || 'Sin motivo indicado') + '</div>' +
      '<div class="alerta-item__meta">' + escapeHtml(alta) + '</div>' +
      '<span class="alerta-item__estado">' + escapeHtml(estado) + '</span>' +
    '</div>';
  }).join('');

  els.alertasLista.innerHTML = html;
}

// --- Agregar / quitar ---
function mensajeAlertas(texto, tipo) {
  els.alertasMsg.textContent = texto;
  els.alertasMsg.dataset.tipo = tipo || 'ok';
  els.alertasMsg.hidden = !texto;
}

// Acepta: una guía por línea, varias separadas por espacios/comas, o dos
// columnas pegadas desde Sheets (AWB <tab> motivo).
function parsearAlertas(texto, motivoGeneral) {
  const validas = {};
  const ignoradas = [];
  normalizarLineas(texto || '').forEach(linea => {
    if (!linea.trim()) return;
    let tokens;
    let motivo = motivoGeneral;
    if (linea.indexOf('\t') !== -1) {
      const cols = linea.split('\t');
      tokens = [cols[0]];
      const m = cols.slice(1).join(' ').trim();
      if (m) motivo = m;
    } else {
      tokens = linea.split(/[\s,;]+/);
    }
    tokens.forEach(t => {
      const awb = normalizarAwb(t);
      if (!awb || awb === 'AWB') return;
      if (!/^[A-Z0-9][A-Z0-9._-]{1,39}$/.test(awb)) { ignoradas.push(t.trim()); return; }
      if (!(awb in validas)) validas[awb] = (motivo || '').slice(0, 120);
    });
  });
  return { validas, ignoradas };
}

async function agregarAlertas() {
  const r = parsearAlertas(els.alertasTextarea.value, els.alertasMotivo.value.trim());
  const awbs = Object.keys(r.validas);
  if (!awbs.length) {
    mensajeAlertas(r.ignoradas.length
      ? 'Ninguna guía válida. Revisa: ' + r.ignoradas.slice(0, 5).join(', ')
      : 'Escribe al menos una guía.', 'error');
    return;
  }

  const operador = els.operadorInput.value.trim() || 'SIN NOMBRE';
  const ref = db.doc(DOC_ALERTAS);
  els.alertasAgregarBtn.disabled = true;
  els.alertasAgregarBtn.textContent = 'Guardando…';

  try {
    // Transacción: lee la lista real para no pisar una alerta que ya existe
    const res = await db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      const actuales = doc.exists ? (doc.data().guias || {}) : {};
      const nuevas = {};
      const repetidas = [];
      awbs.forEach(a => {
        if (actuales[a]) { repetidas.push(a); return; }
        nuevas[a] = {
          motivo: r.validas[a],
          creadoPor: operador,
          creado: firebase.firestore.FieldValue.serverTimestamp(),
          escaneos: 0
        };
      });
      if (Object.keys(nuevas).length) tx.set(ref, { guias: nuevas }, { merge: true });
      return { agregadas: Object.keys(nuevas).length, repetidas: repetidas };
    });

    let texto = res.agregadas
      ? '✅ ' + res.agregadas + (res.agregadas === 1 ? ' alerta agregada.' : ' alertas agregadas.')
      : 'No se agregó nada nuevo.';
    if (res.repetidas.length) {
      texto += ' Ya estaban en la lista: ' + res.repetidas.slice(0, 5).join(', ') +
        (res.repetidas.length > 5 ? '…' : '') + '.';
    }
    if (r.ignoradas.length) {
      texto += ' Se ignoró (formato no válido): ' + r.ignoradas.slice(0, 5).join(', ') +
        (r.ignoradas.length > 5 ? '…' : '') + '.';
    }
    mensajeAlertas(texto, res.agregadas ? 'ok' : 'error');
    if (res.agregadas) {
      els.alertasTextarea.value = '';
      els.alertasMotivo.value = '';
    }
  } catch (err) {
    mensajeAlertas(err && err.code === 'permission-denied'
      ? MSG_PERMISO_ALERTAS
      : 'No se pudo guardar: ' + (err && err.message ? err.message : err), 'error');
    console.error(err);
  } finally {
    els.alertasAgregarBtn.disabled = false;
    els.alertasAgregarBtn.textContent = 'Agregar alertas';
  }
}

async function quitarAlerta(awb, boton) {
  if (!confirm('¿Quitar la alerta de la guía ' + awb + '?')) return;
  boton.disabled = true;
  try {
    await db.doc(DOC_ALERTAS).update(
      new firebase.firestore.FieldPath('guias', awb),
      firebase.firestore.FieldValue.delete()
    );
    mensajeAlertas('Alerta de ' + awb + ' quitada.', 'ok');
  } catch (err) {
    mensajeAlertas(err && err.code === 'permission-denied'
      ? MSG_PERMISO_ALERTAS : 'No se pudo quitar: ' + err.message, 'error');
    boton.disabled = false;
  }
}

async function quitarTodasAlertas() {
  const n = Object.keys(alertas).length;
  if (!n) return;
  if (!confirm('¿Quitar las ' + n + ' alertas?\n\nSolo se borra la lista de alertas; las guías y su historial no cambian.')) return;
  els.alertasQuitarTodasBtn.disabled = true;
  try {
    await db.doc(DOC_ALERTAS).update({ guias: {} });
    mensajeAlertas('Se quitaron todas las alertas.', 'ok');
  } catch (err) {
    mensajeAlertas(err && err.code === 'permission-denied'
      ? MSG_PERMISO_ALERTAS : 'No se pudo quitar: ' + err.message, 'error');
  } finally {
    els.alertasQuitarTodasBtn.disabled = false;
  }
}

els.alertasAgregarBtn.addEventListener('click', agregarAlertas);
els.alertasQuitarTodasBtn.addEventListener('click', quitarTodasAlertas);
els.alertasProbarBtn.addEventListener('click', () => {
  activarAlarma('PRUEBA', { motivo: 'Así suena y se ve la alarma' }, 'Es una prueba: no se registró nada.');
});
els.alertasLista.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-quitar-alerta]');
  if (btn) quitarAlerta(decodeURIComponent(btn.dataset.quitarAlerta), btn);
});

// ============================================
// CONSULTAR GUÍA — solo lectura. Dice si una guía está escaneada
// (completa, parcial o no) con la hora de cada caja, o si no está en
// ninguna base. NO registra escaneos ni modifica nada.
// Cuesta 1 lectura (más el historial si la guía es antigua o no existe).
// ============================================
let contadorConsultas = 0;
let camConsulta = null;
let camConsultaActiva = false;
const MAX_CONSULTAS = 20;

function horaActual() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

function insertarConsulta(id, html) {
  els.consultaResultados.insertAdjacentHTML('afterbegin', '<div data-consulta="' + id + '">' + html + '</div>');
  const items = els.consultaResultados.querySelectorAll('[data-consulta]');
  for (let i = MAX_CONSULTAS; i < items.length; i++) items[i].remove();
  els.consultaCabecera.hidden = false;
}

function reemplazarConsulta(id, html) {
  const el = els.consultaResultados.querySelector('[data-consulta="' + id + '"]');
  if (el) el.innerHTML = html;
}

function cabeceraConsulta(awb, estado, textoEstado) {
  return '<div class="consulta-card" data-estado="' + estado + '">' +
    '<div class="consulta-card__top">' +
      '<span class="consulta-card__awb">' + escapeHtml(awb) + '</span>' +
      '<span class="consulta-card__hora">consultada ' + horaActual() + '</span>' +
    '</div>' +
    '<span class="consulta-card__estado">' + escapeHtml(textoEstado) + '</span>';
}

function filaDato(etiqueta, valor) {
  return '<div class="datastrip__row"><dt>' + escapeHtml(etiqueta) + '</dt><dd>' + escapeHtml(valor) + '</dd></div>';
}

function tarjetaConsultaGuia(g, fechas) {
  const total = g.cajas || 1;
  const n = Math.min(g.cajasEscaneadas || 0, total);
  let estado, texto;
  if (g.completa || n >= total) {
    estado = 'completa';
    texto = '✔ ESCANEADA · COMPLETA (' + n + '/' + total + ')';
  } else if (n > 0) {
    const faltan = total - n;
    estado = 'parcial';
    texto = '◐ ESCANEADA PARCIAL (' + n + '/' + total + ') · ' +
      (faltan === 1 ? 'falta 1 caja' : 'faltan ' + faltan + ' cajas');
  } else {
    estado = 'pendiente';
    texto = '✖ NO ESCANEADA (0/' + total + ')';
  }

  const u = ultimaFecha(fechas);
  let html = cabeceraConsulta(g.awb, estado, texto);

  const alerta = alertas[normalizarAwb(g.awb)];
  if (alerta) {
    html += '<div class="alerta-banner"><span class="alerta-banner__titulo">⚠ GUÍA CON ALERTA</span>' +
      '<span class="alerta-banner__motivo">' + escapeHtml(alerta.motivo || 'Sin motivo indicado') + '</span></div>';
  }

  html += '<dl class="datastrip">' +
    filaDato('Manifiesto', textoManifiesto(g.manifiesto) + (g.archivado ? ' (archivado)' : '')) +
    (n > 0 ? filaDato(g.completa ? 'Escaneada' : 'Último escaneo',
      u ? fechaHoraLarga(u.fecha) + (total > 1 ? ' (caja ' + u.caja + ')' : '') : 'Sin hora registrada') : '') +
    filaDato('Cliente', g.cliente || '—') +
    filaDato('Peso Total', (typeof g.pesoTotal === 'number' ? g.pesoTotal.toFixed(2) : g.pesoTotal) + ' kg') +
    filaDato('Casillero', g.casillero || '—') +
    (n === 0 ? filaDato('Ubicación sugerida', g.ubicacionSugerida || '—') : '') +
    '</dl>';

  // Una fila por caja: dónde quedó y cuándo se escaneó; las que faltan, punteadas
  if (n > 0 || total > 1) {
    const ubis = {};
    (g.ubicaciones || []).forEach(x => { ubis[x.caja] = x.ubicacion; });
    let filas = '';
    for (let c = 1; c <= total; c++) {
      const escaneada = c <= n;
      const f = fechas[c];
      filas += '<div class="consulta-caja" data-falta="' + !escaneada + '">' +
        '<span class="consulta-caja__info"><span>Caja ' + c + ' / ' + total + '</span>' +
        '<span class="consulta-caja__fecha">' + escapeHtml(escaneada
          ? (f ? fechaHoraLarga(f.fecha) + (f.operador ? ' · ' + f.operador : '') : 'sin hora registrada')
          : 'sin escanear') + '</span></span>' +
        '<span class="consulta-caja__loc">' + escapeHtml(escaneada ? (ubis[c] || g.ubicacionSugerida || '—') : '—') + '</span>' +
      '</div>';
    }
    html += '<div class="consulta-cajas">' + filas + '</div>';
  }
  return html + '</div>';
}

function tarjetaConsultaNoEncontrada(awb, eventos) {
  const escaneos = eventos.filter(e => e.tipoEvento === 'ESCANEO' && e.timestamp);
  if (!eventos.length) {
    return cabeceraConsulta(awb, 'noexiste', '✖ NO SE ENCUENTRA EN NINGUNA BASE') +
      '<p class="consulta-card__texto">No está en ningún manifiesto importado ni en el historial de escaneos. ' +
      'Revisa que el código esté bien escrito o importa el manifiesto que la trae.</p></div>';
  }
  let ult = null;
  (escaneos.length ? escaneos : eventos).forEach(e => { if (!ult || msDe(e.timestamp) > msDe(ult.timestamp)) ult = e; });
  const partes = [];
  if (ult.manifiesto) partes.push('manifiesto ' + ult.manifiesto);
  if (escaneos.length && ult.timestamp) {
    partes.push('último escaneo el ' + fechaHoraLarga(ult.timestamp) + (ult.operador ? ' por ' + ult.operador : ''));
  }
  return cabeceraConsulta(awb, 'historial', 'NO ESTÁ EN LAS GUÍAS ACTUALES') +
    '<p class="consulta-card__texto">Sí aparece en el historial' + (partes.length ? ' (' + escapeHtml(partes.join(', ')) + ')' : '') +
    '. Lo más probable es que su manifiesto se haya borrado de la app.</p></div>';
}

async function consultarGuia(awbRaw) {
  const awb = normalizarAwb(awbRaw);
  if (!awb) return;
  els.consultaInput.value = '';
  const id = 'c' + (++contadorConsultas);
  insertarConsulta(id, cabeceraConsulta(awb, 'buscando', 'Buscando…') + '</div>');

  try {
    const doc = await db.collection(COL_GUIAS).doc(awb).get();
    if (doc.exists) {
      const g = doc.data();
      const fechas = await obtenerFechas(g);
      reemplazarConsulta(id, tarjetaConsultaGuia(g, fechas));
      beep(!!(g.completa || (g.cajasEscaneadas || 0) >= (g.cajas || 1)));
    } else {
      const snap = await db.collection(COL_REGISTRO).where('awb', '==', awb).get();
      const eventos = [];
      snap.forEach(d => eventos.push(d.data()));
      reemplazarConsulta(id, tarjetaConsultaNoEncontrada(awb, eventos));
      feedback(false);
    }
  } catch (err) {
    console.error(err);
    reemplazarConsulta(id, cabeceraConsulta(awb, 'error', 'No se pudo consultar') +
      '<p class="consulta-card__texto">Revisa la conexión e intenta de nuevo.</p></div>');
    feedback(false);
  }
}

els.consultaForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!els.alarmaOverlay.hidden) return;
  const awb = els.consultaInput.value.trim();
  if (awb) consultarGuia(awb);
  els.consultaInput.focus();
});

els.consultaLimpiarBtn.addEventListener('click', () => {
  els.consultaResultados.innerHTML = '';
  els.consultaCabecera.hidden = true;
  els.consultaInput.focus();
});

// Cámara propia de esta pestaña (no comparte la de "Escanear")
async function toggleCamaraConsulta() {
  if (camConsultaActiva) { await detenerCamaraConsulta(); return; }
  els.readerConsulta.hidden = false;
  els.consultaCamaraBtn.textContent = '✕ Detener cámara';
  els.consultaCamaraBtn.dataset.activa = 'true';
  camConsultaActiva = true;
  camConsulta = new Html5Qrcode('readerConsulta');
  try {
    await camConsulta.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: { width: 250, height: 150 } },
      (texto) => { detenerCamaraConsulta(); consultarGuia(texto.trim()); },
      () => { /* fotograma sin código legible */ }
    );
  } catch (err) {
    insertarConsulta('cam' + (++contadorConsultas), cabeceraConsulta('Cámara', 'error', 'No se pudo activar la cámara') +
      '<p class="consulta-card__texto">Revisa los permisos del navegador.</p></div>');
    await detenerCamaraConsulta();
  }
}

async function detenerCamaraConsulta() {
  camConsultaActiva = false;
  els.consultaCamaraBtn.textContent = '📷 Consultar con cámara';
  els.consultaCamaraBtn.dataset.activa = 'false';
  els.readerConsulta.hidden = true;
  if (camConsulta) {
    try { await camConsulta.stop(); camConsulta.clear(); } catch (e) { /* ya estaba detenida */ }
    camConsulta = null;
  }
}

els.consultaCamaraBtn.addEventListener('click', toggleCamaraConsulta);

// ============================================
// EXPORTAR POR FECHA — solo lectura.
// "Guías recepcionadas" un día = guías con al menos una caja escaneada ese
// día (hora de Lima, la del equipo). Se calcula con el historial
// (`registro`), que tiene la hora de cada escaneo desde el inicio, así que
// sirve también para los días anteriores a esta versión.
// Cuesta 1 lectura por evento del día; exportar las guías, 1 por guía.
// ============================================
const DIAS_ES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
let exportDia = null;   // { fecha, eventos, porAwb, porManifiesto, infoManifiestos }

function tituloDia(fechaISO) {
  const [y, m, d] = fechaISO.split('-').map(Number);
  const f = new Date(y, m - 1, d);
  return DIAS_ES[f.getDay()] + ' ' + d + ' ' + MESES_ES[m - 1].slice(0, 3) + ' ' + y;
}

function horaDe(ts) {
  const d = aDate(ts);
  if (!d) return '';
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

function horaSegDe(ts) {
  const d = aDate(ts);
  if (!d) return '';
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function aTimestamp(d) {
  const TS = firebase.firestore.Timestamp;
  return TS && TS.fromDate ? TS.fromDate(d) : d;
}

async function cargarDiaExportar() {
  mensajeExportar('');
  const fecha = els.exportFecha.value;
  if (!fechaValida(fecha)) {
    els.exportResumen.innerHTML = '<p class="error">Elige una fecha válida.</p>';
    return;
  }
  const [y, m, d] = fecha.split('-').map(Number);
  const inicio = new Date(y, m - 1, d);       // 00:00 hora local
  const fin = new Date(y, m - 1, d + 1);      // 00:00 del día siguiente

  els.exportVerBtn.disabled = true;
  els.exportResumen.innerHTML = '<p class="cliente-loading">Leyendo el historial del ' + escapeHtml(tituloDia(fecha)) + '…</p>';

  try {
    const [snap, docRes] = await Promise.all([
      db.collection(COL_REGISTRO)
        .where('timestamp', '>=', aTimestamp(inicio))
        .where('timestamp', '<', aTimestamp(fin))
        .get(),
      db.doc(DOC_RESUMEN).get()
    ]);
    if (els.exportFecha.value !== fecha) return;   // cambiaron la fecha mientras cargaba

    const eventos = [];
    snap.forEach(doc => eventos.push(doc.data()));
    eventos.sort((a, b) => msDe(a.timestamp) - msDe(b.timestamp));

    const porAwb = {};          // AWB → escaneos del día (en orden)
    const porManifiesto = {};   // manifiesto → Set de AWB escaneados ese día
    eventos.forEach(e => {
      if (e.tipoEvento !== 'ESCANEO' || !e.awb) return;
      (porAwb[e.awb] = porAwb[e.awb] || []).push(e);
      const man = e.manifiesto || 'SIN MANIFIESTO';
      (porManifiesto[man] = porManifiesto[man] || new Set()).add(e.awb);
    });

    const infoManifiestos = (docRes.exists && docRes.data().porManifiesto) || {};
    exportDia = { fecha, eventos, porAwb, porManifiesto, infoManifiestos };
    renderDiaExportar();
  } catch (err) {
    console.error(err);
    els.exportResumen.innerHTML = '<p class="error">No se pudo leer el historial: ' + escapeHtml(err.message || String(err)) + '</p>';
  } finally {
    els.exportVerBtn.disabled = false;
  }
}

function renderDiaExportar() {
  const x = exportDia;
  const awbs = Object.keys(x.porAwb);
  const escaneos = x.eventos.filter(e => e.tipoEvento === 'ESCANEO' && e.awb);
  const completadas = new Set(escaneos.filter(e => e.cajasTotal && e.cajaActual >= e.cajasTotal).map(e => e.awb)).size;

  // Manifiestos del día: con guías escaneadas ese día y/o con esa fecha de recepción
  const nombres = new Set(Object.keys(x.porManifiesto));
  Object.keys(x.infoManifiestos).forEach(mn => { if (x.infoManifiestos[mn].fecha === x.fecha) nombres.add(mn); });
  const lista = [...nombres].sort((a, b) => {
    const da = x.porManifiesto[a] ? x.porManifiesto[a].size : 0;
    const dbb = x.porManifiesto[b] ? x.porManifiesto[b].size : 0;
    return (dbb - da) || a.localeCompare(b);
  });
  const conFechaHoy = lista.filter(mn => x.infoManifiestos[mn] && x.infoManifiestos[mn].fecha === x.fecha).length;

  let html = '<p class="exportar-titulo">' + escapeHtml(tituloDia(x.fecha)) + '</p>';

  html += '<div class="kpis">' +
    '<div class="kpi kpi--principal"><span class="kpi__valor">' + awbs.length + '</span>' +
      '<span class="kpi__label">guías recepcionadas (escaneadas)</span></div>' +
    '<div class="kpi"><span class="kpi__valor">' + escaneos.length + '</span><span class="kpi__label">cajas escaneadas</span></div>' +
    '<div class="kpi"><span class="kpi__valor">' + completadas + '</span><span class="kpi__label">guías completadas</span></div>' +
    '<div class="kpi"><span class="kpi__valor">' + Object.keys(x.porManifiesto).length + '</span><span class="kpi__label">manifiestos escaneados</span></div>' +
    '<div class="kpi"><span class="kpi__valor">' + conFechaHoy + '</span><span class="kpi__label">con fecha de recepción este día</span></div>' +
  '</div>';

  if (escaneos.length) {
    const ops = {};
    escaneos.forEach(e => { const o = e.operador || 'SIN NOMBRE'; (ops[o] = ops[o] || new Set()).add(e.awb); });
    const textoOps = Object.keys(ops).sort((a, b) => ops[b].size - ops[a].size)
      .map(o => o + ' ' + ops[o].size).join(' · ');
    html += '<p class="exportar-meta">Primer escaneo ' + horaDe(escaneos[0].timestamp) +
      ' · último ' + horaDe(escaneos[escaneos.length - 1].timestamp) +
      '<br/>Guías por operador: ' + escapeHtml(textoOps) + '</p>';
  } else {
    html += '<p class="cliente-empty">No hubo escaneos este día.</p>';
  }

  html += '<div class="exportar-acciones">' +
    '<button type="button" class="btn btn--confirm" id="exportExcelBtn"' + (x.eventos.length ? '' : ' disabled') + '>' +
      '⬇ Exportar a Excel (' + awbs.length + ' guías · ' + x.eventos.length + ' eventos)</button>' +
  '</div>';

  html += '<p class="exportar-subtitulo">Manifiestos de este día (' + lista.length + ')</p>';
  if (!lista.length) {
    html += '<p class="cliente-empty">Ningún manifiesto tuvo escaneos ni fecha de recepción este día.</p>';
  }
  html += lista.map(mn => {
    const info = x.infoManifiestos[mn];
    const hoyEsc = x.porManifiesto[mn] ? x.porManifiesto[mn].size : 0;
    const badges = [];
    if (info && info.fecha === x.fecha) badges.push('<span class="export-badge export-badge--recepcion">📥 Fecha de recepción: este día</span>');
    else if (info && info.fecha) badges.push('<span class="export-badge">Fecha de recepción: ' + escapeHtml(diaCorto(info.fecha)) + '</span>');
    if (hoyEsc) badges.push('<span class="export-badge export-badge--escaneo">' + hoyEsc + ' guía(s) escaneadas este día</span>');
    else badges.push('<span class="export-badge">Sin escaneos este día</span>');
    if (!info) badges.push('<span class="export-badge export-badge--borrado">Ya no está en la app</span>');
    const avance = info ? '<span class="export-man__dato">Avance total: <strong>' + (info.completas || 0) + ' / ' + (info.total || 0) +
      '</strong> guías completas' + (info.archivado ? ' · archivado' : '') + '</span>' : '';
    return '<div class="export-man">' +
      '<div class="export-man__fila">' +
        '<span class="export-man__nombre">' + escapeHtml(mn) + '</span>' +
        (info ? '<button type="button" class="manifiesto-item__exportar" data-export-man="' + encodeURIComponent(mn) + '">Exportar manifiesto</button>' : '') +
      '</div>' +
      '<div class="export-man__badges">' + badges.join('') + '</div>' +
      avance +
    '</div>';
  }).join('');

  els.exportResumen.innerHTML = html;
}

// Lee las guías por su AWB en lotes de 10 (1 lectura por guía encontrada)
async function leerGuiasPorAwb(awbs, alAvanzar) {
  const out = {};
  const lotes = [];
  for (let i = 0; i < awbs.length; i += 10) lotes.push(awbs.slice(i, i + 10));
  let hechos = 0;
  for (let i = 0; i < lotes.length; i += 5) {
    await Promise.all(lotes.slice(i, i + 5).map(async lote => {
      const snap = await db.collection(COL_GUIAS)
        .where(firebase.firestore.FieldPath.documentId(), 'in', lote).get();
      snap.forEach(doc => { out[doc.id] = doc.data(); });
      hechos += lote.length;
      if (alAvanzar) alAvanzar(Math.min(hechos, awbs.length), awbs.length);
    }));
  }
  return out;
}

async function exportarGuiasDia(boton) {
  const x = exportDia;
  if (!x) return;
  const textoOriginal = boton.textContent;
  boton.disabled = true;

  try {
    // En orden de llegada: la primera caja escaneada del día manda
    const awbs = Object.keys(x.porAwb).sort((a, b) => msDe(x.porAwb[a][0].timestamp) - msDe(x.porAwb[b][0].timestamp));
    const guias = await leerGuiasPorAwb(awbs, (h, t) => { boton.textContent = 'Leyendo guías… ' + h + ' / ' + t; });

    const filas = [csvLinea([
      'Fecha de recepcion (escaneo)', 'AWB', 'Consignatario', 'Cliente', 'Tipo de cliente', 'Peso Total (kg)',
      'Cajas', 'Cajas escaneadas este dia', 'Hora de escaneo por caja', 'Primer escaneo del dia', 'Ultimo escaneo del dia',
      'Operador', 'Ubicacion real por caja', 'Estado actual', 'Cajas escaneadas (total)', 'Manifiesto',
      'Fecha de recepcion del manifiesto', 'Casillero'
    ])];

    awbs.forEach(awb => {
      const evs = x.porAwb[awb];
      const e0 = evs[0];
      const g = guias[awb];
      const horas = evs.map(e => 'Caja ' + e.cajaActual + ': ' + horaSegDe(e.timestamp)).join(' | ');
      const operadores = [...new Set(evs.map(e => e.operador || 'SIN NOMBRE'))].join(', ');
      const man = g ? g.manifiesto : e0.manifiesto;
      const infoMan = x.infoManifiestos[man] || {};
      const ubic = g
        ? (g.ubicaciones || []).map(u => 'Caja ' + u.caja + ': ' + u.ubicacion).join(' | ')
        : evs.map(e => 'Caja ' + e.cajaActual + ': ' + (e.ubicacionFinal || '')).join(' | ');
      const estado = !g ? 'NO ESTA EN LA APP (manifiesto borrado)'
        : (g.completa ? 'COMPLETA' : ((g.cajasEscaneadas || 0) > 0 ? 'PARCIAL' : 'PENDIENTE'));
      filas.push(csvLinea([
        x.fecha, awb,
        g ? g.consignatario : '',
        g ? g.cliente : e0.cliente,
        g ? g.tipoCliente : e0.tipoCliente,
        g ? g.pesoTotal : e0.pesoTotal,
        g ? g.cajas : e0.cajasTotal,
        evs.length, horas,
        horaSegDe(e0.timestamp), horaSegDe(evs[evs.length - 1].timestamp),
        operadores, ubic, estado,
        g ? (g.cajasEscaneadas || 0) : '',
        man, infoMan.fecha || '',
        g ? g.casillero : ''
      ]));
    });

    descargarCSV('recepcion_' + x.fecha + '_guias.csv', filas.join('\n'));
  } catch (err) {
    console.error(err);
    showError('No se pudo exportar: ' + (err.message || err));
  } finally {
    boton.disabled = false;
    boton.textContent = textoOriginal;
  }
}

function exportarHistorialDia() {
  const x = exportDia;
  if (!x) return;
  const filas = [csvLinea([
    'Fecha y hora', 'AWB', 'Cliente', 'Operador', 'Tipo de evento',
    'Caja', 'Cajas totales', 'Ubicacion asignada', 'Manifiesto'
  ])];
  x.eventos.forEach(e => {
    filas.push(csvLinea([
      formatearFecha(e.timestamp), e.awb, e.cliente, e.operador, e.tipoEvento,
      e.cajaActual, e.cajasTotal, e.ubicacionFinal, e.manifiesto
    ]));
  });
  descargarCSV('recepcion_' + x.fecha + '_historial.csv', filas.join('\n'));
}

els.exportVerBtn.addEventListener('click', cargarDiaExportar);
els.exportFecha.addEventListener('change', cargarDiaExportar);
els.exportResumen.addEventListener('click', (e) => {
  const btnExcel = e.target.closest('#exportExcelBtn');
  if (btnExcel) { exportarExcelDia(btnExcel); return; }
  const btnMan = e.target.closest('[data-export-man]');
  if (btnMan) exportarManifiesto(decodeURIComponent(btnMan.dataset.exportMan), btnMan);
});

// ============================================
// EXCEL (.xlsx) — exportaciones con hojas ordenadas.
// Usa ExcelJS, que se descarga solo al exportar (no hace más lenta la app).
// El hash "integrity" hace que el navegador rechace un archivo alterado.
// Si no se puede cargar (sin internet, bloqueado), se exporta en CSV.
// ============================================
const EXCELJS_URL = 'https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js';
const EXCELJS_SRI = 'sha384-Pqp51FUN2/qzfxZxBCtF0stpc9ONI6MYZpVqmo8m20SoaQCzf+arZvACkLkirlPz';
const XL_CABECERA = 'FF263238';
const XL_CEBRA = 'FFF5F7FA';
const XL_BORDE = { style: 'thin', color: { argb: 'FFD0D5DD' } };
const XL_BORDES = { top: XL_BORDE, left: XL_BORDE, bottom: XL_BORDE, right: XL_BORDE };
const XL_ESTADOS = {
  'COMPLETA': ['FFD9F2E3', 'FF1E7B45'],
  'PARCIAL': ['FFFFF1D6', 'FF8A5A00'],
  'PENDIENTE': ['FFFDE2E1', 'FFA1262B'],
  'NO ESTA EN LA APP': ['FFE5E7EB', 'FF4B5563']
};
const FMT_FECHA_HORA = 'dd/mm/yyyy hh:mm';
const FMT_FECHA = 'dd/mm/yyyy';
let cargaExcel = null;

function cargarExcelJS() {
  if (window.ExcelJS) return Promise.resolve(window.ExcelJS);
  if (cargaExcel) return cargaExcel;
  cargaExcel = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    const limite = setTimeout(() => { cargaExcel = null; reject(new Error('Tiempo agotado al cargar Excel')); }, 25000);
    s.src = EXCELJS_URL;
    s.integrity = EXCELJS_SRI;
    s.crossOrigin = 'anonymous';
    s.onload = () => {
      clearTimeout(limite);
      if (window.ExcelJS) resolve(window.ExcelJS);
      else { cargaExcel = null; reject(new Error('ExcelJS no disponible')); }
    };
    s.onerror = () => { clearTimeout(limite); cargaExcel = null; s.remove(); reject(new Error('No se pudo descargar el generador de Excel')); };
    document.head.appendChild(s);
  });
  return cargaExcel;
}

function mensajeExportar(texto, tipo) {
  if (!els.exportMsg) return;
  els.exportMsg.textContent = texto || '';
  els.exportMsg.dataset.tipo = tipo || 'ok';
  els.exportMsg.hidden = !texto;
}

// ExcelJS guarda las fechas en UTC: se corrige para que Excel muestre la hora de Lima
function xlFechaHora(ts) {
  const d = aDate(ts);
  return d ? new Date(d.getTime() - d.getTimezoneOffset() * 60000) : null;
}

function xlDia(iso) {
  if (!iso || !fechaValida(iso)) return iso || null;
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

// "18/12/2026 10:15" (texto, para listas dentro de una celda)
function fechaHoraTexto(ts) {
  const d = aDate(ts);
  if (!d) return '';
  const p = n => String(n).padStart(2, '0');
  return p(d.getDate()) + '/' + p(d.getMonth() + 1) + '/' + d.getFullYear() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function nuevoLibro(ExcelJS) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'CRS · Gestor de guías';
  wb.created = new Date();
  return wb;
}

// Escribe una tabla con encabezado oscuro, bordes y filas en cebra.
// columnas: [{ t: título, w: ancho, fmt: formato numérico, wrap: bool, centro: bool }]
function xlTabla(ws, filaInicio, columnas, filas, altoCabecera) {
  const cab = ws.getRow(filaInicio);
  columnas.forEach((c, i) => {
    const cell = cab.getCell(i + 1);
    cell.value = c.t;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL_CABECERA } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = XL_BORDES;
  });
  cab.height = altoCabecera || 32;
  filas.forEach((valores, k) => {
    const row = ws.getRow(filaInicio + 1 + k);
    valores.forEach((v, i) => {
      const c = columnas[i] || {};
      const cell = row.getCell(i + 1);
      cell.value = (v === undefined || v === '') ? null : v;
      if (c.fmt) cell.numFmt = c.fmt;
      cell.border = XL_BORDES;
      const al = { vertical: 'top' };
      if (c.wrap) al.wrapText = true;
      if (c.centro) al.horizontal = 'center';
      cell.alignment = al;
      if (k % 2 === 1) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL_CEBRA } };
    });
  });
  return filaInicio + filas.length;
}

function xlColorearEstados(ws, columna, desde, hasta) {
  for (let r = desde; r <= hasta; r++) {
    const cell = ws.getRow(r).getCell(columna);
    const clave = Object.keys(XL_ESTADOS).find(k => String(cell.value || '').startsWith(k));
    if (!clave) continue;
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL_ESTADOS[clave][0] } };
    cell.font = { bold: true, color: { argb: XL_ESTADOS[clave][1] } };
  }
}

// Hoja con una sola tabla: encabezado fijo, filtros y lista para imprimir horizontal
function xlHojaTabla(wb, nombre, columnas, filas, colEstado) {
  const ws = wb.addWorksheet(nombre, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = columnas.map(c => ({ width: c.w || 14 }));
  xlTabla(ws, 1, columnas, filas, 48);
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columnas.length } };
  ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  if (colEstado) xlColorearEstados(ws, colEstado, 2, filas.length + 1);
  return ws;
}

function xlTitulo(ws, fila, texto, sub) {
  const c = ws.getRow(fila).getCell(1);
  c.value = texto;
  c.font = { bold: true, size: 15 };
  if (sub) {
    const s = ws.getRow(fila + 1).getCell(1);
    s.value = sub;
    s.font = { italic: true, color: { argb: 'FF6B7280' } };
  }
}

function xlSubtitulo(ws, fila, texto) {
  const c = ws.getRow(fila).getCell(1);
  c.value = texto;
  c.font = { bold: true, size: 12 };
}

function textoExportado() {
  const op = els.operadorInput.value.trim();
  return 'Exportado el ' + fechaHoraTexto(new Date()) + (op ? ' por ' + op : '') + ' · CRS Gestor de guías';
}

async function descargarExcel(wb, nombreArchivo) {
  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nombreArchivo;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// --- Excel del día (pestaña Exportar) ---
async function exportarExcelDia(boton) {
  const x = exportDia;
  if (!x) return;
  const original = boton.textContent;
  boton.disabled = true;
  boton.textContent = 'Preparando Excel…';
  mensajeExportar('');

  let ExcelJS = null;
  try { ExcelJS = await cargarExcelJS(); } catch (e) { console.warn(e); }
  if (!ExcelJS) {
    boton.disabled = false;
    boton.textContent = original;
    mensajeExportar('No se pudo cargar el generador de Excel (revisa la conexión). Se descargó en formato CSV.', 'error');
    if (Object.keys(x.porAwb).length) await exportarGuiasDia(boton);
    exportarHistorialDia();
    return;
  }

  try {
    const escaneos = x.eventos.filter(e => e.tipoEvento === 'ESCANEO' && e.awb);
    const awbs = Object.keys(x.porAwb).sort((a, b) => msDe(x.porAwb[a][0].timestamp) - msDe(x.porAwb[b][0].timestamp));
    const guias = await leerGuiasPorAwb(awbs, (h, t) => { boton.textContent = 'Leyendo guías… ' + h + ' / ' + t; });
    boton.textContent = 'Armando Excel…';

    const wb = nuevoLibro(ExcelJS);

    // Hoja 1: Resumen
    const completadas = new Set(escaneos.filter(e => e.cajasTotal && e.cajaActual >= e.cajasTotal).map(e => e.awb)).size;
    const nombres = new Set(Object.keys(x.porManifiesto));
    Object.keys(x.infoManifiestos).forEach(mn => { if (x.infoManifiestos[mn].fecha === x.fecha) nombres.add(mn); });
    const listaMan = [...nombres].sort((a, b) => {
      const da = x.porManifiesto[a] ? x.porManifiesto[a].size : 0;
      const dbb = x.porManifiesto[b] ? x.porManifiesto[b].size : 0;
      return (dbb - da) || a.localeCompare(b);
    });
    const conFechaHoy = listaMan.filter(mn => x.infoManifiestos[mn] && x.infoManifiestos[mn].fecha === x.fecha).length;

    const ws = wb.addWorksheet('Resumen');
    ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
    ws.columns = [{ width: 46 }, { width: 20 }, { width: 22 }, { width: 22 }, { width: 16 }, { width: 12 }, { width: 30 }];
    const titulo = tituloDia(x.fecha);
    xlTitulo(ws, 1, 'Recepción de guías — ' + titulo.charAt(0).toUpperCase() + titulo.slice(1), textoExportado());

    let fila = xlTabla(ws, 4, [{ t: 'Indicador' }, { t: 'Valor', centro: true }], [
      ['Guías recepcionadas (escaneadas)', awbs.length],
      ['Cajas escaneadas', escaneos.length],
      ['Guías completadas', completadas],
      ['Manifiestos escaneados', Object.keys(x.porManifiesto).length],
      ['Manifiestos con fecha de recepción este día', conFechaHoy],
      ['Primer escaneo', escaneos.length ? horaDe(escaneos[0].timestamp) : '—'],
      ['Último escaneo', escaneos.length ? horaDe(escaneos[escaneos.length - 1].timestamp) : '—']
    ]);
    ws.getRow(5).getCell(2).font = { bold: true, size: 13, color: { argb: 'FF1E7B45' } };

    const ops = {};
    escaneos.forEach(e => {
      const o = e.operador || 'SIN NOMBRE';
      ops[o] = ops[o] || { guias: new Set(), cajas: 0 };
      ops[o].guias.add(e.awb);
      ops[o].cajas++;
    });
    fila += 2;
    xlSubtitulo(ws, fila, 'Guías por operador');
    fila = xlTabla(ws, fila + 1, [{ t: 'Operador' }, { t: 'Guías', centro: true }, { t: 'Cajas', centro: true }],
      Object.keys(ops).sort((a, b) => ops[b].guias.size - ops[a].guias.size)
        .map(o => [o, ops[o].guias.size, ops[o].cajas]));

    fila += 2;
    xlSubtitulo(ws, fila, 'Manifiestos de este día');
    xlTabla(ws, fila + 1, [
      { t: 'Manifiesto' }, { t: 'Fecha de recepción', fmt: FMT_FECHA, centro: true },
      { t: 'Guías escaneadas este día', centro: true }, { t: 'Guías completas (total)', centro: true },
      { t: 'Total de guías', centro: true }, { t: 'Avance', fmt: '0%', centro: true }, { t: 'Observación', wrap: true }
    ], listaMan.map(mn => {
      const info = x.infoManifiestos[mn];
      const obs = [];
      if (info && info.fecha === x.fecha) obs.push('Fecha de recepción: este día');
      if (!info) obs.push('Ya no está en la app');
      if (info && info.archivado) obs.push('Archivado');
      return [
        mn, info ? xlDia(info.fecha) : null,
        x.porManifiesto[mn] ? x.porManifiesto[mn].size : 0,
        info ? (info.completas || 0) : null, info ? (info.total || 0) : null,
        info && info.total ? (info.completas || 0) / info.total : null,
        obs.join(' · ')
      ];
    }));

    // Hoja 2: Guías recepcionadas (una fila por guía, en orden de llegada)
    xlHojaTabla(wb, 'Guías recepcionadas', [
      { t: 'N°', w: 6, centro: true }, { t: 'AWB', w: 14 }, { t: 'Manifiesto', w: 12 },
      { t: 'Fecha de recepción del manifiesto', w: 15, fmt: FMT_FECHA, centro: true },
      { t: 'Cliente', w: 30, wrap: true }, { t: 'Consignatario', w: 26, wrap: true }, { t: 'Casillero', w: 11 },
      { t: 'Tipo de cliente', w: 15 }, { t: 'Peso (kg)', w: 10, fmt: '0.00' }, { t: 'Cajas', w: 8, centro: true },
      { t: 'Cajas escaneadas este día', w: 12, centro: true },
      { t: 'Primer escaneo', w: 17, fmt: FMT_FECHA_HORA }, { t: 'Último escaneo', w: 17, fmt: FMT_FECHA_HORA },
      { t: 'Operador', w: 16 }, { t: 'Ubicación por caja', w: 34, wrap: true }, { t: 'Estado actual', w: 21, centro: true },
      { t: 'Cajas escaneadas (total)', w: 12, centro: true }
    ], awbs.map((awb, i) => {
      const evs = x.porAwb[awb];
      const e0 = evs[0];
      const g = guias[awb];
      const man = g ? g.manifiesto : e0.manifiesto;
      const infoMan = x.infoManifiestos[man] || {};
      const peso = parseFloat(g ? g.pesoTotal : e0.pesoTotal);
      return [
        i + 1, awb, man, xlDia(infoMan.fecha),
        g ? g.cliente : e0.cliente, g ? g.consignatario : '', g ? g.casillero : '',
        g ? g.tipoCliente : e0.tipoCliente, isNaN(peso) ? null : peso,
        g ? g.cajas : e0.cajasTotal, evs.length,
        xlFechaHora(e0.timestamp), xlFechaHora(evs[evs.length - 1].timestamp),
        [...new Set(evs.map(e => e.operador || 'SIN NOMBRE'))].join(', '),
        g ? (g.ubicaciones || []).map(u => 'Caja ' + u.caja + ': ' + u.ubicacion).join('\n')
          : evs.map(e => 'Caja ' + e.cajaActual + ': ' + (e.ubicacionFinal || '')).join('\n'),
        !g ? 'NO ESTA EN LA APP' : (g.completa ? 'COMPLETA' : ((g.cajasEscaneadas || 0) > 0 ? 'PARCIAL' : 'PENDIENTE')),
        g ? (g.cajasEscaneadas || 0) : null
      ];
    }), 16);

    // Hoja 3: Detalle por caja (cada escaneo del día)
    xlHojaTabla(wb, 'Detalle por caja', [
      { t: 'Fecha y hora', w: 17, fmt: FMT_FECHA_HORA }, { t: 'AWB', w: 14 }, { t: 'Caja', w: 7, centro: true },
      { t: 'Cajas totales', w: 9, centro: true }, { t: 'Ubicación al escanear', w: 16 },
      { t: 'Ubicación actual', w: 16 }, { t: 'Operador', w: 16 }, { t: 'Manifiesto', w: 12 }, { t: 'Cliente', w: 30, wrap: true }
    ], escaneos.map(e => {
      const g = guias[e.awb];
      const actual = g ? ((g.ubicaciones || []).find(u => u.caja === e.cajaActual) || {}).ubicacion : null;
      return [
        xlFechaHora(e.timestamp), e.awb, e.cajaActual, e.cajasTotal, e.ubicacionFinal,
        actual || (g ? '—' : 'Ya no está en la app'), e.operador, e.manifiesto, e.cliente
      ];
    }));

    // Hoja 4: Historial del día (todos los eventos)
    xlHojaTabla(wb, 'Historial', [
      { t: 'Fecha y hora', w: 17, fmt: FMT_FECHA_HORA }, { t: 'Tipo de evento', w: 22 }, { t: 'AWB', w: 14 },
      { t: 'Caja', w: 7, centro: true }, { t: 'Cajas totales', w: 9, centro: true }, { t: 'Ubicación', w: 16 },
      { t: 'Operador', w: 16 }, { t: 'Manifiesto', w: 12 }, { t: 'Cliente', w: 30, wrap: true }
    ], x.eventos.map(e => [
      xlFechaHora(e.timestamp), e.tipoEvento, e.awb, e.cajaActual, e.cajasTotal,
      e.ubicacionFinal, e.operador, e.manifiesto, e.cliente
    ]));

    await descargarExcel(wb, 'recepcion_' + x.fecha + '.xlsx');
    mensajeExportar('✅ Excel descargado: recepcion_' + x.fecha + '.xlsx', 'ok');
  } catch (err) {
    console.error(err);
    mensajeExportar('No se pudo exportar: ' + (err.message || err), 'error');
  } finally {
    boton.disabled = false;
    boton.textContent = original;
  }
}

// --- Excel de un manifiesto (pestaña Manifiestos y lista del día) ---
// La hoja "Guías" conserva las 13 primeras columnas del CSV de antes, en el
// mismo orden y con los mismos títulos: así sirve para "Restaurar un respaldo"
// copiando la hoja y pegándola en Importar.
async function exportarManifiestoExcel(manifiesto, ExcelJS) {
  const [snapGuias, snapReg, docResumen] = await Promise.all([
    db.collection(COL_GUIAS).where('manifiesto', '==', manifiesto).get(),
    db.collection(COL_REGISTRO).where('manifiesto', '==', manifiesto).get(),
    db.doc(DOC_RESUMEN).get()
  ]);
  const info = (docResumen.exists && docResumen.data().porManifiesto && docResumen.data().porManifiesto[manifiesto]) || {};
  const guias = [];
  snapGuias.forEach(d => guias.push(d.data()));
  guias.sort((a, b) => String(a.awb).localeCompare(String(b.awb)));
  const eventos = [];
  snapReg.forEach(d => eventos.push(d.data()));
  eventos.sort((a, b) => msDe(a.timestamp) - msDe(b.timestamp));
  const evPorAwb = {};
  eventos.forEach(e => { if (e.awb) (evPorAwb[e.awb] = evPorAwb[e.awb] || []).push(e); });

  const estadoDe = g => g.completa ? 'COMPLETA' : ((g.cajasEscaneadas || 0) > 0 ? 'PARCIAL' : 'PENDIENTE');
  const total = guias.length;
  const completas = guias.filter(g => g.completa).length;
  const parciales = guias.filter(g => !g.completa && (g.cajasEscaneadas || 0) > 0).length;
  const cajasTot = guias.reduce((s, g) => s + (g.cajas || 0), 0);
  const cajasEsc = guias.reduce((s, g) => s + Math.min(g.cajasEscaneadas || 0, g.cajas || 0), 0);
  const porUbic = {};
  guias.forEach(g => (g.ubicaciones || []).forEach(u => { porUbic[u.ubicacion] = (porUbic[u.ubicacion] || 0) + 1; }));

  const wb = nuevoLibro(ExcelJS);

  // Hoja 1: Resumen
  const ws = wb.addWorksheet('Resumen');
  ws.pageSetup = { orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  ws.columns = [{ width: 34 }, { width: 18 }];
  xlTitulo(ws, 1, 'Manifiesto ' + manifiesto, textoExportado());
  let fila = xlTabla(ws, 4, [{ t: 'Dato' }, { t: 'Valor', centro: true }], [
    ['Fecha de recepción', xlDia(info.fecha)],
    ['Total de guías', total],
    ['Guías completas', completas],
    ['Guías parciales', parciales],
    ['Guías pendientes', total - completas - parciales],
    ['Avance (guías completas)', total ? completas / total : 0],
    ['Cajas totales', cajasTot],
    ['Cajas escaneadas', cajasEsc],
    ['Estado del manifiesto', info.archivado ? 'Archivado' : 'Activo']
  ]);
  ws.getRow(5).getCell(2).numFmt = FMT_FECHA;
  ws.getRow(10).getCell(2).numFmt = '0%';
  fila += 2;
  xlSubtitulo(ws, fila, 'Cajas escaneadas por ubicación');
  xlTabla(ws, fila + 1, [{ t: 'Ubicación' }, { t: 'Cajas', centro: true }],
    Object.keys(porUbic).sort((a, b) => porUbic[b] - porUbic[a]).map(u => [u, porUbic[u]]));

  // Hoja 2: Guías
  xlHojaTabla(wb, 'Guías', [
    { t: 'AWB', w: 14 }, { t: 'Consignatario', w: 26, wrap: true }, { t: 'Cliente', w: 30, wrap: true },
    { t: 'Tipo de cliente', w: 15 }, { t: 'Peso Total (kg)', w: 10, fmt: '0.00' }, { t: 'Cajas', w: 8, centro: true },
    { t: 'Casillero', w: 11 }, { t: 'Manifiesto', w: 12 }, { t: 'Cajas escaneadas', w: 11, centro: true },
    { t: 'Estado', w: 14, centro: true }, { t: 'Ubicacion sugerida', w: 15 },
    { t: 'Ubicacion real por caja', w: 34 }, { t: 'Fecha de recepcion', w: 13, centro: true },
    { t: 'Fecha y hora de escaneo por caja', w: 44, wrap: true }, { t: 'Último escaneo', w: 17, fmt: FMT_FECHA_HORA }
  ], guias.map(g => {
    const fechas = combinarFechas(g, fechasGuardadas(g), fechasDeEventos(evPorAwb[g.awb] || []));
    const u = ultimaFecha(fechas);
    const peso = parseFloat(g.pesoTotal);
    return [
      g.awb, g.consignatario, g.cliente, g.tipoCliente, isNaN(peso) ? null : peso, g.cajas, g.casillero,
      g.manifiesto, g.cajasEscaneadas || 0, estadoDe(g), g.ubicacionSugerida,
      (g.ubicaciones || []).map(x => 'Caja ' + x.caja + ': ' + x.ubicacion).join(' | '),
      info.fecha || '',   // texto AAAA-MM-DD: lo necesita la restauración
      Object.keys(fechas).map(Number).sort((a, b) => a - b)
        .map(c => 'Caja ' + c + ': ' + fechaHoraTexto(fechas[c].fecha) + (fechas[c].operador ? ' (' + fechas[c].operador + ')' : ''))
        .join(' | '),   // sin saltos de línea: la hoja debe poder copiarse para restaurar
      u ? xlFechaHora(u.fecha) : null
    ];
  }), 10);

  // Hoja 3: Historial
  xlHojaTabla(wb, 'Historial', [
    { t: 'Fecha y hora', w: 17, fmt: FMT_FECHA_HORA }, { t: 'Tipo de evento', w: 22 }, { t: 'AWB', w: 14 },
    { t: 'Caja', w: 7, centro: true }, { t: 'Cajas totales', w: 9, centro: true }, { t: 'Ubicación', w: 16 },
    { t: 'Operador', w: 16 }, { t: 'Cliente', w: 30, wrap: true }
  ], eventos.map(e => [
    xlFechaHora(e.timestamp), e.tipoEvento, e.awb, e.cajaActual, e.cajasTotal, e.ubicacionFinal, e.operador, e.cliente
  ]));

  await descargarExcel(wb, manifiesto + '.xlsx');
}

async function exportarManifiesto(manifiesto, boton) {
  const original = boton.textContent;
  boton.disabled = true;
  boton.textContent = 'Generando…';
  let ExcelJS = null;
  try { ExcelJS = await cargarExcelJS(); } catch (e) { console.warn(e); }
  if (!ExcelJS) {
    boton.disabled = false;
    boton.textContent = original;
    mostrarConfirmacion('EXCEL NO DISPONIBLE · SE DESCARGA EN CSV', 'YA_COMPLETA');
    return exportarManifiestoCSV(manifiesto, boton);
  }
  try {
    await exportarManifiestoExcel(manifiesto, ExcelJS);
  } catch (err) {
    console.error(err);
    mostrarConfirmacion('NO SE PUDO EXPORTAR ' + manifiesto, 'YA_COMPLETA');
  } finally {
    boton.disabled = false;
    boton.textContent = original;
  }
}

// ============================================
// TABS
// ============================================
els.tabs.forEach(tab => {
  tab.addEventListener('click', () => {
    els.tabs.forEach(t => t.setAttribute('aria-selected', 'false'));
    tab.setAttribute('aria-selected', 'true');
    const activo = tab.dataset.tab;
    els.tabEscanear.hidden    = activo !== 'escanear';
    els.tabConsultar.hidden   = activo !== 'consultar';
    els.tabCliente.hidden     = activo !== 'cliente';
    els.tabManifiestos.hidden = activo !== 'manifiestos';
    els.tabImportar.hidden    = activo !== 'importar';
    els.tabExportar.hidden    = activo !== 'exportar';
    els.tabAlertas.hidden     = activo !== 'alertas';
    if (activo !== 'escanear' && camaraActiva) detenerCamara();
    if (activo !== 'consultar' && camConsultaActiva) detenerCamaraConsulta();
    if (activo === 'consultar') els.consultaInput.focus();
    tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (activo === 'escanear') els.awbInput.focus();
    if (activo === 'manifiestos') buscarManifiestos();
    if (activo === 'exportar' && !exportDia) cargarDiaExportar();
    if (activo === 'alertas') renderAlertas();
  });
});

// ============================================
// ARRANQUE
// ============================================
auth.onAuthStateChanged(user => {
  if (user) {
    setStatus('ok');
    actualizarProgreso();
    migrarCampoArchivado();
    escucharAlertas();
  }
});

auth.signInAnonymously().catch(err => {
  setStatus('error');
  showError('No se pudo conectar con Firebase: ' + err.message);
});

cargarOperador();
cargarAlertasCache();
if (els.importFecha) els.importFecha.value = hoyISO();
if (els.exportFecha) els.exportFecha.value = hoyISO();
els.awbInput.focus();
setInterval(actualizarProgreso, 30000);
