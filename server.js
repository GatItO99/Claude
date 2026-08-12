#!/usr/bin/env node
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = __dirname;
const RUTA_DATOS = path.join(DIR, 'datos.json');
const RUTA_BAK = path.join(DIR, 'datos.bak.json');
const RUTA_TMP = path.join(DIR, 'datos.json.tmp');
const DIR_ARCHIVO = path.join(DIR, 'archivo');
const RUTA_INDEX = path.join(DIR, 'index.html');
const PUERTO = 8080;

const MS_H = 3600000;
const OFFSET_LIMA_MS = 5 * MS_H; // America/Lima = UTC-5 todo el año, sin horario de verano

class ErrorApi extends Error {
  constructor(codigo, mensaje) {
    super(mensaje);
    this.codigo = codigo;
  }
}

// ================= tiempo (Lima, offset fijo, sin depender de tz del sistema) =================

function partesLima(ms) {
  const d = new Date(ms - OFFSET_LIMA_MS);
  return {
    y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(),
    h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(),
    dow: d.getUTCDay()
  };
}

function limaAms(y, mo, d, h = 0, mi = 0, s = 0) {
  return Date.UTC(y, mo - 1, d, h, mi, s) + OFFSET_LIMA_MS;
}

function pad2(n) { return String(n).padStart(2, '0'); }

function fechaLima(ms) {
  const p = partesLima(ms);
  return `${p.y}-${pad2(p.mo)}-${pad2(p.d)}`;
}

function horaLima(ms) {
  const p = partesLima(ms);
  return `${pad2(p.h)}:${pad2(p.mi)}`;
}

function fechaHoraLima(ms) {
  return `${fechaLima(ms)} ${horaLima(ms)}`;
}

function parsearFechaDia(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str || '');
  if (!m) return null;
  return { y: +m[1], mo: +m[2], d: +m[3] };
}

function sumarDias(p, n) {
  const ms = limaAms(p.y, p.mo, p.d, 0, 0, 0) + n * 24 * MS_H;
  const q = partesLima(ms);
  return { y: q.y, mo: q.mo, d: q.d };
}

// ================= reductor =================

function tiposConocidos() {
  return ['arranque', 'parada', 'sesion', 'paro', 'detalle', 'ajuste', 'lectura', 'mantenimiento', 'combustible', 'nota'];
}

// pares arranque/parada + sesion, sin avisos ni resta de paros: solo para saber dónde
// empieza y termina cada tramo (lo usa compactar() para no partir uno por la mitad)
function tramosCrudos(motor, eventos) {
  const evsLlegada = eventos.filter(e => e.motor === motor.id && ['arranque', 'parada', 'sesion'].includes(e.tipo));
  let abierto = null;
  const tramos = [];
  for (const e of evsLlegada) {
    if (e.tipo === 'arranque') {
      if (!abierto) abierto = { inicio: e.t };
    } else if (e.tipo === 'parada') {
      if (abierto) {
        tramos.push({ ini: abierto.inicio, fin: Math.max(e.t, abierto.inicio) });
        abierto = null;
      }
    } else if (e.tipo === 'sesion') {
      if (typeof e.i === 'number' && typeof e.f === 'number') tramos.push({ ini: e.i, fin: Math.max(e.f, e.i) });
    }
  }
  if (abierto) tramos.push({ ini: abierto.inicio, fin: Infinity });
  return tramos;
}

// única fuente de verdad: tramos brutos -> se restan los paros -> tramos netos + tiempo parado atribuido
function spansDe(motor, eventos, config, hasta) {
  const avisos = [];
  // orden de llegada (el mismo del arreglo, que es solo-agregar): así una parada con
  // un 't' mal tecleado sigue cerrando el arranque que de verdad la precedió, en vez
  // de aparecer "antes" que él y quedar huérfana.
  const evsLlegada = eventos.filter(e => e.motor === motor.id && e.t <= hasta && tiposConocidos().includes(e.tipo));
  // orden por 't': para todo lo que es puramente temporal (detalle, paro, ajuste, lectura...)
  const evs = evsLlegada.slice().sort((a, b) => a.t - b.t);

  let abierto = null;
  const tramos = [];
  for (const e of evsLlegada) {
    if (e.tipo === 'arranque') {
      if (abierto) {
        avisos.push(`Arranque duplicado ignorado el ${fechaHoraLima(e.t)} (${motor.nombre})`);
        continue;
      }
      abierto = { inicio: e.t };
    } else if (e.tipo === 'parada') {
      if (!abierto) {
        avisos.push(`Parada sin arranque previo ignorada el ${fechaHoraLima(e.t)} (${motor.nombre})`);
        continue;
      }
      let fin = e.t;
      if (fin < abierto.inicio) {
        avisos.push(`Parada anterior a su arranque el ${fechaHoraLima(e.t)} (${motor.nombre}): se cuenta 0`);
        fin = abierto.inicio;
      }
      tramos.push({ ini: abierto.inicio, fin, motivo: e.motivo, nota: e.nota, sesion: false });
      abierto = null;
    } else if (e.tipo === 'sesion') {
      let ini = e.i, fin = e.f;
      if (typeof ini !== 'number' || typeof fin !== 'number') continue;
      if (fin < ini) {
        avisos.push(`Sesión con fin anterior al inicio el ${fechaHoraLima(e.t)} (${motor.nombre}): se cuenta 0`);
        fin = ini;
      }
      tramos.push({ ini, fin, motivo: undefined, nota: e.nota, sesion: true });
    }
  }
  let corriendo = false;
  if (abierto) {
    corriendo = abierto.inicio <= hasta;
    if (corriendo) tramos.push({ ini: abierto.inicio, fin: hasta, motivo: undefined, nota: undefined, abierto: true });
  }
  tramos.sort((a, b) => a.ini - b.ini);

  for (const tr of tramos) {
    const h = (tr.fin - tr.ini) / MS_H;
    if (h > config.maxSesionH) {
      avisos.push(`Tramo de ${h.toFixed(1)} h supera el máximo de ${config.maxSesionH} h (${motor.nombre}, ${fechaHoraLima(tr.ini)})`);
    }
  }

  // detalle: anexa motivo/nota a la parada abierta (la más reciente sin motivo) sin reescribirla
  for (const d of evs.filter(e => e.tipo === 'detalle')) {
    let cand = null;
    for (const tr of tramos) {
      if (tr.sesion || tr.abierto) continue;
      if (tr.fin <= d.t && !tr.motivo) {
        if (!cand || tr.fin > cand.fin) cand = tr;
      }
    }
    if (cand) {
      if (d.motivo) cand.motivo = d.motivo;
      if (d.nota) cand.nota = cand.nota ? `${cand.nota} / ${d.nota}` : d.nota;
    }
  }

  const resolverPagado = (motivo, explicito) => {
    if (typeof explicito === 'boolean') return explicito;
    return motivo ? config.motivosPagados.includes(motivo) : false;
  };

  const parosCrudos = [];
  for (const e of evs.filter(x => x.tipo === 'paro')) {
    let ini = e.i, fin = e.f;
    if (typeof ini !== 'number' || typeof fin !== 'number') continue;
    if (fin < ini) {
      avisos.push(`Paro con fin anterior al inicio el ${fechaHoraLima(e.t)} (${motor.nombre}): se cuenta 0`);
      fin = ini;
    }
    parosCrudos.push({ ini, fin, motivo: e.motivo, nota: e.nota, pagado: resolverPagado(e.motivo, e.pagado) });
  }

  // aviso de traslape: paro que no queda totalmente contenido en un único tramo, pero sí se cruza con alguno
  for (const p of parosCrudos) {
    const contenedor = tramos.some(tr => tr.ini <= p.ini && p.fin <= tr.fin);
    const algunSolape = tramos.some(tr => Math.min(tr.fin, p.fin) > Math.max(tr.ini, p.ini));
    if (!contenedor && algunSolape) {
      avisos.push(`Paro se cruza parcialmente con una marcha registrada (${motor.nombre}, ${fechaHoraLima(p.ini)}–${fechaHoraLima(p.fin)})`);
    }
  }

  // restar los paros de cada tramo -> tramos netos + paros atribuidos dentro de marcha
  const netos = [];
  const parosAtribuidos = [];
  for (const tr of tramos) {
    const cortes = parosCrudos
      .map(p => ({ ini: Math.max(p.ini, tr.ini), fin: Math.min(p.fin, tr.fin), motivo: p.motivo, nota: p.nota, pagado: p.pagado }))
      .filter(c => c.fin > c.ini)
      .sort((a, b) => a.ini - b.ini);

    let cursor = tr.ini;
    for (const c of cortes) {
      const ini2 = Math.max(c.ini, cursor);
      if (ini2 >= c.fin) continue;
      if (ini2 > cursor) netos.push({ ini: cursor, fin: ini2, motivo: tr.motivo, nota: tr.nota });
      parosAtribuidos.push({ ini: ini2, fin: c.fin, motivo: c.motivo, nota: c.nota, pagado: c.pagado });
      cursor = c.fin;
    }
    if (cursor < tr.fin) netos.push({ ini: cursor, fin: tr.fin, motivo: tr.motivo, nota: tr.nota });
  }

  // porciones de paro que caen fuera de cualquier tramo (huecos ya parados): también se atribuyen, informativo + facturable
  for (const p of parosCrudos) {
    let piezas = [{ ini: p.ini, fin: p.fin }];
    for (const tr of tramos) {
      const siguientes = [];
      for (const pieza of piezas) {
        const si = Math.max(pieza.ini, tr.ini), sf = Math.min(pieza.fin, tr.fin);
        if (sf > si) {
          if (pieza.ini < si) siguientes.push({ ini: pieza.ini, fin: si });
          if (sf < pieza.fin) siguientes.push({ ini: sf, fin: pieza.fin });
        } else {
          siguientes.push(pieza);
        }
      }
      piezas = siguientes;
    }
    for (const pieza of piezas) {
      if (pieza.fin > pieza.ini) {
        parosAtribuidos.push({ ini: pieza.ini, fin: pieza.fin, motivo: p.motivo, nota: p.nota, pagado: p.pagado });
      }
    }
  }

  // huecos entre tramos (parada -> arranque siguiente), heredan el motivo de la parada que los abrió
  const brechas = [];
  {
    let cursor = motor.baseDesde;
    let motivoPrevio = null;
    for (const tr of tramos) {
      const ts = Math.max(tr.ini, motor.baseDesde);
      if (ts > cursor) brechas.push({ ini: cursor, fin: Math.min(ts, hasta), motivo: motivoPrevio, nota: null });
      cursor = Math.max(cursor, Math.min(tr.fin, hasta));
      motivoPrevio = tr.abierto ? motivoPrevio : (tr.motivo || null);
      if (cursor >= hasta) break;
    }
    if (cursor < hasta) brechas.push({ ini: cursor, fin: hasta, motivo: motivoPrevio, nota: null });
  }

  // se descuenta de las brechas lo que ya quedó atribuido por un paro explícito, para no contar dos veces
  function restarPiezas(intervalo, piezas) {
    let result = [intervalo];
    for (const pieza of piezas) {
      const siguiente = [];
      for (const seg of result) {
        const si = Math.max(seg.ini, pieza.ini), sf = Math.min(seg.fin, pieza.fin);
        if (sf > si) {
          if (seg.ini < si) siguiente.push({ ...seg, fin: si });
          if (sf < seg.fin) siguiente.push({ ...seg, ini: sf });
        } else {
          siguiente.push(seg);
        }
      }
      result = siguiente;
    }
    return result;
  }

  const brechasFinal = [];
  for (const b of brechas) {
    for (const r of restarPiezas(b, parosAtribuidos)) {
      // solo el evento "paro" es facturable (es el único tipo con campo pagado en la
      // especificación); una parada/detalle con el mismo motivo queda como informativa.
      if (r.fin > r.ini) brechasFinal.push({ ini: r.ini, fin: r.fin, motivo: b.motivo, nota: null, pagado: false });
    }
  }

  const paros = parosAtribuidos.concat(brechasFinal).sort((a, b) => a.ini - b.ini);

  return { spans: netos.sort((a, b) => a.ini - b.ini), paros, avisos, corriendo };
}

function intervalos(motor, eventos, config, hasta) {
  return spansDe(motor, eventos, config, hasta).spans;
}

function derivarMotor(motor, eventos, config, hasta) {
  const { spans, paros, avisos, corriendo } = spansDe(motor, eventos, config, hasta);

  const evs = eventos.filter(e => e.motor === motor.id && e.t <= hasta);
  const ajustes = evs.filter(e => e.tipo === 'ajuste' && typeof e.horas === 'number');
  const lecturas = evs.filter(e => e.tipo === 'lectura' && typeof e.horas === 'number');
  const mants = evs.filter(e => e.tipo === 'mantenimiento' && e.clase);

  const puntos = [];
  for (const s of spans) {
    puntos.push({ t: s.fin, tipo: 'spanFin', dur: (s.fin - s.ini) / MS_H });
  }
  for (const a of ajustes) puntos.push({ t: a.t, tipo: 'ajuste', horas: a.horas });
  for (const l of lecturas) puntos.push({ t: l.t, tipo: 'lectura', horas: l.horas });
  for (const m of mants) puntos.push({ t: m.t, tipo: 'mantenimiento', clase: m.clase });
  puntos.sort((a, b) => a.t - b.t);

  let acumulado = motor.baseHoras;
  const ref = {};
  for (const m of motor.mantenimientos || []) ref[m.clase] = typeof m.ref === 'number' ? m.ref : 0;

  const fechaRef = {};
  for (const m of motor.mantenimientos || []) fechaRef[m.clase] = typeof m.refFecha === 'number' ? m.refFecha : motor.baseDesde;

  for (const p of puntos) {
    if (p.tipo === 'spanFin') {
      acumulado += p.dur;
    } else if (p.tipo === 'ajuste') {
      acumulado += p.horas;
    } else if (p.tipo === 'lectura') {
      const delta = p.horas - acumulado;
      acumulado = p.horas;
      for (const clase in ref) ref[clase] += delta;
    } else if (p.tipo === 'mantenimiento') {
      if (!(p.clase in ref)) ref[p.clase] = 0;
      ref[p.clase] = acumulado;
      fechaRef[p.clase] = p.t;
    }
  }

  let horasPagadasExtra = 0;
  for (const p of paros) if (p.pagado) horasPagadasExtra += (p.fin - p.ini) / MS_H;

  const mantenimientos = (motor.mantenimientos || []).map(m => ({
    clase: m.clase,
    cada: m.cada,
    cadaDias: m.cadaDias,
    horasDesde: acumulado - (ref[m.clase] || 0),
    fechaRef: fechaRef[m.clase]
  }));

  return {
    horas: acumulado,
    horasPagadas: acumulado + horasPagadasExtra,
    mantenimientos,
    spans,
    paros,
    avisos,
    corriendo
  };
}

function sumaHoras(piezas, ps, pe) {
  let total = 0;
  for (const p of piezas) {
    const ini = Math.max(p.ini, ps), fin = Math.min(p.fin, pe);
    if (fin > ini) total += (fin - ini) / MS_H;
  }
  return total;
}

// ================= combustible / consumo =================

function combustibleDelMotor(motor, eventos, ps, pe) {
  return eventos
    .filter(e => e.motor === motor.id && e.tipo === 'combustible' && e.t >= ps && e.t < pe)
    .reduce((s, e) => s + (Number(e.cantidad) || 0), 0);
}

function consumoAviso(motor, eventos, config, hasta) {
  const dias = 30;
  const porDia = [];
  for (let i = dias; i >= 1; i--) {
    const p0 = partesLima(hasta - i * 24 * MS_H);
    const ini = limaAms(p0.y, p0.mo, p0.d, 0, 0, 0);
    const fin = ini + 24 * MS_H;
    if (fin > hasta) continue;
    const horas = sumaHoras(intervalos(motor, eventos, config, fin), ini, fin);
    const gal = combustibleDelMotor(motor, eventos, ini, fin);
    if (horas > 0.5) porDia.push(gal / horas);
  }
  if (porDia.length < 5) return null;
  const ordenado = porDia.slice().sort((a, b) => a - b);
  const mediana = ordenado[Math.floor(ordenado.length / 2)];
  const recientes = porDia.slice(-3);
  const promedioReciente = recientes.reduce((s, v) => s + v, 0) / recientes.length;
  if (mediana > 0 && promedioReciente > mediana * 1.12) {
    return {
      mediana, reciente: promedioReciente,
      mensaje: `Consumo subió ${(((promedioReciente / mediana) - 1) * 100).toFixed(0)}% sobre la mediana (${motor.nombre}): revisar filtro de combustible, inyectores, filtro de aire o impulsor forzando.`
    };
  }
  return null;
}

// ================= proyección de mantenimiento =================

function proyeccion(motor, eventos, config, estado, hasta) {
  const ventanaDias = 30;
  const desde = Math.max(motor.baseDesde, hasta - ventanaDias * 24 * MS_H);
  const horasVentana = sumaHoras(estado.spans, desde, hasta);
  const diasVentana = Math.max((hasta - desde) / MS_H / 24, 1 / 24);
  const promedioDiario = horasVentana / diasVentana;

  return estado.mantenimientos.map(m => {
    const horasFaltan = m.cada - m.horasDesde;
    let fechaHoras = null;
    if (promedioDiario > 0.01) fechaHoras = hasta + (Math.max(horasFaltan, 0) / promedioDiario) * 24 * MS_H;
    let fechaCalendario = null;
    if (m.cadaDias) fechaCalendario = m.fechaRef + m.cadaDias * 24 * MS_H;
    let fecha = null;
    if (fechaHoras && fechaCalendario) fecha = Math.min(fechaHoras, fechaCalendario);
    else fecha = fechaHoras || fechaCalendario;
    return { clase: m.clase, cada: m.cada, horasDesde: m.horasDesde, fecha, promedioDiario };
  }).filter(p => p.fecha !== null && (p.fecha - hasta) / MS_H / 24 <= 60);
}

// ================= persistencia =================

function datosPorDefecto() {
  return {
    schema: 'horometro/3',
    rev: 0,
    config: {
      maxSesionH: 24,
      compactarDias: 90,
      futuroMin: 10,
      zona: 'America/Lima',
      unidadComb: 'gal',
      semana: { dia: 0, hora: 12 },
      motivos: ['Falla', 'Mantenimiento', 'Bajada de motor', 'Sin demanda', 'Otro'],
      motivosPagados: ['Bajada de motor']
    },
    motores: [],
    eventos: []
  };
}

function leerDatos() {
  for (const ruta of [RUTA_DATOS, RUTA_BAK]) {
    try {
      const txt = fs.readFileSync(ruta, 'utf8');
      const datos = JSON.parse(txt);
      if (ruta === RUTA_BAK) console.error('Aviso: datos.json ausente o corrupto, se cargó datos.bak.json');
      if (!datos.config) datos.config = datosPorDefecto().config;
      if (!datos.motores) datos.motores = [];
      if (!datos.eventos) datos.eventos = [];
      return datos;
    } catch (e) { /* intentar la siguiente ruta */ }
  }
  return datosPorDefecto();
}

function guardarDatos(datos) {
  datos.rev = (datos.rev || 0) + 1;
  const txt = JSON.stringify(datos, null, 2);
  JSON.parse(txt); // valida que re-parsee antes de tocar disco
  if (fs.existsSync(RUTA_DATOS)) fs.copyFileSync(RUTA_DATOS, RUTA_BAK);
  fs.writeFileSync(RUTA_TMP, txt, 'utf8');
  fs.renameSync(RUTA_TMP, RUTA_DATOS);
}

function generarId() {
  return crypto.randomBytes(8).toString('hex').slice(0, 10);
}

function compactar(datos, ahora) {
  const corteObjetivo = ahora - datos.config.compactarDias * 24 * MS_H;

  // corte por motor: si el corte objetivo cae dentro de un tramo (arranque..parada o
  // sesión), se retrocede al inicio de ese tramo para no partirlo -- archivar el
  // arranque y dejar la parada huérfana (o viceversa) perdería horas reales.
  const cortesPorMotor = {};
  for (const motor of datos.motores) {
    let corteMotor = corteObjetivo;
    for (const tr of tramosCrudos(motor, datos.eventos)) {
      if (tr.ini < corteMotor && tr.fin > corteMotor) corteMotor = tr.ini;
    }
    cortesPorMotor[motor.id] = corteMotor > motor.baseDesde ? corteMotor : motor.baseDesde;
  }

  const viejos = datos.eventos.filter(e => {
    const c = cortesPorMotor[e.motor];
    return c !== undefined && e.t < c;
  });
  if (!viejos.length) return { movidos: 0 };

  for (const motor of datos.motores) {
    const corteMotor = cortesPorMotor[motor.id];
    if (corteMotor <= motor.baseDesde) continue;
    const derivado = derivarMotor(motor, datos.eventos, datos.config, corteMotor);
    motor.baseHoras = derivado.horas;
    motor.baseDesde = corteMotor;
    motor.mantenimientos = (motor.mantenimientos || []).map(m => {
      const est = derivado.mantenimientos.find(x => x.clase === m.clase);
      return {
        ...m,
        ref: derivado.horas - (est ? est.horasDesde : 0),
        refFecha: est ? est.fechaRef : corteMotor
      };
    });
  }

  if (!fs.existsSync(DIR_ARCHIVO)) fs.mkdirSync(DIR_ARCHIVO, { recursive: true });
  const nombre = `hasta-${fechaLima(corteObjetivo)}-${Date.now()}.json`;
  fs.writeFileSync(path.join(DIR_ARCHIVO, nombre), JSON.stringify(viejos, null, 2), 'utf8');

  const viejosSet = new Set(viejos);
  datos.eventos = datos.eventos.filter(e => !viejosSet.has(e));
  return { movidos: viejos.length, corte: corteObjetivo };
}

// ================= validación de eventos =================

function validarEvento(datos, body) {
  const motor = datos.motores.find(m => m.id === body.motor);
  if (!motor) throw new ErrorApi(400, 'motor desconocido');
  if (!body.tipo) throw new ErrorApi(400, 'falta tipo');

  const ahora = Date.now();
  const margen = datos.config.futuroMin * 60000;
  let t = body.t ? new Date(body.t).getTime() : ahora;
  if (isNaN(t)) throw new ErrorApi(400, 'fecha inválida');
  if (t > ahora + margen) throw new ErrorApi(400, 'fecha en el futuro');

  const evento = { motor: motor.id, tipo: body.tipo, t };

  if (!tiposConocidos().includes(body.tipo)) {
    for (const k of Object.keys(body)) {
      if (k === 'motor' || k === 'tipo' || k === 't') continue;
      evento[k] = body[k];
    }
    return evento;
  }

  switch (body.tipo) {
    case 'arranque':
      break;
    case 'parada':
    case 'detalle':
      if (body.motivo) evento.motivo = String(body.motivo);
      if (body.nota) evento.nota = String(body.nota);
      break;
    case 'sesion': {
      const i = new Date(body.i).getTime(), f = new Date(body.f).getTime();
      if (isNaN(i) || isNaN(f)) throw new ErrorApi(400, 'sesión requiere i y f válidos');
      if (f > ahora + margen) throw new ErrorApi(400, 'fecha en el futuro');
      evento.i = i; evento.f = f;
      if (body.nota) evento.nota = String(body.nota);
      break;
    }
    case 'paro': {
      const i = new Date(body.i).getTime(), f = new Date(body.f).getTime();
      if (isNaN(i) || isNaN(f)) throw new ErrorApi(400, 'paro requiere i y f válidos');
      if (f > ahora + margen) throw new ErrorApi(400, 'fecha en el futuro');
      evento.i = i; evento.f = f;
      if (body.motivo) evento.motivo = String(body.motivo);
      if (body.nota) evento.nota = String(body.nota);
      if (typeof body.pagado === 'boolean') evento.pagado = body.pagado;
      break;
    }
    case 'ajuste':
      if (typeof body.horas !== 'number' || !isFinite(body.horas)) throw new ErrorApi(400, 'ajuste requiere horas numéricas');
      evento.horas = body.horas;
      if (body.nota) evento.nota = String(body.nota);
      break;
    case 'lectura':
      if (typeof body.horas !== 'number' || !isFinite(body.horas) || body.horas < 0) throw new ErrorApi(400, 'lectura requiere horas numéricas');
      evento.horas = body.horas;
      if (body.nota) evento.nota = String(body.nota);
      break;
    case 'mantenimiento':
      if (!body.clase) throw new ErrorApi(400, 'mantenimiento requiere clase');
      evento.clase = String(body.clase);
      if (body.nota) evento.nota = String(body.nota);
      break;
    case 'combustible':
      if (typeof body.cantidad !== 'number' || !isFinite(body.cantidad) || body.cantidad < 0) throw new ErrorApi(400, 'combustible requiere cantidad numérica');
      evento.cantidad = body.cantidad;
      if (body.nota) evento.nota = String(body.nota);
      break;
    case 'nota':
      if (body.nota) evento.nota = String(body.nota);
      break;
  }
  return evento;
}

function manejarMotor(datos, body) {
  if (body.id) {
    const existe = datos.motores.find(m => m.id === body.id);
    if (!existe) throw new ErrorApi(404, 'motor no encontrado');
    if (body.nombre !== undefined) existe.nombre = String(body.nombre);
    if (body.etiqueta !== undefined) existe.etiqueta = String(body.etiqueta);
    if (body.activo !== undefined) existe.activo = !!body.activo;
    if (body.baseHoras !== undefined) existe.baseHoras = Number(body.baseHoras);
    if (body.baseDesde !== undefined) existe.baseDesde = new Date(body.baseDesde).getTime();
    if (body.mantenimientos !== undefined) existe.mantenimientos = body.mantenimientos;
    return existe;
  }
  if (!body.nombre) throw new ErrorApi(400, 'falta nombre');
  let id = generarId();
  let intentos = 0;
  while (datos.motores.some(m => m.id === id)) {
    if (++intentos > 5) throw new ErrorApi(409, 'no se pudo generar un id de motor único');
    id = generarId();
  }
  const motor = {
    id,
    nombre: String(body.nombre),
    etiqueta: body.etiqueta ? String(body.etiqueta) : '',
    activo: true,
    baseHoras: typeof body.baseHoras === 'number' ? body.baseHoras : 0,
    baseDesde: body.baseDesde ? new Date(body.baseDesde).getTime() : Date.now(),
    mantenimientos: Array.isArray(body.mantenimientos) ? body.mantenimientos : []
  };
  datos.motores.push(motor);
  return motor;
}

// ================= estado / reportes =================

function estadoGeneral(datos, hasta) {
  hasta = hasta || Date.now();
  const avisosGlobales = [];
  const motores = datos.motores.map(m => {
    const d = derivarMotor(m, datos.eventos, datos.config, hasta);
    let c = null;
    if (m.activo) {
      c = consumoAviso(m, datos.eventos, datos.config, hasta);
      if (c) avisosGlobales.push(c.mensaje);
      for (const a of d.avisos) avisosGlobales.push(a);
    }
    return {
      id: m.id, nombre: m.nombre, etiqueta: m.etiqueta, activo: m.activo,
      horas: round2(d.horas), horasPagadas: round2(d.horasPagadas),
      corriendo: d.corriendo,
      mantenimientos: d.mantenimientos.map(x => ({
        clase: x.clase, cada: x.cada, cadaDias: x.cadaDias,
        horasDesde: round2(x.horasDesde), horasFaltan: round2(x.cada - x.horasDesde)
      })),
      consumo: c
    };
  });
  return {
    generadoEn: hasta,
    motores,
    avisos: avisosGlobales,
    config: { motivos: datos.config.motivos, motivosPagados: datos.config.motivosPagados, unidadComb: datos.config.unidadComb }
  };
}

function round2(n) { return Math.round(n * 100) / 100; }

function reporteDia(datos, diaStr, hastaMax) {
  const p = parsearFechaDia(diaStr);
  if (!p) throw new ErrorApi(400, 'fecha inválida, use YYYY-MM-DD');
  const ps = limaAms(p.y, p.mo, p.d, 0, 0, 0);
  const pe = ps + 24 * MS_H;
  const hasta = Math.min(pe, hastaMax || Date.now());
  return construirReporte(datos, ps, pe, hasta);
}

function reporteSemana(datos, desdeStr, hastaMax) {
  const p = parsearFechaDia(desdeStr);
  if (!p) throw new ErrorApi(400, 'fecha inválida, use YYYY-MM-DD');
  const { dia, hora } = datos.config.semana;
  // retrocede hasta el "dia" de la semana operativa (0=domingo) que contiene o antecede a la fecha dada
  let cursor = p;
  const dowCursor = partesLima(limaAms(cursor.y, cursor.mo, cursor.d, 12, 0, 0)).dow;
  const retroceso = (dowCursor - dia + 7) % 7;
  cursor = sumarDias(cursor, -retroceso);
  const ps = limaAms(cursor.y, cursor.mo, cursor.d, hora, 0, 0);
  const pe = ps + 7 * 24 * MS_H;
  const ahora = hastaMax || Date.now();
  const hasta = Math.min(pe, ahora);

  const semana = construirReporte(datos, ps, pe, hasta);
  semana.dias = [];
  for (let i = 0; i < 7; i++) {
    const di = ps + i * 24 * MS_H;
    const df = di + 24 * MS_H;
    const futuro = di >= ahora;
    const fila = construirReporte(datos, di, df, Math.min(df, ahora));
    fila.futuro = futuro;
    fila.etiquetaFila = `${fechaLima(di)} ${horaLima(di)} – ${fechaLima(df)} ${horaLima(df)}`;
    semana.dias.push(fila);
  }
  return semana;
}

function construirReporte(datos, ps, pe, hasta) {
  const avisos = [];
  const motores = datos.motores.map(m => {
    const est = derivarMotor(m, datos.eventos, datos.config, hasta);
    for (const a of est.avisos) avisos.push(a);

    const inicioRegistro = Math.max(ps, m.baseDesde);
    const horas = round2(sumaHoras(est.spans, ps, pe));

    const porMotivo = {};
    let sinMotivo = 0;
    for (const par of est.paros) {
      const ini = Math.max(par.ini, ps), fin = Math.min(par.fin, pe);
      if (fin <= ini) continue;
      const h = (fin - ini) / MS_H;
      if (par.motivo) porMotivo[par.motivo] = (porMotivo[par.motivo] || 0) + h;
      else sinMotivo += h;
    }
    let horasPagadasExtra = 0;
    for (const par of est.paros) {
      if (!par.pagado) continue;
      const ini = Math.max(par.ini, ps), fin = Math.min(par.fin, pe);
      if (fin > ini) horasPagadasExtra += (fin - ini) / MS_H;
    }

    const registrado = Math.max(0, (Math.min(pe, hasta) - inicioRegistro) / MS_H);
    const horasParadas = round2(Math.max(0, registrado - horas));

    const eventosPeriodo = datos.eventos
      .filter(e => e.motor === m.id && e.t >= ps && e.t < pe)
      .filter(e => ['ajuste', 'lectura', 'mantenimiento', 'combustible', 'nota'].includes(e.tipo))
      .sort((a, b) => a.t - b.t);

    const proy = proyeccion(m, datos.eventos, datos.config, est, hasta);

    return {
      id: m.id, nombre: m.nombre, etiqueta: m.etiqueta, activo: m.activo,
      horas, horasPagadas: round2(horas + horasPagadasExtra), horasParadas,
      porMotivo: Object.entries(porMotivo).map(([motivo, h]) => ({ motivo, horas: round2(h) })),
      sinMotivo: round2(sinMotivo),
      combustible: round2(combustibleDelMotor(m, datos.eventos, ps, pe)),
      registrado: pe <= m.baseDesde ? false : true,
      mantenimientos: est.mantenimientos.map(x => ({
        clase: x.clase, cada: x.cada, cadaDias: x.cadaDias,
        horasDesde: round2(x.horasDesde)
      })),
      proyeccion: proy.map(x => ({ clase: x.clase, fecha: x.fecha, diasRestantes: round2((x.fecha - hasta) / MS_H / 24) })),
      eventos: eventosPeriodo,
      corriendo: est.corriendo
    };
  });
  return { ps, pe, hasta, motores, avisos };
}

// ================= HTML =================

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const CSS_REPORTE = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; background: #f4f4f5; color: #18181b; }
  h1 { font-size: 1.3rem; margin: 0 0 4px; }
  h2 { font-size: 1.05rem; margin: 20px 0 8px; }
  .sub { color: #52525b; font-size: .85rem; margin-bottom: 16px; }
  .nav { display: flex; gap: 8px; align-items: center; margin-bottom: 16px; flex-wrap: wrap; }
  .nav a, .nav button, .nav input { font-size: .9rem; padding: 6px 10px; border-radius: 6px; border: 1px solid #d4d4d8; background: #fff; color: #18181b; text-decoration: none; cursor: pointer; }
  .secciones { display: flex; gap: 14px; flex-wrap: wrap; margin-bottom: 16px; font-size: .85rem; }
  table { border-collapse: collapse; width: 100%; margin-bottom: 10px; background: #fff; }
  th, td { border: 1px solid #d4d4d8; padding: 6px 8px; font-size: .85rem; text-align: left; }
  th { background: #e4e4e7; }
  .motor { background: #fff; border: 1px solid #d4d4d8; border-radius: 8px; padding: 12px; margin-bottom: 14px; }
  .motor h3 { margin: 0 0 8px; font-size: 1rem; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .avisos { background: #fef3c7; border: 1px solid #fbbf24; border-radius: 8px; padding: 10px 12px; margin-bottom: 16px; font-size: .85rem; }
  .avisos ul { margin: 4px 0 0; padding-left: 18px; }
  .futuro { opacity: .55; }
  .obs { background: #fff; border: 1px dashed #a1a1aa; border-radius: 8px; padding: 10px; min-height: 60px; font-size: .85rem; }
  @media print {
    body { background: #fff; padding: 0; }
    .no-imprimir { display: none !important; }
    .futuro { display: none !important; }
    .motor { break-inside: avoid; }
  }
`;

function botonesSeccion(ids) {
  return `<div class="secciones no-imprimir">` + ids.map(([id, etiqueta]) =>
    `<label><input type="checkbox" checked data-seccion="${id}" onchange="document.getElementById('${id}').style.display=this.checked?'':'none'"> ${esc(etiqueta)}</label>`
  ).join(' ') + `</div>`;
}

function filaMotor(m) {
  const motivos = m.porMotivo.map(x => `${esc(x.motivo)}: ${x.horas} h`).concat(
    m.sinMotivo > 0 ? [`Sin motivo: ${m.sinMotivo} h`] : []
  ).join(', ') || '—';
  const mant = m.mantenimientos.map(x => {
    const falta = round2(x.cada - x.horasDesde);
    const alerta = falta <= 0 ? ' style="color:#b91c1c;font-weight:600"' : (falta <= 20 ? ' style="color:#b45309;font-weight:600"' : '');
    return `<div${alerta}>${esc(x.clase)}: ${round2(x.horasDesde)} / ${x.cada} h${falta <= 0 ? ' — VENCIDO' : ''}</div>`;
  }).join('') || '—';
  const proy = m.proyeccion.map(x => `<div>${esc(x.clase)}: cae ~${fechaLima(x.fecha)} (${x.diasRestantes} d)</div>`).join('') || '';
  const eventos = m.eventos.map(e => `<div>${horaLima(e.t)} · ${esc(e.tipo)}${e.clase ? ' ' + esc(e.clase) : ''}${typeof e.horas === 'number' ? ' ' + e.horas + ' h' : ''}${typeof e.cantidad === 'number' ? ' ' + e.cantidad : ''}${e.nota ? ' — ' + esc(e.nota) : ''}</div>`).join('') || '';

  return `<div class="motor">
    <h3>${esc(m.nombre)}${m.etiqueta ? ' — ' + esc(m.etiqueta) : ''}${m.corriendo ? ' 🟢' : ''}</h3>
    <table>
      <tr><th>Horas de motor</th><td class="num">${m.horas}</td>
          <th>Horas facturables</th><td class="num">${m.horasPagadas}</td>
          <th>Combustible</th><td class="num">${m.combustible} ${esc(m.unidadComb || '')}</td></tr>
    </table>
    <div><b>Paros:</b> ${motivos}</div>
    <div style="margin-top:6px"><b>Mantenimiento:</b> ${mant}</div>
    ${proy ? `<div style="margin-top:6px"><b>A este ritmo cae:</b> ${proy}</div>` : ''}
    ${eventos ? `<div style="margin-top:6px;font-size:.8rem;color:#52525b"><b>Eventos:</b> ${eventos}</div>` : ''}
  </div>`;
}

function paginaReporteDia(datos, diaStr) {
  const p = parsearFechaDia(diaStr);
  const rep = reporteDia(datos, diaStr);
  const anterior = fechaLima(limaAms(p.y, p.mo, p.d, 0, 0, 0) - 24 * MS_H);
  const siguiente = fechaLima(limaAms(p.y, p.mo, p.d, 0, 0, 0) + 24 * MS_H);
  const avisos = rep.avisos.length ? `<div class="avisos"><b>Avisos</b><ul>${rep.avisos.map(a => `<li>${esc(a)}</li>`).join('')}</ul></div>` : '';

  return `<!doctype html><html lang="es"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Reporte diario — ${diaStr}</title><style>${CSS_REPORTE}</style></head><body>
  <h1>Reporte diario</h1>
  <div class="sub">${diaStr} (00:00 – 24:00, hora de Lima)</div>
  <div class="nav no-imprimir">
    <a href="/reporte?dia=${anterior}">◀ anterior</a>
    <input type="date" value="${diaStr}" onchange="location.href='/reporte?dia='+this.value">
    <a href="/reporte?dia=${siguiente}">siguiente ▶</a>
    <button onclick="window.print()">Imprimir</button>
  </div>
  ${botonesSeccion([['sec-avisos', 'Avisos'], ['sec-motores', 'Motores'], ['sec-obs', 'Observaciones']])}
  <div id="sec-avisos">${avisos}</div>
  <div id="sec-motores">${rep.motores.filter(m => m.activo).map(filaMotor).join('')}</div>
  <div id="sec-obs" class="no-imprimir"><h2>Observaciones</h2><div class="obs" contenteditable="true" placeholder="Notas para esta impresión"></div></div>
  </body></html>`;
}

function paginaReporteSemana(datos, desdeStr) {
  const rep = reporteSemana(datos, desdeStr);
  const desdeSnap = fechaLima(rep.ps); // domingo real de la semana operativa, no el string crudo recibido
  const anterior = fechaLima(rep.ps - 7 * 24 * MS_H);
  const siguiente = fechaLima(rep.ps + 7 * 24 * MS_H);
  const avisos = rep.avisos.length ? `<div class="avisos"><b>Avisos</b><ul>${[...new Set(rep.avisos)].map(a => `<li>${esc(a)}</li>`).join('')}</ul></div>` : '';

  const motoresActivos = datos.motores.filter(m => m.activo);
  const filasPorMotor = motoresActivos.map(m => {
    const filas = rep.dias.map(d => {
      const mm = d.motores.find(x => x.id === m.id);
      return `<tr class="${d.futuro ? 'futuro' : ''}"><td>${esc(d.etiquetaFila)}</td><td class="num">${mm.horas}</td><td class="num">${mm.horasPagadas}</td><td class="num">${mm.horasParadas}</td></tr>`;
    }).join('');
    const totalHoras = round2(rep.dias.reduce((s, d) => s + d.motores.find(x => x.id === m.id).horas, 0));
    const totalPagadas = round2(rep.dias.reduce((s, d) => s + d.motores.find(x => x.id === m.id).horasPagadas, 0));
    return `<div class="motor"><h3>${esc(m.nombre)}${m.etiqueta ? ' — ' + esc(m.etiqueta) : ''}</h3>
      <table><tr><th>Periodo</th><th>Motor (h)</th><th>Facturable (h)</th><th>Parado (h)</th></tr>${filas}
      <tr><th>Total semana</th><td class="num"><b>${totalHoras}</b></td><td class="num"><b>${totalPagadas}</b></td><td></td></tr></table>
      ${filaMotor(rep.motores.find(x => x.id === m.id))}
    </div>`;
  }).join('');

  return `<!doctype html><html lang="es"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Reporte semanal — ${desdeSnap}</title><style>${CSS_REPORTE}</style></head><body>
  <h1>Reporte semanal</h1>
  <div class="sub">${fechaLima(rep.ps)} ${horaLima(rep.ps)} – ${fechaLima(rep.pe)} ${horaLima(rep.pe)}</div>
  <div class="nav no-imprimir">
    <a href="/semana?desde=${anterior}">◀ anterior</a>
    <input type="date" value="${desdeSnap}" onchange="location.href='/semana?desde='+this.value">
    <a href="/semana?desde=${siguiente}">siguiente ▶</a>
    <button onclick="window.print()">Imprimir</button>
  </div>
  ${botonesSeccion([['sec-avisos', 'Avisos'], ['sec-motores', 'Motores'], ['sec-obs', 'Observaciones']])}
  <div id="sec-avisos">${avisos}</div>
  <div id="sec-motores">${filasPorMotor}</div>
  <div id="sec-obs" class="no-imprimir"><h2>Observaciones</h2><div class="obs" contenteditable="true" placeholder="Notas para esta impresión"></div></div>
  </body></html>`;
}

// ================= HTTP =================

function leerCuerpo(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const partes = [];
    req.on('data', chunk => {
      total += chunk.length;
      if (total > 1024 * 1024) { reject(new ErrorApi(413, 'cuerpo demasiado grande')); req.destroy(); return; }
      partes.push(chunk);
    });
    req.on('end', () => {
      const txt = Buffer.concat(partes).toString('utf8');
      if (!txt) return resolve({});
      try { resolve(JSON.parse(txt)); } catch (e) { reject(new ErrorApi(400, 'JSON inválido')); }
    });
    req.on('error', reject);
  });
}

function enviarJson(res, codigo, obj) {
  const txt = JSON.stringify(obj);
  res.writeHead(codigo, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(txt) });
  res.end(txt);
}

function enviarHtml(res, codigo, html) {
  res.writeHead(codigo, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
  res.end(html);
}

async function manejarPeticion(req, res, datos, guardar) {
  const url = new URL(req.url, 'http://localhost');
  const ruta = url.pathname;

  try {
    if (ruta === '/' && req.method === 'GET') {
      const html = fs.readFileSync(RUTA_INDEX, 'utf8');
      return enviarHtml(res, 200, html);
    }

    if (ruta === '/api/estado' && req.method === 'GET') {
      return enviarJson(res, 200, estadoGeneral(datos, Date.now()));
    }

    if (ruta === '/api/crudo' && req.method === 'GET') {
      return enviarJson(res, 200, datos);
    }

    if (ruta === '/api/evento' && req.method === 'POST') {
      const body = await leerCuerpo(req);
      const evento = validarEvento(datos, body);
      datos.eventos.push(evento);
      guardar();
      return enviarJson(res, 200, { ok: true, evento });
    }

    if (ruta === '/api/motor' && req.method === 'POST') {
      const body = await leerCuerpo(req);
      const motor = manejarMotor(datos, body);
      guardar();
      return enviarJson(res, 200, { ok: true, motor });
    }

    if (ruta === '/api/reporte' && req.method === 'GET') {
      const dia = url.searchParams.get('dia') || fechaLima(Date.now());
      return enviarJson(res, 200, reporteDia(datos, dia));
    }

    if (ruta === '/api/semana' && req.method === 'GET') {
      const desde = url.searchParams.get('desde') || fechaLima(Date.now());
      return enviarJson(res, 200, reporteSemana(datos, desde));
    }

    if (ruta === '/reporte' && req.method === 'GET') {
      const dia = url.searchParams.get('dia') || fechaLima(Date.now());
      return enviarHtml(res, 200, paginaReporteDia(datos, dia));
    }

    if (ruta === '/semana' && req.method === 'GET') {
      const desde = url.searchParams.get('desde') || fechaLima(Date.now());
      return enviarHtml(res, 200, paginaReporteSemana(datos, desde));
    }

    if (ruta === '/api/reiniciar' && req.method === 'POST') {
      const body = await leerCuerpo(req);
      const motor = datos.motores.find(m => m.id === body.motor);
      if (!motor) throw new ErrorApi(400, 'motor desconocido');
      const est = derivarMotor(motor, datos.eventos, datos.config, Date.now());
      const evento = { motor: motor.id, tipo: 'lectura', t: Date.now(), horas: 0, nota: `Reinicio manual (marcaba ${round2(est.horas)} h)` };
      datos.eventos.push(evento);
      guardar();
      return enviarJson(res, 200, { ok: true, evento });
    }

    if (ruta === '/api/compactar' && req.method === 'POST') {
      const r = compactar(datos, Date.now());
      guardar();
      return enviarJson(res, 200, { ok: true, ...r });
    }

    enviarJson(res, 404, { error: 'no encontrado' });
  } catch (e) {
    if (e instanceof ErrorApi) return enviarJson(res, e.codigo, { error: e.message });
    console.error(e);
    enviarJson(res, 500, { error: 'error interno' });
  }
}

// ================= CLI / arranque =================

function imprimirEstadoConsola(datos) {
  const est = estadoGeneral(datos, Date.now());
  for (const m of est.motores) {
    console.log(`${m.nombre}${m.etiqueta ? ' (' + m.etiqueta + ')' : ''}: ${m.horas} h motor, ${m.horasPagadas} h facturable ${m.corriendo ? '[corriendo]' : '[parado]'}`);
    for (const mm of m.mantenimientos) {
      console.log(`  ${mm.clase}: ${mm.horasDesde} / ${mm.cada} h (faltan ${mm.horasFaltan})`);
    }
  }
  if (est.avisos.length) {
    console.log('\nAvisos:');
    for (const a of est.avisos) console.log(`  - ${a}`);
  }
}

function reidentificar(datos) {
  const idsMotores = new Set(datos.motores.map(m => m.id));
  const huerfanos = {};
  for (const e of datos.eventos) {
    if (!idsMotores.has(e.motor)) {
      if (!huerfanos[e.motor]) huerfanos[e.motor] = { n: 0, primero: e.t, ultimo: e.t };
      huerfanos[e.motor].n++;
      huerfanos[e.motor].primero = Math.min(huerfanos[e.motor].primero, e.t);
      huerfanos[e.motor].ultimo = Math.max(huerfanos[e.motor].ultimo, e.t);
    }
  }
  const claves = Object.keys(huerfanos);
  if (!claves.length) {
    console.log('Sin eventos huérfanos: todos los ids de motor en eventos existen en datos.motores.');
    return;
  }
  console.log('Eventos con id de motor que ya no existe en datos.motores:');
  for (const id of claves) {
    const h = huerfanos[id];
    console.log(`  ${id}: ${h.n} eventos, ${fechaHoraLima(h.primero)} – ${fechaHoraLima(h.ultimo)}`);
  }
  console.log('\nEsto es solo diagnóstico; no se modificó nada. Edite datos.json a mano si corresponde re-vincularlos.');
}

function main() {
  const args = process.argv.slice(2);
  const datos = leerDatos();
  const guardar = () => guardarDatos(datos);

  if (args.includes('--estado')) return imprimirEstadoConsola(datos);
  if (args.includes('--compactar')) {
    const r = compactar(datos, Date.now());
    guardar();
    console.log(r.movidos ? `Se archivaron ${r.movidos} eventos anteriores a ${fechaLima(r.corte)}.` : 'Nada que compactar todavía.');
    return;
  }
  if (args.includes('--reidentificar')) return reidentificar(datos);

  if (!fs.existsSync(RUTA_DATOS)) guardarDatos(datos);

  const server = http.createServer((req, res) => manejarPeticion(req, res, datos, guardar));
  server.listen(PUERTO, '0.0.0.0', () => {
    console.log(`Horómetro escuchando en http://0.0.0.0:${PUERTO}`);
  });
}

if (require.main === module) main();

module.exports = { spansDe, derivarMotor, intervalos, reporteDia, reporteSemana, estadoGeneral, datosPorDefecto, compactar, MS_H, limaAms, fechaLima };
