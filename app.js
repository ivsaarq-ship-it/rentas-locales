"use strict";
// Rentas Sandra — todo vive en el celular (IndexedDB). Sin servidor.

/* ================= Base de datos ================= */
const DB_NOMBRE = "rentas-sandra";
let db, E; // E = estado completo

function abrirDB() {
  return new Promise((ok, mal) => {
    const r = indexedDB.open(DB_NOMBRE, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("estado");
      r.result.createObjectStore("fotos");
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => mal(r.error);
  });
}
function tx(store, modo, fn) {
  return new Promise((ok, mal) => {
    const t = db.transaction(store, modo);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => ok(req && req.result);
    t.onerror = () => mal(t.error);
  });
}
// Cada cambio queda con fecha; si Drive está conectado se sube solo unos segundos después.
const guardarLocal = () => tx("estado", "readwrite", s => s.put(E, "principal"));
async function guardar() {
  E.guardadoEn = new Date().toISOString();
  await guardarLocal();
  programarSync();
}
const leerFotoLocal = id => tx("fotos", "readonly", s => s.get(id));
// Si la foto se tomó en otro aparato, se baja de Drive la primera vez que se ve.
async function leerFoto(id) {
  const b = await leerFotoLocal(id);
  if (b || !drive.token) return b;
  try {
    const fid = (E.driveFotos || {})[id];
    if (!fid) return undefined;
    const r = await driveFetch(`https://www.googleapis.com/drive/v3/files/${fid}?alt=media`);
    const blob = await r.blob();
    await ponerFoto(id, blob);
    return blob;
  } catch (e) { return undefined; }
}
const ponerFoto = (id, blob) => tx("fotos", "readwrite", s => s.put(blob, id));
const borrarFoto = id => tx("fotos", "readwrite", s => s.delete(id));

function estadoInicial() {
  return {
    version: 1,
    ajustes: { ...AJUSTES_INICIALES, plantillaContrato: PLANTILLA_CONTRATO, plantillaPagare: PLANTILLA_PAGARE, textoRequisitos: TEXTO_REQUISITOS,
      municipios: structuredClone(MUNICIPIOS_INICIALES), inePropietaria: [] },
    plazas: PLAZAS_INICIALES.map(p => ({ ...p, predial: "" })),
    locales: LOCALES_INICIALES.map(([plazaId, numero, nivel, giro, estado], i) => ({
      id: "L" + (i + 1), plazaId, numero, nivel, giro, estado,
      licencia: "No", licenciaVence: "", luz: "", notas: "", fotosEntrega: [], fotosRecepcion: [], fotosLicencia: [],
    })),
    contratos: [], pagos: [], gastos: [], reparaciones: [],
    ultimoRespaldo: "",
    cierres: {},
    gastosPersonales: [], avisos: [], historico: {},
    deudaSandy: [], entregas: {}, obligaciones: [],
  };
}

// Completa datos que no existían en versiones anteriores de la app.
function migrar(e) {
  const a = e.ajustes;
  // Fuera López Mateos de todos lados (Sandra, 9 dic 2026). Los gastos ya anotados se quedan, sin plaza.
  if (!e.sinLopezMateos) {
    const ls = new Set((e.locales || []).filter(l => l.plazaId === "LMT").map(l => l.id));
    const cs = new Set((e.contratos || []).filter(c => ls.has(c.localId)).map(c => c.id));
    e.plazas = (e.plazas || []).filter(p => p.id !== "LMT");
    e.locales = (e.locales || []).filter(l => !ls.has(l.id));
    e.contratos = (e.contratos || []).filter(c => !cs.has(c.id));
    e.pagos = (e.pagos || []).filter(x => !cs.has(x.contratoId));
    e.obligaciones = (e.obligaciones || []).filter(o => o.plazaId !== "LMT" && !ls.has(o.localId));
    for (const g of e.gastos || []) if (g.plazaId === "LMT") g.plazaId = "";
    e.sinLopezMateos = true;
  }
  if (!a.municipios) a.municipios = structuredClone(MUNICIPIOS_INICIALES);
  if (!a.inePropietaria) a.inePropietaria = [];
  if (!a.docsLicencia || a.docsLicencia === DOCS_LICENCIA_ANTERIOR) a.docsLicencia = DOCS_LICENCIA_TEXTO;
  for (const p of e.plazas) if (p.municipio === undefined) p.municipio = (PLAZAS_INICIALES.find(x => x.id === p.id) || {}).municipio || "";
  for (const l of e.locales) if (!l.fotosLicencia) l.fotosLicencia = [];
  if (!e.driveFotos) e.driveFotos = {};
  if (!e.cierres) e.cierres = {};
  // Quita «Al firmar» del mensaje de requisitos, también en celulares que ya lo tenían guardado.
  if (a.textoRequisitos && a.textoRequisitos.includes(TEXTO_REQUISITOS_ANTERIOR_FIRMAR)) a.textoRequisitos = a.textoRequisitos.replace(TEXTO_REQUISITOS_ANTERIOR_FIRMAR, "");
  if (!e.gastosPersonales) e.gastosPersonales = [];
  if (!e.notasCierre) e.notasCierre = [];
  if (!e.prestamos) e.prestamos = [];
  if (!e.categorias) e.categorias = {};
  if (!e.recordados) e.recordados = {};
  if (!Array.isArray(e.misEmojis)) e.misEmojis = [];
  if (!e.alertasHechas) e.alertasHechas = {};
  // v23 (28 nov 2026): Deuda Sandy, entregas del reporte, trámites de los inmuebles y datos que se piden en cada inmueble.
  if (!Array.isArray(e.deudaSandy)) e.deudaSandy = [];
  if (!e.entregas) e.entregas = {};
  if (!Array.isArray(e.obligaciones)) e.obligaciones = [];
  if (!Array.isArray(e.camposActivo)) e.camposActivo = structuredClone(CAMPOS_ACTIVO_BASE);
  // Sergio, 27 nov 2026: «en diciembre … empieza a cobrarle a todos los inquilinos». Lo de antes quedó en el Excel.
  if (!a.cobroDic26) {
    for (const c of e.contratos) {
      const desde = c.cobrarDesde || (c.inicio || "").slice(0, 7);
      if (!c.terminado && desde && desde < "2026-12" && !e.pagos.some(p => p.contratoId === c.id && p.mes < "2026-12")) c.cobrarDesde = "2026-12";
    }
    a.cobroDic26 = true;
  }
  // Sandra, 29 nov 2026: «que les cobre a todos desde Nov … para detectar errores este mes con mi app y con el cierre de mes». Lo de antes de noviembre queda en el Excel.
  if (!a.cobroNov26) {
    // Solo adelanta los que empezaban en diciembre; los que ya cobraban antes se quedan igual para que sigan saliendo sus deudas (Sergio, 29 nov 2026: «que sí sigan saliendo las deudas en la app»).
    for (const c of e.contratos) if (!c.terminado && (c.inicio || "").slice(0, 7) <= "2026-11" && (c.cobrarDesde || "") > "2026-11") c.cobrarDesde = "2026-11";
    a.cobroNov26 = true;
  }
  if (!e.avisos) e.avisos = [];
  if (!e.historico) e.historico = {};
  // Decisiones de Sergio, 31 oct 2026: todo como dicen los contratos firmados.
  if (a.recargoPct === undefined) { a.recargoPct = 0; delete a.recargo; }
  // Sergio, 27 nov 2026: el recargo nunca se cobra; la app no lo suma (el contrato sigue diciendo 10 %).
  if (!a.sinRecargo) { a.recargoPct = 0; a.sinRecargo = true; }
  // Sin intereses en pagarés (no se cobran) y préstamos = deudas de Sandra (Sergio, 27 nov 2026).
  if (!a.pagares11) { a.interesPagare = ""; a.pagares11 = true; }
  // Sergio, 27 nov 2026: «En los pagarés el interés es del 5%».
  if (!a.interes5) { a.interesPagare = "5"; a.interes5 = true; }
  if (a.respuestaRenovacion === undefined) a.respuestaRenovacion = 30;
  if (a.arrendador === "Sandra Velasco") a.arrendador = "Sandra Velasco Soto";
  if (a.propietarias === undefined) a.propietarias = a.arrendador + " | ";
  if (!a.plantillaContrato || a.plantillaContrato.startsWith(INICIO_PLANTILLA_PROVISIONAL)) a.plantillaContrato = PLANTILLA_CONTRATO;
  // Contratos nuevos hechos antes de saber quién firma: se corrige la propietaria una vez.
  if (!e.duenasOk) {
    for (const c of e.contratos || []) if (c.formato === "notario") c.propietaria = ((e.locales || []).find(l => l.id === c.localId) || {}).plazaId === "TES" ? a.arrendador : "Alicia Soto Trujillo";
    for (const k of ["bancoTitular", "banco", "bancoCuenta", "bancoClabe"]) delete a[k];
    e.duenasOk = true;
  }
  // Renovaciones hechas con 2 meses de depósito (v55 y v56): vuelve el depósito del contrato inicial.
  if (!e.depRenovOk) {
    for (const c of e.contratos || []) if (c.formato === "notario" && !c.renovacion && (e.contratos || []).some(x => x !== c && x.terminado && x.localId === c.localId && x.inquilino.nombre === c.inquilino.nombre)) { c.renovacion = true; c.deposito = c.depositoRecibido || c.deposito; }
    e.depRenovOk = true;
  }
  // «Fiador» pasa a «obligado solidario» también en los textos ya guardados en el aparato (Sandra, 8 dic 2026). En los pagarés sigue «aval».
  if (!e.sinFiador) {
    const cambia = t => String(t || "").replace(/LA PARTE FIADORA/g, "LA PARTE OBLIGADA SOLIDARIA").replace(/Fiador solidario/g, "Obligado solidario").replace(/fiador solidario/g, "obligado solidario")
      .replace(/(^|[^{A-Za-z_])FIADOR(?![A-Za-z_}])/g, "$1OBLIGADO SOLIDARIO").replace(/\bFiador\b/g, "Obligado solidario").replace(/\bfiador\b/g, "obligado solidario");
    if (a.plantillaContrato) a.plantillaContrato = cambia(a.plantillaContrato);
    if (a.textoRequisitos) a.textoRequisitos = cambia(a.textoRequisitos);
    e.sinFiador = true;
  }
  const ren = { CRE: { "158-B": "159-B" }, STM: { "6102-A": "6102-B" } };
  for (const l of e.locales) if (ren[l.plazaId] && ren[l.plazaId][l.numero]) l.numero = ren[l.plazaId][l.numero];
  return e;
}

/* ================= Utilidades ================= */
const $ = s => document.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pesos = n => "$" + Math.round(Number(n) || 0).toLocaleString("es-MX");
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

// Fechas como texto "AAAA-MM-DD" para no pelear con husos horarios.
const hoyISO = () => { const d = new Date(); return iso(d); };
const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const aFecha = s => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const mesActual = () => hoyISO().slice(0, 7);
const sumarMeses = (mes, n) => { const [y, m] = mes.split("-").map(Number); const d = new Date(y, m - 1 + n, 1); return iso(d).slice(0, 7); };
const nombreMes = mes => { const [y, m] = mes.split("-").map(Number); return MESES[m - 1] + " " + y; };
const fechaBonita = s => { if (!s) return ""; const d = aFecha(s); return d.getDate() + " " + MESES[d.getMonth()].slice(0, 3) + " " + d.getFullYear(); };
const fechaLarga = s => { const d = aFecha(s); return d.getDate() + " de " + MESES[d.getMonth()] + " de " + d.getFullYear(); };
const diasEntre = (a, b) => Math.round((aFecha(b) - aFecha(a)) / 86400000);
function sumarDias(s, n) { const d = aFecha(s); d.setDate(d.getDate() + n); return iso(d); }
function finContrato(inicio, meses) {
  const d = aFecha(inicio); d.setMonth(d.getMonth() + Number(meses)); d.setDate(d.getDate() - 1); return iso(d);
}
// Fin del contrato: la fecha que dice el contrato firmado; si no la tiene, se calcula con la duración.
const finC = c => c.fin || finContrato(c.inicio, c.meses);

// Días festivos oficiales (Ley Federal del Trabajo, art. 74).
const festivosCache = {};
function festivos(y) {
  if (festivosCache[y]) return festivosCache[y];
  const lunes = (m, n) => { const d = new Date(y, m, 1); d.setDate(1 + ((8 - d.getDay()) % 7) + 7 * (n - 1)); return iso(d); };
  const f = new Set([`${y}-01-01`, lunes(1, 1), lunes(2, 3), `${y}-05-01`, `${y}-09-16`, lunes(10, 3), `${y}-12-25`]);
  if ((y - 2024) % 6 === 0) f.add(`${y}-10-01`);
  return (festivosCache[y] = f);
}
function sumarHabiles(s, n) {
  let d = aFecha(s);
  while (n > 0) {
    d.setDate(d.getDate() + 1);
    const dia = d.getDay();
    if (dia !== 0 && dia !== 6 && !festivos(d.getFullYear()).has(iso(d))) n--;
  }
  return iso(d);
}

// Cantidad con letra para contratos y pagarés.
function letras(n) {
  n = Math.round(Number(n) || 0);
  const U = ["", "un", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once", "doce", "trece", "catorce", "quince",
    "dieciséis", "diecisiete", "dieciocho", "diecinueve", "veinte", "veintiún", "veintidós", "veintitrés", "veinticuatro", "veinticinco",
    "veintiséis", "veintisiete", "veintiocho", "veintinueve"];
  const D = ["", "", "", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"];
  const C = ["", "ciento", "doscientos", "trescientos", "cuatrocientos", "quinientos", "seiscientos", "setecientos", "ochocientos", "novecientos"];
  const cien = x => {
    if (x === 100) return "cien";
    const c = Math.floor(x / 100), r = x % 100;
    let t = C[c];
    if (r) t += (t ? " " : "") + (r < 30 ? U[r] : D[Math.floor(r / 10)] + (r % 10 ? " y " + U[r % 10] : ""));
    return t;
  };
  if (n === 0) return "cero pesos 00/100 M.N.";
  const mill = Math.floor(n / 1e6), miles = Math.floor((n % 1e6) / 1000), resto = n % 1000;
  const p = [];
  if (mill) p.push(mill === 1 ? "un millón" : cien(mill) + " millones");
  if (miles) p.push(miles === 1 ? "mil" : cien(miles) + " mil");
  if (resto) p.push(cien(resto));
  let t = p.join(" ");
  if (mill && !miles && !resto) t += " de";
  t = t.charAt(0).toUpperCase() + t.slice(1);
  return t + (n === 1 ? " peso" : " pesos") + " 00/100 M.N.";
}

/* ================= Íconos ================= */
const ICONOS = {
  alerta: '<path d="M12 7v6M12 17h.01"/>', doc: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/>',
  cal: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>', luz: '<path d="M13 2L5 14h6l-1 8 8-12h-6l1-8z"/>',
  foto: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>', buscar: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
  wa: '<path d="M4 20l1.5-4A8 8 0 1 1 9 19z"/>', pdf: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/>', mas: '<path d="M12 5v14M5 12h14"/>',
  gasto: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>', banco: '<path d="M3 10l9-6 9 6M5 10v8M10 10v8M14 10v8M19 10v8M3 20h18"/>',
  respaldo: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>', plaza: '<path d="M3 9l2-5h14l2 5M3 9v11h18V9M3 9h18M9 20v-6h6v6"/>',
  ajustes: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>',
  reparar: '<path d="M14 7l3-3 3 3-3 3M17 4l-9 9M5 16l3 3-3 2-2-2z"/>', flecha: '<path d="M9 6l6 6-6 6"/>', pago: '<rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/>',
};
const ic = n => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONOS[n]}</svg>`;

/* ================= Lógica del negocio ================= */
const plaza = id => E.plazas.find(p => p.id === id) || { nombre: "", direccion: "" };
const local = id => E.locales.find(l => l.id === id);
const contratoActivo = localId => E.contratos.find(c => c.localId === localId && !c.terminado);
const nombreLocal = l => `${plaza(l.plazaId).nombre} ${l.numero}`;

// Cargo de un mes para un contrato: fecha de pago, límite con gracia, lo pagado y el estado.
function fechaCargo(c, mes) {
  const [y, m] = mes.split("-").map(Number);
  const ultimo = new Date(y, m, 0).getDate();
  return `${mes}-${String(Math.min(Number(c.diaPago) || 1, ultimo)).padStart(2, "0")}`;
}
function cargo(c, mes) {
  const fecha = fechaCargo(c, mes);
  // Contrato del notario: se paga del 1 al 5; antes de eso no hay atraso.
  const limite = c.formato === "notario" ? (fecha > mes + "-05" ? fecha : mes + "-05") : sumarHabiles(fecha, Number(E.ajustes.gracia) || 0);
  const pagos = E.pagos.filter(p => p.contratoId === c.id && p.mes === mes);
  const pagado = pagos.reduce((s, p) => s + Number(p.monto || 0), 0);
  const hoy = hoyISO();
  const renta = Number(c.renta) || 0;
  const tarde = (pagado < renta && hoy > limite) || pagos.some(p => p.fecha > limite);
  // Contrato, cláusula séptima: pena mensual del % de la renta por cada mes (o fracción) de atraso.
  const hasta = pagado >= renta ? pagos.map(p => p.fecha).sort().pop() : hoy;
  const mesesTarde = tarde ? Math.max(1, Math.ceil(diasEntre(limite, hasta > limite ? hasta : limite) / 30)) : 0;
  const recargo = Math.round(renta * (Number(E.ajustes.recargoPct) || 0) / 100 * mesesTarde);
  const total = renta + recargo;
  const saldo = Math.max(0, total - pagado);
  let estado = "Pendiente";
  if (pagado >= total) estado = "Pagado";
  else if (hoy > limite) estado = "Atrasado";
  else if (pagado > 0) estado = "Parcial";
  return { contrato: c, mes, fecha, limite, pagado, renta, recargo, total, saldo, estado, pagos };
}
// Un contrato cobra un mes desde "cobrarDesde". Vencido sin terminar: se sigue cobrando igual (el inquilino sigue en el local;
// Sergio, 27 nov 2026: «empieza a cobrarle a todos los inquilinos»). Terminado o renovado: solo si el día de pago cae antes de que terminó.
const cubreMes = (c, m) => m >= (c.cobrarDesde || c.inicio.slice(0, 7)) && (!c.terminado || fechaCargo(c, m) <= c.terminado);
function mesesCobro(c, hasta = mesActual()) {
  const out = [];
  let m = c.cobrarDesde || c.inicio.slice(0, 7);
  while (m <= hasta && out.length < 240 && cubreMes(c, m)) { out.push(m); m = sumarMeses(m, 1); }
  return out;
}
const atrasos = c => mesesCobro(c).map(m => cargo(c, m)).filter(x => x.estado === "Atrasado");
const activos = () => E.contratos.filter(c => !c.terminado);

function expedienteFaltan(c) {
  return DOCS_EXPEDIENTE.filter(d => !(c.docs && c.docs[d.id] && c.docs[d.id].ok));
}
function ineVencida(c) {
  const y = new Date().getFullYear();
  return ["ineInq", "ineFia"].some(k => c.docs?.[k]?.vigencia && Number(c.docs[k].vigencia) < y);
}

// Estado del local para mostrar en listas.
function estadoLocal(l) {
  if (l.estado === "vacio") return ["Vacío", "g"];
  if (l.estado === "venta") return ["En venta/renta", "g"];
  if (l.estado === "entrega") return ["Por entregar", "g"];
  const c = contratoActivo(l.id);
  if (!c) return ["Faltan datos", "a"];
  if (atrasos(c).length) return ["Atrasado", "r"];
  const dias = diasEntre(hoyISO(), finC(c));
  if (dias < 0) return ["Contrato vencido", "r"];
  if (dias <= E.ajustes.avisoRenovacion) return ["Renovar", "a"];
  return ["Al corriente", "v"];
}

// Todo lo que necesita atención, ordenado: rojo primero.
function alertasTodas() {
  const A = [], sinDatos = [], VEN = [], EXP = [];
  const hoy = hoyISO();
  for (const l of E.locales) {
    const n = nombreLocal(l);
    const ir = "#/local/" + l.id;
    if (l.estado !== "rentado") continue;
    const c = contratoActivo(l.id);
    if (!c) { sinDatos.push(l.numero); continue; }
    const at = atrasos(c);
    if (at.length) A.push(["r", `Renta atrasada · ${pesos(at.reduce((s, x) => s + x.saldo, 0))}`, `${n} · ${c.inquilino.nombre} · ${at.length} ${at.length > 1 ? "meses" : "mes"}`, ir, [c.id, "atraso"]]);
    const fin = finC(c), dias = diasEntre(hoy, fin);
    if (dias < 0) VEN.push({ c, l, n, ir, fin });
    else if (dias <= E.ajustes.avisoRenovacion) A.push([dias > 30 ? "v" : "a", `Contrato vence en ${dias} días`, `${n} · ${c.rentaRenovacion ? "renta nueva" : "renta sugerida"} ${pesos(rentaRenovar(c))}`, ir, [c.id, "renovar"]]);
    const f = expedienteFaltan(c);
    if (f.length) EXP.push(["a", "Expediente incompleto", `${n} · falta: ${f.map(d => d.nombre.replace(/ del (inquilino|fiador|obligado solidario)/, "")).slice(0, 2).join(", ")}${f.length > 2 ? "…" : ""}`, ir, docsQuePide(c).length ? [c.id, "documentos"] : null]);
    if (ineVencida(c)) A.push(["r", "INE vencida", n, ir, [c.id, "ine"]]);
  }
  // Un inquilino con varios locales vencidos sale en un solo aviso (p. ej. 124-B y 125-B).
  const porInquilino = {};
  for (const v of VEN) (porInquilino[v.c.inquilino.nombre] ||= []).push(v);
  for (const grupo of Object.values(porInquilino)) {
    const v = grupo[0], pls = [...new Set(grupo.map(x => plaza(x.l.plazaId).nombre))];
    const det = pls.length === 1 ? `${pls[0]} ${grupo.map(x => x.l.numero).join(" y ")}` : grupo.map(x => x.n).join(" y ");
    A.push(["r", "Contrato vencido", `${det} · venció ${fechaBonita(v.fin)}`, v.ir, [v.c.id, "renovar"]]);
  }
  A.push(...EXP);
  { const d = new Date().getDate(), m = mesParaRecordar(), pr = (d >= 25 || d <= 10) ? porRecordar(m) : [];
    if (pr.length) A.unshift(["a", `Manda el recordatorio de renta de ${MESES[Number(m.slice(5)) - 1]}`, `${pr.length} ${pr.length === 1 ? "inquilino" : "inquilinos"} · un toque por cada uno`, "#/recordatorios/" + m]); }
  // Vencimientos (trámites de los inmuebles y gastos por pagar), escalonados a 60, 30, 15 y 7 días; van juntos en su grupo.
  for (const v of vencimientos()) {
    const gasto = v.tipo === "gasto";
    const tit = gasto ? (v.dias < 0 ? "Gasto vencido" : "Gasto vence " + ETAPA_TXT[v.etapa]) + (v.monto ? " · " + pesos(v.monto) : "") : `${v.nombre} ${v.dias < 0 ? "vencido" : "vence " + ETAPA_TXT[v.etapa]}`;
    A.push([v.dias <= 7 ? "r" : v.dias <= 15 ? "a" : "v", tit, [gasto ? v.nombre : "", v.lugar, `${v.dias < 0 ? "venció" : "vence"} ${fechaBonita(v.vence)}`, !gasto && v.monto ? pesos(v.monto) : ""].filter(Boolean).join(" · "), v.ir, null, "venc", { tipo: v.tipo, id: v.id }]);
  }
  for (const r of E.reparaciones) if (r.estado !== "Terminada") A.push(["a", "Reparación pendiente", `${r.titulo} · ${nombreLocal(local(r.localId))}`, "#/local/" + r.localId]);
  // Drive: avisar solo si hay cambios sin subir, o si pasó una semana (por si hubo cambios en otro aparato).
  if (driveConectado() && !driveActivo()) {
    const ultima = ls.get("ultimaSyncHora") || "";
    if ((E.guardadoEn || "") > (ls.get("ultimaSync") || "")) A.unshift(["a", "Cambios sin subir a Drive", "Toca para subirlos. Mientras, siguen guardados en tu celular", "#/drive"]);
    else if (!ultima || diasEntre(ultima.slice(0, 10), hoy) >= 3) A.unshift(["a", "Respaldo en Drive", "Toca para hacer tu respaldo (2 veces por semana)", "#/drive"]);
  }
  else if (!driveConectado() && (!E.ultimoRespaldo || diasEntre(E.ultimoRespaldo, hoy) > 7)) A.push(["a", "Haz tu respaldo semanal", E.ultimoRespaldo ? "Último: " + fechaBonita(E.ultimoRespaldo) : "Aún no tienes respaldo", "#/respaldo"]);
  // Cosas que no cuadran y avisos manuales (antes en la campana): ahora van en la misma lista.
  for (const x of avisos().I) A.push([x.t || "a", x.titulo, x.det, x.ir || "#/avisos"]);
  // Orden: urgente (morado), a medio tiempo (turquesa), con tiempo (verde menta) — Sergio, 29 nov 2026.
  const PRIO = { r: 0, a: 1, v: 2 };
  A.sort((a, b) => (PRIO[a[0]] ?? 1) - (PRIO[b[0]] ?? 1));
  // El aviso de Drive siempre arriba
  const i = A.findIndex(x => /Drive/.test(x[1]));
  if (i > 0) A.unshift(A.splice(i, 1)[0]);
  return A;
}
// Una sola lista para Inicio, Avisos y la campana. Lo que Sandra oculta no sale hasta que cambie el aviso (p. ej. otro monto).
const claveAlerta = x => (x[1] + " " + x[2]).replace(/[\d,.$]+/g, "#");
const alertasFijas = x => /#\/(drive|respaldo)/.test(x[3]);
function alertas() { const h = E.alertasHechas || {}; return alertasTodas().filter(x => alertasFijas(x) || !h[claveAlerta(x)]); }
// Papelera: lo completado o borrado se queda 30 días para volver a mostrarlo; después se borra solo (Sandra, 29 nov 2026: «las envie a papelera y las borre luego de 30 dias»).
const DIAS_PAPELERA = 30;
const enPapelera = r => r && !r.definitivo && diasEntre(r.dia, hoyISO()) < DIAS_PAPELERA;
function alertasOcultas() { const h = E.alertasHechas || {}; return alertasTodas().filter(x => !alertasFijas(x) && enPapelera(h[claveAlerta(x)])); }
// Pasados 30 días: ya no sale en la papelera ni regresa; si el aviso ya no existe, se borra el registro.
function vaciarPapelera() {
  const h = E.alertasHechas || {}; let cambio = false;
  const vivas = new Set(alertasTodas().map(claveAlerta));
  for (const [k, r] of Object.entries(h)) {
    if (r.definitivo || diasEntre(r.dia, hoyISO()) < DIAS_PAPELERA) continue;
    if (vivas.has(k)) r.definitivo = true; else delete h[k];
    cambio = true;
  }
  return cambio;
}
// Avisos de arriba (campana con número rojo): contratos vencidos o por vencer e incongruencias.
function avisos() {
  const hoy = hoyISO(), V = [], I = [];
  for (const c of activos()) {
    const l = local(c.localId); if (!l) continue;
    const fin = finC(c), dias = diasEntre(hoy, fin), n = nombreLocal(l);
    if (dias < 0) V.push({ t: "r", titulo: "Contrato vencido", det: `${n} · ${c.inquilino.nombre} · venció ${fechaBonita(fin)}`, ir: "#/local/" + l.id });
    else if (dias <= E.ajustes.avisoRenovacion) V.push({ t: "a", titulo: `Contrato vence en ${dias} días`, det: `${n} · ${c.inquilino.nombre} · ${fechaBonita(fin)}${dias <= E.ajustes.respuestaRenovacion ? " · ya pasó la fecha para responder por escrito" : ""}`, ir: "#/local/" + l.id });
    if (c.fin && c.meses && c.fin !== finContrato(c.inicio, c.meses) && !c.finRevisado) I.push({ t: "a", titulo: "Fechas del contrato no cuadran", det: `${n} · del ${fechaBonita(c.inicio)} al ${fechaBonita(c.fin)} no son ${c.meses} meses. Se respeta lo que dice el contrato`, ir: "#/local/" + l.id, id: "fin:" + c.id });
  }
  for (const x of E.avisos || []) if (!x.revisado) I.push({ t: x.t || "a", titulo: x.titulo, det: x.detalle, ir: x.localId ? "#/local/" + x.localId : "#/avisos", id: x.id });
  return { V, I, total: V.length + I.length };
}
function pintarCampana() {
  const b = document.getElementById("campana"); if (!b || !E) return;
  const n = alertas().length;
  b.querySelector(".badge").textContent = n > 99 ? "99+" : n;
  b.querySelector(".badge").style.display = n ? "" : "none";
  b.setAttribute("aria-label", n ? `Avisos: ${n}` : "Avisos: ninguno");
  // Con un solo aviso, la campana abre directo ese aviso (Sandra, 28 nov 2026); con varios, la lista con los grupos abiertos.
  b.setAttribute("href", n === 1 ? alertas()[0][3] : "#/avisos");
}
async function revisarAviso(id) {
  if (id.startsWith("fin:")) { const c = E.contratos.find(x => x.id === id.slice(4)); if (c) c.finRevisado = hoyISO(); }
  else { const x = E.avisos.find(a => a.id === id); if (!x) return; x.revisado = hoyISO(); }
  await guardar(); render();
}
let ALERTAS_MOSTRADAS = [], OCULTAS_MOSTRADAS = [];
// Una fila de aviso: abre la ficha; el ⋮ marca como hecha o borra; el verde manda WhatsApp.
function filaAlerta(x, i) {
  const [t, tit, det, ir, wa] = x;
  const aviso = `<a class="al ${t}" href="${ir}" draggable="false"><span class="ic">${ic(iconoAlerta(tit))}</span><div>${esc(tit)}<em>${esc(det)}</em></div>${ic("flecha")}</a>`;
  const mas = alertasFijas(x) ? "" : `<button class="al-wa al-mas" onclick="menuAlerta(${i})" aria-label="Opciones: marcar como hecha o borrar">⋮</button>`;
  return `<div class="al-fila"${alertasFijas(x) ? "" : ` data-i="${i}"`}>${aviso}${wa ? `<button class="al-wa" onclick="avisoWA('${wa[0]}','${wa[1]}')" aria-label="Avisar por WhatsApp: ${esc(tit)}">${ic("wa")}</button>` : ""}${mas}</div>`;
}
function listaAlertas(rows) {
  ALERTAS_MOSTRADAS = rows;
  const todas = rows.map((x, i) => [x, i]);
  const exp = todas.filter(([x]) => x[1] === "Expediente incompleto"), venc = todas.filter(([x]) => x[5] === "venc");
  const resto = todas.filter(([x]) => x[1] !== "Expediente incompleto" && x[5] !== "venc");
  const ocultas = alertasOcultas().length;
  return `${resto.map(([x, i]) => filaAlerta(x, i)).join("")}
    ${venc.length ? `<details class="grupo-al venc"${venc.some(([x]) => x[0] === "r") ? " open" : ""}><summary>Vencimientos <span class="globo">${venc.length}</span></summary>${venc.map(([x, i]) => filaAlerta(x, i)).join("")}<a class="btn sec chico" href="#/vencimientos">Ver por etapas</a></details>` : ""}
    ${exp.length ? `<details class="grupo-al"><summary>Expedientes incompletos (${exp.length})</summary>${exp.map(([x, i]) => filaAlerta(x, i)).join("")}</details>` : ""}
    ${rows.length ? "" : '<div class="card vacio">Todo en orden</div>'}
    ${rows.some(x => !alertasFijas(x)) ? '<p class="sub desliza">Desliza un aviso: a la derecha = hecho ✓, a la izquierda = borrar 🗑️</p>' : ""}
    ${ocultas ? `<button class="btn sec chico" onclick="verOcultas()">🗑️ Papelera (${ocultas})</button>` : ""}`;
}
function vAvisos() {
  const A = alertas(), rev = (E.avisos || []).filter(x => x.revisado);
  pantalla("Avisos", A.length ? `${A.length} por revisar` : "Todo en orden", `${listaAlertas(A).replace(/<details class="grupo-al/g, '<details open class="grupo-al')}
    ${rev.length ? `<h2>Ya revisados (${rev.length})</h2><div class="card">${rev.map(x => `<div class="fila"><div>${esc(x.titulo)}<small>${esc(x.detalle)} · revisado ${fechaBonita(x.revisado)}</small></div></div>`).join("")}</div>` : ""}`, "#/inicio");
}
function menuAlerta(i) {
  const x = ALERTAS_MOSTRADAS[i]; if (!x) return;
  hoja(`<p class="sub" style="font-weight:400">${esc(x[1])} · ${esc(x[2])}</p>
    ${x[6] ? `<button class="btn" onclick="pagarVencimiento(${i})">💵 Ya lo pagué</button>` : ""}
    <button class="btn${x[6] ? " sec" : ""}" onclick="ocultarAlerta(${i},'hecha')">✓ Marcar como hecha</button>
    <button class="btn peligro" onclick="ocultarAlerta(${i},'borrada')">🗑️ Borrar este aviso</button>
    <button class="btn sec" onclick="cerrarHoja()">Cancelar</button>`, "Aviso");
}
async function ocultarAlerta(i, motivo) {
  const x = ALERTAS_MOSTRADAS[i]; if (!x) return;
  E.alertasHechas = E.alertasHechas || {};
  E.alertasHechas[claveAlerta(x)] = { motivo, dia: hoyISO() };
  await guardar(); cerrarHoja(); render();
}
// Deslizar un aviso: derecha = hecho, izquierda = borrar (Sandra, 29 nov 2026). Se va a la papelera.
(() => {
  let fila = null, x0 = 0, y0 = 0, dx = 0, movio = false;
  const suelta = () => { if (!fila) return; fila.classList.remove("desl-d", "desl-i"); fila.firstElementChild.style.transform = ""; fila = null; };
  document.addEventListener("pointerdown", e => {
    const f = e.target.closest(".al-fila[data-i]"); if (!f || e.target.closest("button")) return;
    fila = f; x0 = e.clientX; y0 = e.clientY; dx = 0; movio = false;
  });
  document.addEventListener("pointermove", e => {
    if (!fila) return;
    dx = e.clientX - x0;
    if (!movio && Math.abs(e.clientY - y0) > Math.abs(dx) && Math.abs(e.clientY - y0) > 8) return suelta();
    if (Math.abs(dx) > 10) movio = true;
    if (!movio) return;
    fila.firstElementChild.style.transform = `translateX(${dx}px)`;
    fila.classList.toggle("desl-d", dx > 0); fila.classList.toggle("desl-i", dx < 0);
  });
  const fin = async () => {
    if (!fila) return;
    const f = fila, i = Number(f.dataset.i), d = dx, m = movio;
    if (m) { const tapa = ev => { ev.preventDefault(); ev.stopPropagation(); }; f.addEventListener("click", tapa, { capture: true, once: true }); setTimeout(() => f.removeEventListener("click", tapa, { capture: true }), 400); }
    const umbral = Math.min(110, f.offsetWidth * 0.3);
    if (m && Math.abs(d) > umbral) { fila = null; f.firstElementChild.style.transform = `translateX(${d > 0 ? "" : "-"}110%)`; await ocultarAlerta(i, d > 0 ? "hecha" : "borrada"); }
    else suelta();
  };
  document.addEventListener("pointerup", fin);
  document.addEventListener("pointercancel", suelta);
})();
function verOcultas() {
  OCULTAS_MOSTRADAS = alertasOcultas();
  hoja(`<p class="sub" style="font-weight:400">Avisos hechos o borrados. Se borran solos a los ${DIAS_PAPELERA} días. «Volver a mostrar» los regresa.</p>` + (OCULTAS_MOSTRADAS.map((x, j) => `<div class="fila"><div><b>${esc(x[1])}</b><small>${esc(x[2])} · ${E.alertasHechas[claveAlerta(x)].motivo} · se borra en ${DIAS_PAPELERA - diasEntre(E.alertasHechas[claveAlerta(x)].dia, hoyISO())} días</small></div><button class="btn sec chico" onclick="restaurarOculta(${j})">Volver a mostrar</button></div>`).join("") || '<div class="vacio">La papelera está vacía</div>'), "Papelera");
}
async function restaurarOculta(j) {
  const x = OCULTAS_MOSTRADAS[j]; if (!x) return;
  delete E.alertasHechas[claveAlerta(x)];
  await guardar(); cerrarHoja(); render();
}
function iconoAlerta(t) {
  if (/licencia/i.test(t)) return "doc";
  if (/contrato/i.test(t)) return "cal";
  if (/luz/i.test(t)) return "luz";
  if (/expediente|datos/i.test(t)) return "pdf";
  if (/respaldo|drive/i.test(t)) return "respaldo";
  if (/reparaci/i.test(t)) return "reparar";
  if (/gasto/i.test(t)) return "gasto";
  if (/vence|vencid/i.test(t)) return "cal";
  return "alerta";
}
const rentaSugerida = c => Math.round((Number(c.renta) || 0) * (1 + (Number(E.ajustes.inflacion) || 0) / 100));
// Precio de renovación que pone Sandra (sale en el WhatsApp y en el contrato nuevo); si no lo pone, la sugerida (Sandra, 28 nov 2026).
const rentaRenovar = c => Number(c.rentaRenovacion) || rentaSugerida(c);

/* ================= Fotos ================= */
function comprimir(file, max = 1400, calidad = 0.72) {
  return new Promise((ok, mal) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const cv = document.createElement("canvas");
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
      cv.toBlob(b => (b ? ok(b) : mal(new Error("No se pudo leer la foto"))), "image/jpeg", calidad);
      URL.revokeObjectURL(img.src);
    };
    img.onerror = () => mal(new Error("No se pudo leer la foto"));
    img.src = URL.createObjectURL(file);
  });
}
// Archivos que Sandra arrastró a la computadora sobre una casilla: se usan en vez de abrir el selector (28 nov 2026).
let arrastrados = null;
const MAX_PDF = 10 * 1024 * 1024;
// Foto: se comprime. PDF: se guarda tal cual, con id que empieza con «D».
async function guardarArchivo(f) {
  if (f.type === "application/pdf") {
    if (f.size > MAX_PDF) { alert(`«${f.name}» pesa más de 10 MB. Mándalo más chico.`); return ""; }
    const id = "D" + uid(); await ponerFoto(id, f); return id;
  }
  const id = "F" + uid(); await ponerFoto(id, await comprimir(f)); return id;
}
function pedirFotos(multiple = true) {
  return new Promise(ok => {
    const tomar = async archivos => {
      const ids = [];
      for (const f of archivos) { const id = await guardarArchivo(f); if (id) ids.push(id); }
      ok(ids);
    };
    if (arrastrados) { const a = arrastrados; arrastrados = null; return tomar(multiple ? a : a.slice(0, 1)); }
    abrirArchivo(multiple, fs => tomar(fs));
  });
}
// En el celular primero pregunta de dónde: galería, cámara o PDF (Sandra, 29 nov 2026: «Que al subir una foto me mande directo a la galeria de mi cel. Me manda a archivos de Drive»).
// Con fotos y PDF juntos, Android abre Archivos/Drive; separados, «Galería» abre las fotos del celular.
const esCelular = () => window.matchMedia && matchMedia("(pointer:coarse)").matches;
function abrirArchivo(multiple, cb) {
  const abre = (accept, capture) => {
    const i = document.createElement("input");
    i.type = "file"; i.accept = accept; i.multiple = multiple && !capture;
    if (capture) i.setAttribute("capture", "environment");
    i.onchange = () => cb([...i.files]);
    i.click();
  };
  if (!esCelular()) return abre("image/*,application/pdf");
  const v = document.createElement("div");
  v.className = "origen";
  v.innerHTML = `<div class="origen-caja" role="dialog" aria-label="¿De dónde?"><b>¿De dónde?</b>
    <button type="button" class="btn" data-o="g">${ic("foto")}Galería</button>
    <button type="button" class="btn sec" data-o="c">${ic("foto")}Tomar foto</button>
    <button type="button" class="btn sec" data-o="p">${ic("pdf")}PDF o archivo</button>
    <button type="button" class="btn sec" data-o="x">Cancelar</button></div>`;
  v.onclick = e => {
    const o = e.target.closest("[data-o]"); if (!o && e.target !== v) return;
    v.remove();
    if (!o || o.dataset.o === "x") return;
    if (o.dataset.o === "g") abre("image/*"); else if (o.dataset.o === "c") abre("image/*", true); else abre("application/pdf,image/*");
  };
  document.body.appendChild(v);
}
async function pintarMiniaturas(root = document) {
  for (const im of root.querySelectorAll("img[data-foto]")) {
    const b = await leerFoto(im.dataset.foto);
    if (b) im.src = URL.createObjectURL(b);
  }
}
// INE: solo dos casillas, frente y vuelta. Tocar la casilla sube o cambia esa foto.
const esINE = k => k === "ineInq" || k === "ineFia";
function casillasINE(x, accion) {
  const una = (lado, et) => {
    const id = x && x[lado];
    return `<button class="ine-casilla${id ? " llena" : ""}" onclick="${id ? `verFoto('${id}')` : `${accion}('${lado}')`}" aria-label="${id ? "Ver, cambiar o reenviar" : "Subir"} ${et.toLowerCase()} de la INE">
      ${id ? (id[0] === "D" ? `<span class="mini pdf-tile">PDF</span>` : `<img class="mini" data-foto="${id}" alt="${et} de la INE">`) : ic("foto")}<span>${et}</span></button>`;
  };
  return `<div class="ine-casillas">${una("frente", "Frente")}${una("vuelta", "Vuelta")}</div>`;
}
// Pone la foto en su casilla. Si trae los dos lados, la separa; si es del otro lado, la cambia de casilla.
async function acomodarINE(x, lado, blob, avance = () => {}) {
  let sep = { lado: "" };
  try { if (blob.type !== "application/pdf") sep = await separarINE(blob, avance); } catch (e) { /* sin lector (sin internet): se queda donde la puso */ }
  const guarda = async b => { const id = (b.type === "application/pdf" ? "D" : "F") + uid(); await ponerFoto(id, b); return id; };
  if (sep.lado === "ambos") { x.frente = await guarda(sep.frente); x.vuelta = await guarda(sep.vuelta); }
  else {
    const otro = lado === "frente" ? "vuelta" : "frente";
    const destino = sep.lado && sep.lado !== lado && !x[otro] ? otro : lado;
    x[destino] = await guarda(blob);
  }
  x.fotos = [x.frente, x.vuelta].filter(Boolean);
  x.ok = x.fotos.length > 0;
  return sep.lado;
}
async function pedirUnaFoto() {
  return new Promise(ok => {
    const tomar = async f => ok(f ? (f.type === "application/pdf" ? f : await comprimir(f)) : null);
    if (arrastrados) { const a = arrastrados; arrastrados = null; return tomar(a[0]); }
    abrirArchivo(false, fs => tomar(fs[0]));
  });
}
// Escritorio: arrastrar una foto o un PDF a la casilla de un documento. Fuera de una casilla, el archivo no abre la página.
const casillaDe = e => {
  const t = e.target instanceof Element ? e.target : null; if (!t) return null;
  const c = t.closest(".mas-foto, .ine-casilla"); if (c) return c;
  const d = t.closest(".doc"); return d ? d.querySelector(".mas-foto, .ine-casilla") : null;
};
window.addEventListener("dragover", e => { const c = casillaDe(e); e.preventDefault(); document.querySelectorAll(".drop-on").forEach(x => x !== c && x.classList.remove("drop-on")); if (c) c.classList.add("drop-on"); });
window.addEventListener("dragleave", e => { const c = e.target instanceof Element ? e.target.closest(".drop-on") : null; if (c && !c.contains(e.relatedTarget)) c.classList.remove("drop-on"); });
window.addEventListener("drop", e => {
  e.preventDefault();
  document.querySelectorAll(".drop-on").forEach(x => x.classList.remove("drop-on"));
  const c = casillaDe(e); if (!c) return;
  const archivos = [...(e.dataTransfer ? e.dataTransfer.files : [])].filter(f => f.type.startsWith("image/") || f.type === "application/pdf");
  if (!archivos.length) return alert("Suelta una foto o un PDF.");
  arrastrados = archivos; c.click(); arrastrados = null;
});
// Cuántas fotos se piden de cada cosa (no deja subir más).
const MAX_FOTOS = { compInq: 1, compFia: 1, pagRenta: 11, contrato: 6, fotosLicencia: 3, fotosEntrega: 3, fotosRecepcion: 3, inePropietaria: 2 };
const cabeFoto = (k, fotos) => (fotos || []).filter(Boolean).length < (MAX_FOTOS[k] || 99);
const botonFoto = (k, fotos, accion, et = "Agregar foto") => (cabeFoto(k, fotos) ? `<button class="mas-foto" aria-label="${et}" onclick="${accion}">${ic("foto")}<small>Foto o PDF</small></button>` : "");
// Dibujito según el giro del local (Sandra, 27 nov 2026).
const GIROS = [[/ramen|sushi/i, "🍜"], [/mariscos|pescado/i, "🦐"], [/taco|cocina|alimentos|comida|chilaquil|antojito/i, "🌮"], [/brunch|caf[eé]|desayun/i, "☕"],
  [/minis[uú]per|abarrote|tienda|tiendita/i, "🛒"], [/vino|licor|vinater|cerveza/i, "🍷"], [/est[eé]tica.*canin|veterin|mascota|perro/i, "🐶"],
  [/barber/i, "💈"], [/est[eé]tica|spa|belleza|u[ñn]as|sal[oó]n/i, "💇"], [/electrodom/i, "📺"], [/panel|solar/i, "☀️"], [/seguridad/i, "🛡️"],
  [/fiesta|evento|decoraci/i, "🎉"], [/carpinter/i, "🪚"], [/purificad|agua/i, "💧"], [/ferreter|tornill|herramient/i, "🔩"], [/bodega|almac/i, "📦"],
  [/ropa|vestid|boutique/i, "👗"], [/marketing|digital|oficina|consultor/i, "💻"], [/fotograf/i, "📷"]];
const giroIcono = (g, l) => { const x = GIROS.find(([r]) => r.test(g || "")); return `<span class="giro-ic" aria-hidden="true">${dib(l && l.icono ? l.icono : x ? x[1] : "🏪")}</span>`; };
const miniaturas = ids => (ids || []).filter(Boolean).map(id => id[0] === "D" ? `<button class="mini pdf-tile" onclick="verFoto('${id}')" aria-label="Abrir PDF">PDF</button>` : `<img class="mini" data-foto="${id}" onclick="verFoto('${id}')" alt="foto">`).join("");
async function verFoto(id) {
  const b = await leerFoto(id);
  if (!b) return;
  // Ver, cambiar y reenviar (Sandra, 29 nov 2026: «Que una vez se suba la foto, me da la opcion de cambiar, ver, reenviar»).
  const botones = `<div class="dos"><button class="btn sec" onclick="cambiarFoto('${id}')">${ic("foto")}Cambiar</button><button class="btn sec" onclick="compartirFoto('${id}')">${ic("wa")}Reenviar</button></div>
    <button class="btn peligro chico" onclick="quitarFoto('${id}')">Borrar</button>`;
  if (id[0] === "D") return hoja(`<a class="btn" href="${URL.createObjectURL(b)}" target="_blank" rel="noopener">Ver el PDF</a>${botones}`, "Documento PDF");
  hoja(`<img src="${URL.createObjectURL(b)}" style="width:100%;border-radius:10px">${botones}`, "Foto");
}
// Cambia el archivo sin moverlo de su lugar (mismo documento, misma casilla).
async function cambiarFoto(id) {
  const f = await pedirUnaFoto(); if (!f) return;
  const pdf = f.type === "application/pdf";
  if (pdf !== (id[0] === "D")) {
    const nuevo = (pdf ? "D" : "F") + uid(); await ponerFoto(nuevo, f);
    const cambia = arr => { if (!arr) return; const i = arr.indexOf(id); if (i >= 0) arr[i] = nuevo; };
    E.locales.forEach(l => { cambia(l.fotosEntrega); cambia(l.fotosRecepcion); cambia(l.fotosLicencia); cambia(l.plano); });
    E.plazas.forEach(p => { cambia(p.plano); cambia(p.fotos); });
    cambia(E.ajustes.inePropietaria);
    E.contratos.forEach(c => Object.values(c.docs || {}).forEach(d => { cambia(d.fotos); if (d.frente === id) d.frente = nuevo; if (d.vuelta === id) d.vuelta = nuevo; }));
    E.pagos.forEach(p => { if (p.foto === id) p.foto = nuevo; });
    E.reparaciones.forEach(r => cambia(r.fotos));
    await borrarFoto(id); await guardar(); cerrarHoja(); render(); return;
  }
  await ponerFoto(id, f); await guardar(); cerrarHoja(); render();
}
async function compartirFoto(id) {
  const b = await leerFoto(id);
  const pdf = b.type === "application/pdf";
  await compartirArchivo(new File([b], pdf ? "documento.pdf" : "foto.jpg", { type: pdf ? "application/pdf" : "image/jpeg" }), pdf ? "Documento" : "Foto");
}
async function quitarFoto(id) {
  if (!confirm("¿Borrar esta foto?")) return;
  const quita = arr => { const i = arr.indexOf(id); if (i >= 0) arr.splice(i, 1); };
  E.locales.forEach(l => { quita(l.fotosEntrega); quita(l.fotosRecepcion); quita(l.fotosLicencia || []); });
  E.plazas.forEach(p => { quita(p.plano || []); quita(p.fotos || []); });
  E.locales.forEach(l => quita(l.plano || []));
  quita(E.ajustes.inePropietaria || []);
  E.contratos.forEach(c => Object.values(c.docs || {}).forEach(d => quita(d.fotos || [])));
  E.pagos.forEach(p => { if (p.foto === id) p.foto = ""; });
  E.reparaciones.forEach(r => quita(r.fotos || []));
  await borrarFoto(id); await guardar(); cerrarHoja(); render();
}

/* ================= Compartir, WhatsApp y PDF ================= */
const telLimpio = t => { const d = String(t || "").replace(/\D/g, ""); return d.length === 10 ? "52" + d : d; };
function whatsapp(tel, texto) {
  const t = telLimpio(tel);
  window.open(`https://wa.me/${t}?text=${encodeURIComponent(texto)}`, "_blank");
}
async function compartirArchivo(file, titulo) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: titulo }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function pdf(titulo, texto, nombreArchivo) {
  if (!window.jspdf) { alert("Para hacer PDF necesitas internet la primera vez."); return null; }
  const doc = new window.jspdf.jsPDF({ unit: "pt", format: "letter" });
  const M = 56, W = doc.internal.pageSize.getWidth() - 2 * M, H = doc.internal.pageSize.getHeight();
  let y = M;
  doc.setFont("helvetica", "bold"); doc.setFontSize(13);
  if (titulo) { doc.text(titulo, M, y); y += 24; }
  doc.setFont("helvetica", "normal"); doc.setFontSize(10.5);
  for (let linea of texto.split("\n")) {
    // Título de cláusula ("PRIMERA. OBJETO.") en negritas y en su propio renglón.
    const t = linea.match(/^((?:PRIMERA|SEGUNDA|TERCERA|CUARTA|QUINTA|SEXTA|SÉPTIMA|OCTAVA|NOVENA|DÉCIMA)[A-ZÁÉÍÓÚ ]*\. [A-ZÁÉÍÓÚ ]+\.)\s*(.*)$/);
    if (t) {
      if (y > H - M - 30) { doc.addPage(); y = M; }
      doc.setFont("helvetica", "bold"); doc.text(t[1], M, y); y += 15; linea = t[2];
    }
    const partes = linea.trim() === "" ? [""] : doc.splitTextToSize(linea, W);
    for (const p of partes) {
      if (y > H - M) { doc.addPage(); y = M; }
      const negrita = /^(CONTRATO DE|PAGARÉ)/.test(p);
      doc.setFont("helvetica", negrita ? "bold" : "normal");
      doc.text(p, M, y); y += 15;
    }
  }
  return new File([doc.output("blob")], nombreArchivo, { type: "application/pdf" });
}
function llenar(plantilla, datos) {
  // Lo que falta se deja en blanco para llenarlo a mano; {INTERES} e {IVA} son opcionales.
  return plantilla.replace(/\{([A-Z_]+)\}/g, (m, k) => (datos[k] !== undefined && datos[k] !== "" ? datos[k] : ["INTERES", "IVA", "NIVEL_LOCAL", "PIE_TITULO", "PIE_TEXTO"].includes(k) ? "" : "________________"));
}
// Quién renta: la propietaria del contrato. Si no es Sandra, va «representada por» ella (poder notarial).
const propietariaDe = c => (c.propietaria || "").trim() || E.ajustes.arrendador;
function arrendadoraTexto(c) {
  const pr = propietariaDe(c), rep = E.ajustes.arrendador;
  return pr.toUpperCase() === rep.toUpperCase() ? pr.toUpperCase() : `${pr.toUpperCase()}, representada en este acto por ${rep.toUpperCase()}, quien cuenta con poder notarial amplio para rentar y administrar`;
}
// Propietarias y sus domicilios (Ajustes, un renglón por propietaria: «Nombre | Domicilio»).
const propietarias = () => String(E.ajustes.propietarias || "").split("\n").map(r => r.split("|").map(x => x.trim())).filter(r => r[0]);
const domicilioPropietaria = n => (propietarias().find(r => r[0].toUpperCase() === String(n).toUpperCase()) || [])[1] || "";
const direccionLocal = l => (l.direccion || "").trim() || `LOCAL COMERCIAL MARCADO CON EL NÚMERO ${l.numero}, ${plaza(l.plazaId).direccion.replace(/\.\s*$/, "")}`;
function datosContrato(c) {
  const l = local(c.localId), p = plaza(l.plazaId), a = E.ajustes;
  const meses = Number(c.meses) || 12;
  return {
    CIUDAD: a.ciudadFirma, FECHA: fechaLarga(c.firma || hoyISO()), ARRENDADOR: arrendadoraTexto(c), PROPIETARIA: propietariaDe(c).toUpperCase(),
    REPRESENTANTE: a.arrendador.toUpperCase(), FIRMA_ARRENDADOR: propietariaDe(c).toUpperCase() === a.arrendador.toUpperCase() ? a.arrendador.toUpperCase() : `${a.arrendador.toUpperCase()}\nen representación de ${propietariaDe(c).toUpperCase()}`,
    LOCAL_DESCRIPCION: direccionLocal(l).toUpperCase(), IVA: c.iva === "Sí" ? " MÁS IVA" : "", DOM_ARRENDADORA: domicilioPropietaria(propietariaDe(c)).toUpperCase(),
    DURACION: meses % 12 === 0 ? (meses / 12 === 1 ? "1 UN AÑO" : `${meses / 12} AÑOS`) : `${meses} MESES`,
    DIA_PAGO_TEXTO: `EL DÍA ${c.diaPago} DE CADA MES`, RECARGO: 10, RESPUESTA: a.respuestaRenovacion,
    INQUILINO: c.inquilino.nombre, INQ_DOMICILIO: c.inquilino.domicilio,
    FIADOR: c.fiador.nombre, FIA_DOMICILIO: c.fiador.domicilio,
    LOCAL: l.numero, NIVEL: (l.nivel || "").toLowerCase(), DIRECCION: p.direccion.replace(/\.\s*$/, ""), GIRO: c.giro || l.giro,
    RENTA: pesos(c.renta), RENTA_LETRA: letras(c.renta), DEPOSITO: pesos(c.deposito), DEPOSITO_LETRA: letras(c.deposito),
    DIA_PAGO: c.diaPago, GRACIA: a.gracia, MESES: c.meses, INICIO: fechaLarga(c.inicio).toUpperCase(), FIN: fechaLarga(finC(c)).toUpperCase(), AVISO: a.avisoRenovacion,
  };
}
// Los inquilinos nuevos y las renovaciones usan el contrato del notario; los de antes conservan el suyo (Sergio, 22 dic 2026).
const esNotario = c => c.formato === "notario";
// Tesoro es de Sandra; los demás locales, de Alicia. Cada una firma los suyos (notario, 22 dic 2026).
const duenaDe = localId => ((local(localId) || {}).plazaId === "TES" ? E.ajustes.arrendador : "Alicia Soto Trujillo");
// El mismo nivel de la app (Sandra, 22 dic 2026); si no está capturado, no se menciona.
const NIVEL_CONTRATO = { "Planta baja": " en planta baja, a pie de calle,", "1er nivel": " en 1er nivel", "2do nivel": " en 2do nivel", "3er nivel": " en 3er nivel" };
// Limpia lo capturado para que el contrato no repita palabras que ya trae su texto («local comercial», «Banco», «m²», «Jalisco», puntos).
const sinPunto = t => String(t || "").replace(/\s+/g, " ").trim().replace(/[\s.,;]+$/, "");
function direccionNotario(l) {
  if ((l.direccion || "").trim()) return sinPunto(l.direccion).replace(/^(el\s+)?local(\s+comercial)?\s+(?=ubicado|marcado)/i, "").replace(/^ubicado\s+en\s+/i, "").replace(/^marcado\s+con\s+el\s+/i, "").replace(/^(el\s+)?local\s+comercial\s+/i, "local ").toUpperCase();
  const d = sinPunto(plaza(l.plazaId).direccion), base = (String(l.numero).match(/^\d+/) || [""])[0], re = new RegExp("(^|\\s)" + base + "(?=,|$)");
  // Si la calle ya trae el número (2846), se pone una sola vez con el del local (2846-1).
  const pre = /^local$/i.test(sinPunto(l.numero)) ? "" : (/^local\b/i.test(l.numero) ? "" : "Local ") + sinPunto(l.numero) + ", ";
  return (base && re.test(d) ? d.replace(re, "$1" + l.numero) : pre + d).replace(/\bJal$/i, "Jalisco").toUpperCase();
}
// Alicia y Sandra usan el mismo domicilio (Sandra, 22 dic 2026): el que esté capturado en Ajustes.
const domicilioNotario = () => sinPunto(domicilioPropietaria(E.ajustes.arrendador) || (propietarias().find(r => r[1]) || [])[1]);
// Renovación: el depósito no cambia y se dice que viene del contrato inicial (Sandra, 22 dic 2026).
const depositoTexto = c => c.renovacion ? `Se deja en calidad de depósito en garantía la cantidad de ${pesos(c.deposito)}.00 (${letras(c.deposito)}), correspondiente al depósito dejado en el contrato inicial.`
  : `A la firma de este Contrato, "EL ARRENDATARIO" entrega a "EL ARRENDADOR" la cantidad de ${pesos(c.deposito)} (${letras(c.deposito)}), equivalente a dos (2) meses de renta, por concepto de depósito en garantía.`;
function datosNotario(c) {
  const a = E.ajustes, f = aFecha(c.firma || hoyISO()), l = local(c.localId), pr = propietariaDe(c).toUpperCase(), nivel = NIVEL_CONTRATO[l.nivel] || "", calle = l.nivel === "Planta baja";
  const d = datosContrato(c), may = t => sinPunto(t).toUpperCase();
  return { ...d, CIUDAD: sinPunto(a.ciudadFirma).replace(/,\s*jal(isco)?$/i, ""), INQUILINO: may(d.INQUILINO), FIADOR: may(d.FIADOR), INQ_DOMICILIO: may(d.INQ_DOMICILIO), FIA_DOMICILIO: may(d.FIA_DOMICILIO), DOM_ARRENDADORA: domicilioNotario().toUpperCase(),
    LOCAL_DESCRIPCION: direccionNotario(l), GIRO: sinPunto(d.GIRO), ARRENDADOR: pr + ", por su propio derecho", PROPIETARIA: pr, FIRMA_ARRENDADOR: pr,
    DEPOSITO_TEXTO: depositoTexto(c), NIVEL_LOCAL: nivel, PIE_TITULO: calle ? " (PIE DE CALLE)" : "", PIE_TEXTO: calle ? "al tratarse de un local a pie de calle, " : "", CLAVE_INQUILINO: may(c.inquilino.clave), CLAVE_OBLIGADO: may(c.fiador.clave), F_DIA: f.getDate(), F_MES: MESES[f.getMonth()], F_ANO: f.getFullYear(), SUPERFICIE: String(l.m2 || "").replace(/\s*(m2|m²|mts?2?|metros.*)\.?$/i, "").trim() };
}
// Avisa si los datos no cuadran con el texto fijo del notario.
function avisoNotario(c) {
  if (!esNotario(c)) return true;
  const no = [Number(c.meses) !== 12 && `es de 1 año y este es de ${c.meses} meses`, !c.renovacion && Number(c.deposito) !== 2 * Number(c.renta) && `pide 2 meses de depósito (${pesos(2 * c.renta)}) y tienes ${pesos(c.deposito)}`,
    /moral/.test(c.inquilino.tipo || "") && "es para personas físicas y este inquilino es empresa", !domicilioNotario() && "lleva el domicilio de Sandra y Alicia, y falta (ponlo en Más › Ajustes › Propietarias)"].filter(Boolean);
  return !no.length || confirm(`El contrato del notario ${no.join("; ")}.\n\n¿Generarlo de todos modos?`);
}
function notarioPDF(c, nombreArchivo) {
  if (!window.jspdf) { alert("Para hacer PDF necesitas internet la primera vez."); return null; }
  const doc = new window.jspdf.jsPDF({ unit: "pt", format: "letter" }), M = 56, PW = doc.internal.pageSize.getWidth(), W = PW - 2 * M, FIN = doc.internal.pageSize.getHeight() - M;
  let y = M;
  const cabe = h => { if (y + h > FIN) { doc.addPage(); y = M; } };
  const letra = (n, t) => { doc.setFont("helvetica", n ? "bold" : "normal"); doc.setFontSize(t); };
  const parrafo = (t, x = M) => { letra(false, 10); const ls = doc.splitTextToSize(t, W - (x - M)); ls.forEach(l => { cabe(13.5); doc.text(l, x, y); y += 13.5; }); y += 5; };
  const TIT = /^((?:PRIMERA|SEGUNDA|TERCERA|CUARTA|QUINTA|SEXTA|SÉPTIMA|OCTAVA|NOVENA|DÉCIMA)[A-ZÁÉÍÓÚ ]*\. [A-ZÁÉÍÓÚÑ,() ]+\.)\s*(.*)$/;
  const renglones = llenar(PLANTILLA_NOTARIO, datosNotario(c)).split("\n");
  for (const [i, r] of renglones.entries()) {
    if ((renglones[i + 1] || "").startsWith("@FIRMAS")) cabe(300); // las firmas nunca van solas en una hoja
    if (r === "@HOJA") { doc.addPage(); y = M; }
    else if (r.startsWith("@FILA ")) {
      const cs = r.slice(6).split("|"), an = [0.42, 0.13, 0.45], cab = cs[0].startsWith("Elemento"); letra(cab, 9);
      const ls = cs.map((t, i) => doc.splitTextToSize(t || " ", an[i] * W - 10)), h = Math.max(...ls.map(x => x.length)) * 11 + 9; cabe(h);
      let x = M; doc.setDrawColor(150, 150, 150); doc.setLineWidth(0.6); ls.forEach((t, i) => { doc.rect(x, y - 10, an[i] * W, h); doc.text(t, x + 5, y + 2); x += an[i] * W; }); y += h;
    } else if (r.startsWith("@FIRMAS ")) {
      const t = r.slice(8).split("|"), col = (W - 24) / 2, d = datosNotario(c); cabe(250); y += 14;
      const firma = (x, y0, tit, nom) => { letra(true, 9.5); doc.text(tit, x, y0); doc.setDrawColor(60, 60, 60); doc.line(x, y0 + 46, x + col, y0 + 46); letra(false, 9); doc.text(doc.splitTextToSize(nom, col), x, y0 + 58); };
      firma(M, y, t[0], d.FIRMA_ARRENDADOR.replace("\n", " ")); firma(M + col + 24, y, t[1], d.INQUILINO); y += 100;
      firma(M, y, t[2], d.FIADOR); firma(M + col + 24, y, "TESTIGOS", "Testigo 1:"); firma(M + col + 24, y + 52, "", "Testigo 2:"); y += 130;
    } else if (r.startsWith("# ")) { cabe(90); y += 6; letra(true, 12); doc.text(r.slice(2), PW / 2, y, { align: "center" }); y += 20; }
    else if (r.startsWith("## ")) { cabe(34); y += 8; letra(true, 10.5); doc.text(r.slice(3), M, y); y += 16; }
    else if (r.startsWith("- ")) { cabe(14); letra(false, 10); doc.text("•", M + 6, y); parrafo(r.slice(2), M + 18); }
    else {
      const t = r.match(TIT);
      if (t) { letra(true, 10); const ls = doc.splitTextToSize(t[1], W); cabe(ls.length * 13.5 + 28); doc.text(ls, M, y); y += ls.length * 13.5; if (t[2]) parrafo(t[2]); } else parrafo(r, /^[a-d]\) /.test(r) ? M + 12 : M);
    }
  }
  return new File([doc.output("blob")], nombreArchivo, { type: "application/pdf" });
}
const contratoPDF = c => { const n = `Contrato ${nombreLocal(local(c.localId))}.pdf`; return esNotario(c) ? notarioPDF(c, n) : pdf("", llenar(E.ajustes.plantillaContrato, datosContrato(c)), n); };
function compartirContrato(id) {
  const c = E.contratos.find(x => x.id === id);
  if (!avisoNotario(c)) return;
  const f = contratoPDF(c);
  if (f) compartirArchivo(f, "Contrato");
}
// 11 pagarés de renta, del 2.º mes en adelante (el primer mes y el depósito se pagan al firmar). Sergio, 27 nov 2026.
const MESES_MAY = MESES.map(m => m.toUpperCase());
const fechaPagare = f => { const d = aFecha(f); return `${String(d.getDate()).padStart(2, "0")} DE ${MESES_MAY[d.getMonth()]} DE ${d.getFullYear()}`; };
function pagaresPDF(c) {
  if (!window.jspdf) { alert("Para hacer PDF necesitas internet la primera vez."); return null; }
  const l = local(c.localId), a = E.ajustes, N = 11, nt = esNotario(c);
  const doc = new window.jspdf.jsPDF({ unit: "pt", format: "letter" });
  const PW = doc.internal.pageSize.getWidth(), PH = doc.internal.pageSize.getHeight(), M = 32, BW = PW - 2 * M, BH = (PH - 2 * M - 24) / 2;
  const MOR = nt ? [74, 17, 103] : [91, 63, 160], CIELO = nt ? [201, 242, 225] : [207, 232, 250], GRIS = [90, 90, 90];
  const ciudad = (a.ciudadFirma || "San Pedro Tlaquepaque").toUpperCase(), monto = Number(c.renta) || 0;
  const montoTxt = `${pesos(monto)}.00 (${letras(monto).toUpperCase()})`;
  for (let k = 1; k <= N; k++) {
    const pos = (k - 1) % 2;
    if (k > 1 && pos === 0) doc.addPage();
    const x = M, y = M + pos * (BH + 24);
    // Notario: vencen el día 5 y los 11 llevan la fecha de firma del contrato.
    const vence = nt ? sumarMeses(c.inicio.slice(0, 7), k) + "-05" : sumarMesesFecha(c.inicio, k), firma = nt ? c.firma || c.inicio : sumarMesesFecha(c.inicio, k - 1);
    // Marco y banda de color
    doc.setDrawColor(...MOR); doc.setLineWidth(1.4); doc.roundedRect(x, y, BW, BH, 10, 10);
    doc.setFillColor(...MOR); doc.roundedRect(x, y, BW, 40, 10, 10, "F"); doc.rect(x, y + 20, BW, 20, "F");
    doc.setTextColor(255, 255, 255); doc.setFont("helvetica", "bold"); doc.setFontSize(18); doc.text("PAGARÉ", x + 16, y + 27);
    doc.setFontSize(11); doc.text(`No. ${k} de ${N}`, x + 110, y + 26);
    doc.setFillColor(255, 255, 255); doc.roundedRect(x + BW - 196, y + 8, 182, 24, 6, 6, "F");
    doc.setTextColor(...MOR); doc.setFontSize(13); doc.text(`Bueno por ${pesos(monto)}.00`, x + BW - 105, y + 25, { align: "center" });
    // Lugar y fecha, vencimiento
    doc.setTextColor(40, 40, 40); doc.setFont("helvetica", "normal"); doc.setFontSize(9.5);
    doc.text(`En ${ciudad}, JALISCO, a ${fechaPagare(firma)}.`, x + BW - 16, y + 58, { align: "right" });
    doc.setFillColor(...CIELO); doc.roundedRect(x + 16, y + 66, BW - 32, 22, 5, 5, "F");
    doc.setFont("helvetica", "bold"); doc.setFontSize(10.5);
    doc.text(`Vence el ${fechaPagare(vence)}`, x + 26, y + 81);
    if (!nt) doc.text(`Renta de ${nombreMes(vence.slice(0, 7))} · Local ${l.numero}`, x + BW - 26, y + 81, { align: "right" });
    // Texto
    doc.setFont("helvetica", "normal"); doc.setFontSize(9.5);
    const cuerpo = nt ? `Debo y pagaré incondicionalmente por este PAGARÉ a la orden de ${a.arrendador.toUpperCase()}, en su domicilio ubicado en ${domicilioNotario().toUpperCase() || "________________________________"}, precisamente el día 5 (cinco) de ${nombreMes(vence.slice(0, 7)).replace(" ", " de ")}, la cantidad de: ${montoTxt}. Valor recibido a mi entera satisfacción. Este pagaré forma parte de una serie numerada del 1 al 11 y todos están sujetos a la condición de que, al no pagarse cualquiera de ellos a su vencimiento, serán exigibles todos los que le sigan en número, además de los ya vencidos. Desde la fecha de vencimiento de este documento hasta el día de su liquidación total, causará intereses moratorios al tipo del 5% (cinco por ciento) mensual, pagadero en esta ciudad juntamente con el principal, sometiéndose las partes expresamente a la jurisdicción de los Tribunales competentes del Primer Partido Judicial del Estado de Jalisco.` : `Debo y pagaré incondicionalmente por este pagaré a la orden de ${a.arrendador.toUpperCase()}, en ${ciudad}, JALISCO, el día ${fechaPagare(vence)}, la cantidad de ${montoTxt}, valor recibido a mi entera satisfacción por concepto de renta del local ${l.numero} de ${plaza(l.plazaId).nombre}, ${plaza(l.plazaId).direccion.replace(/\.+\s*$/, "")}. Este pagaré forma parte de una serie numerada del 1 al ${N} y todos están sujetos a la condición de que, al no pagarse cualquiera de ellos a su vencimiento, serán exigibles todos los que le sigan en número, además de los ya vencidos.${a.interesPagare ? ` Causará intereses moratorios del ${a.interesPagare}% mensual desde su vencimiento hasta su liquidación.` : ""}`;
    const ls = doc.splitTextToSize(cuerpo, BW - 32); doc.text(ls, x + 16, y + 106, { lineHeightFactor: 1.35 });
    // Firmas
    if (nt) { doc.setFontSize(8); doc.text(doc.splitTextToSize("Me constituyo en AVAL del suscriptor, obligándome solidariamente al pago total de este pagaré y sus intereses moratorios.", (BW - 48) / 2), x + 32 + (BW - 48) / 2, y + BH - 108); }
    const fy = y + BH - (nt ? 86 : 74), col = (BW - 48) / 2;
    const bloque = (cx, titulo, nombre, dom, tel) => {
      doc.setFont("helvetica", "bold"); doc.setFontSize(8.5); doc.setTextColor(...MOR); doc.text(titulo, cx, fy);
      doc.setTextColor(40, 40, 40); doc.setFont("helvetica", "normal");
      doc.text(doc.splitTextToSize(`Nombre: ${(nombre || "").toUpperCase()}`, col), cx, fy + 12);
      doc.text(doc.splitTextToSize(`Domicilio: ${(dom || "").toUpperCase()}`, col).slice(0, 2), cx, fy + 23);
      const s = nt ? 14 : 0; if (nt) doc.text(`Teléfono: ${tel || ""}`, cx, fy + 43);
      doc.setDrawColor(...GRIS); doc.setLineWidth(0.6); doc.line(cx, fy + 54 + s, cx + col, fy + 54 + s);
      doc.setFontSize(8); doc.setTextColor(...GRIS); doc.text("Firma", cx + col / 2, fy + 63 + s + (nt ? 0 : 1), { align: "center" });
    };
    bloque(x + 16, "SUSCRIPTOR", c.inquilino.nombre, c.inquilino.domicilio, c.inquilino.tel);
    bloque(x + 32 + col, "AVAL", c.fiador.nombre, c.fiador.domicilio, c.fiador.tel);
    // Línea para cortar
    if (pos === 0 && k < N) { doc.setDrawColor(170, 170, 170); doc.setLineDashPattern([4, 4], 0); doc.line(M, y + BH + 12, PW - M, y + BH + 12); doc.setLineDashPattern([], 0); doc.setFontSize(7); doc.setTextColor(150, 150, 150); doc.text("cortar aquí", PW / 2, y + BH + 9, { align: "center" }); }
  }
  return new File([doc.output("blob")], `Pagarés ${nombreLocal(l)}.pdf`, { type: "application/pdf" });
}
function sumarMesesFecha(f, n) {
  const d = aFecha(f), dia = d.getDate();
  const r = new Date(d.getFullYear(), d.getMonth() + n, 1);
  r.setDate(Math.min(dia, new Date(r.getFullYear(), r.getMonth() + 1, 0).getDate()));
  return iso(r);
}
function compartirPagares(id) {
  const c = E.contratos.find(x => x.id === id);
  if (esNotario(c) && Number(c.meses) !== 12 && !avisoNotario(c)) return;
  const f = pagaresPDF(c);
  if (f) compartirArchivo(f, "Pagarés");
}
function textoRecibo(p) {
  const c = E.contratos.find(x => x.id === p.contratoId), l = local(c.localId);
  return `*Recibo de renta*\n${E.ajustes.arrendador}\n\nRecibí de ${c.inquilino.nombre} la cantidad de ${pesos(p.monto)} (${letras(p.monto)}) por la renta de ${nombreMes(p.mes)} del local ${l.numero}, ${plaza(l.plazaId).nombre}.\nFecha de pago: ${fechaBonita(p.fecha)} · ${p.forma || ""}\n\nGracias.`;
}
function reciboPDF(pid) {
  const p = E.pagos.find(x => x.id === pid);
  const f = pdf("RECIBO DE RENTA", textoRecibo(p).replace(/\*/g, "") + "\n\n\n___________________________\n" + E.ajustes.arrendador, `Recibo ${nombreMes(p.mes)}.pdf`);
  if (f) compartirArchivo(f, "Recibo");
}
function reciboWA(pid) {
  const p = E.pagos.find(x => x.id === pid), c = E.contratos.find(x => x.id === p.contratoId);
  whatsapp(c.inquilino.tel, mensajeRecibidoWA(p));
}
// Confirmación corta por WhatsApp (Sergio, 28 nov 2026): «Recibido: pago de noviembre». El PDF conserva el texto formal.
function mensajeRecibidoWA(p) {
  const c = E.contratos.find(x => x.id === p.contratoId), l = local(c.localId);
  const mes = nombreMes(p.mes).split(" ")[0].toLowerCase();
  return `✅ *Recibido: pago de ${mes}*\n\nHola ${c.inquilino.nombre.split(" ")[0]}, recibí tu pago de ${pesos(p.monto)} de la renta del local ${l.numero} (${plaza(l.plazaId).nombre}). ¡Gracias!`;
}
// Documentos que el inquilino puede mandar (lo demás lo hace Sandra).
const docsQuePide = c => expedienteFaltan(c).filter(d => d.id !== "licencia");
function mensajeAviso(cid, tipo) {
  const c = E.contratos.find(x => x.id === cid), l = local(c.localId);
  const hola = `Hola ${c.inquilino.nombre.split(" ")[0]}`, loc = `del local ${l.numero} (${plaza(l.plazaId).nombre})`;
  const fin = finC(c);
  switch (tipo) {
    case "atraso": {
      const at = atrasos(c), total = at.reduce((s, x) => s + x.saldo, 0);
      return `${hola}. Buen día. ¿Cómo estás? Te recuerdo que tienes pendiente la renta ${loc}: ${at.map(x => nombreMes(x.mes)).join(", ")} (${pesos(total)}). ¿Me confirmas tu pago, por favor? Gracias.`;
    }
    case "renovar": {
      const l = local(c.localId), fechaLarga = f => { const d = aFecha(f); return d.getDate() + " de " + MESES[d.getMonth()] + " de " + d.getFullYear(); };
      return `¡${hola}! ¿Cómo has estado?\nOye, ya se acerca el ${fechaLarga(fin)}, que es cuando vence el contrato de tu local ${l.numero} (${plaza(l.plazaId).nombre}). Para ir adelantando la renovación y que todo quede listo a tiempo, te pediría por favor:\n• Tu INE vigente y la de tu obligado solidario.\n• Comprobante de domicilio de los dos (de máximo 3 meses de antigüedad).\nLa propuesta de renta para este nuevo año es de ${pesos(rentaRenovar(c))} al mes.\n¡Quedo al pendiente, un saludo y gracias!`;
    }
    case "licencia":
      return l.licencia === "Sí" && l.licenciaVence
        ? `${hola}, tu licencia de giro ${loc} ${l.licenciaVence < hoyISO() ? "venció" : "vence"} el ${fechaBonita(l.licenciaVence)}. ¿Me mandas foto de la renovación cuando la tengas, por favor? Gracias.`
        : `${hola}, ¿cómo vas con la licencia de giro ${loc}? Cuando la tengas, mándame una foto por aquí, por favor. Gracias.`;
    case "luz":
      return `${hola}, ¿me mandas foto del último recibo de luz pagado ${loc}, por favor? Gracias.`;
    case "documentos":
      return `${hola}, para completar tu expediente ${loc} me falta:\n${docsQuePide(c).filter(d => !["pagRenta", "contrato"].includes(d.id)).map(d => "• " + d.nombre).join("\n")}\n¿Me lo mandas por aquí, por favor? Gracias.`;
    case "ine":
      return `${hola}, en tu expediente ${loc} aparece una INE vencida (tuya o de tu obligado solidario). ¿Me mandas foto de la INE vigente, por favor? Gracias.`;
    default:
      return `${hola}, `;
  }
}
function avisoWA(cid, tipo) {
  const c = E.contratos.find(x => x.id === cid);
  if (tipo === "renovar") return precioRenovacion(cid, true); // primero el precio nuevo
  whatsapp(c.inquilino.tel, mensajeAviso(cid, tipo));
}
// Precio de la renovación: se guarda en el contrato y sale en el mensaje de WhatsApp y en el contrato nuevo.
function precioRenovacion(cid, mandar) {
  const c = E.contratos.find(x => x.id === cid); if (!c) return;
  hoja(`<form id="fren" class="rapido">
    <input id="rmonto" class="rap-monto" name="monto" type="text" inputmode="decimal" placeholder="$0" autocomplete="off" aria-label="Renta del nuevo contrato" value="${rentaRenovar(c)}" required>
    <div class="sub">Renta al mes del nuevo contrato</div>
    <div class="dato"><span>Renta de hoy</span>${pesos(c.renta)}</div>
    <div class="dato"><span>Sugerida (más inflación)</span>${pesos(rentaSugerida(c))}</div>
    <p class="sub" style="font-weight:400">Sale en el mensaje de WhatsApp y en el contrato nuevo.</p>
    <button class="btn${mandar ? " wa" : ""}">${mandar ? ic("wa") + "Guardar y mandar WhatsApp" : "Guardar"}</button></form>`, "Precio de renovación");
  $("#fren").onsubmit = async ev => {
    ev.preventDefault();
    const monto = Number(String($("#rmonto").value).replace(/[^\d.]/g, "")) || 0;
    if (!monto) return alert("Pon la renta nueva.");
    c.rentaRenovacion = monto;
    if (mandar) whatsapp(c.inquilino.tel, mensajeAviso(cid, "renovar")); // antes de guardar, para que el celular no lo bloquee
    await guardar(); cerrarHoja(); render();
  };
}
// Menú de mensajes listos desde la ficha del local.
function mensajesWA(cid) {
  const c = E.contratos.find(x => x.id === cid), l = local(c.localId);
  const ops = [];
  if (atrasos(c).length) ops.push(["atraso", "Recordar renta pendiente"]);
  if (docsQuePide(c).length) ops.push(["documentos", "Pedir documentos que faltan"]);
  if (ineVencida(c)) ops.push(["ine", "Pedir INE vigente"]);
  ops.push(["renovar", "Avisar renovación de contrato"], ["libre", "Mensaje libre"]);
  hoja(`<p class="sub">Se abre WhatsApp con el mensaje listo; lo puedes cambiar antes de enviar.</p>` +
    ops.map(([t, txt]) => `<button class="btn wa" onclick="avisoWA('${cid}','${t}')">${ic("wa")}${txt}</button>`).join(""), "Mensaje a " + c.inquilino.nombre);
}
// Recordatorios del mes: a todos los que no han pagado (antes de la fecha: «vence el…»; después: «venció el…»).
const mesParaRecordar = () => (new Date().getDate() >= 25 ? sumarMeses(mesActual(), 1) : mesActual());
const sinPagar = mes => activos().filter(c => mesesCobro(c, mes).includes(mes)).map(c => cargo(c, mes)).filter(x => x.estado !== "Pagado");
const porRecordar = mes => sinPagar(mes).filter(x => !((E.recordados || {})[mes] || []).includes(x.contrato.id));
function mensajeRecordatorio(c, mes) {
  const x = cargo(c, mes), l = local(c.localId), hola = `Hola ${c.inquilino.nombre.split(" ")[0]}`;
  return x.estado === "Atrasado"
    ? `${hola}. Buen día. ¿Cómo estás? Te recuerdo que la renta de ${nombreMes(mes)} del local ${l.numero} (${pesos(x.saldo)}) venció el ${fechaBonita(esNotario(c) ? x.limite : x.fecha)}. ¿Me confirmas tu pago, por favor? Gracias.`
    : `${hola}. Buen día. ¿Cómo estás? Te recuerdo que tu renta de ${nombreMes(mes)} del local ${l.numero} (${pesos(x.saldo)}) vence el ${fechaBonita(esNotario(c) ? x.limite : x.fecha)}. Gracias.`;
}
async function recordarMes(cid, mes) {
  const c = E.contratos.find(x => x.id === cid);
  whatsapp(c.inquilino.tel, mensajeRecordatorio(c, mes));
  E.recordados = E.recordados || {};
  const ya = (E.recordados[mes] = E.recordados[mes] || []);
  if (!ya.includes(cid)) ya.push(cid);
  await guardar(); render();
}
function vRecordatorios(arg) {
  const mes = /^\d{4}-\d{2}$/.test(arg || "") ? arg : mesParaRecordar();
  const xs = sinPagar(mes), ya = (E.recordados || {})[mes] || [];
  const sinTel = xs.filter(x => !x.contrato.inquilino.tel).length;
  pantalla("Recordatorios", nombreMes(mes), `
    <div class="mesnav"><a href="#/recordatorios/${sumarMeses(mes, -1)}" aria-label="Mes anterior"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></a><b>${nombreMes(mes)}</b><a href="#/recordatorios/${sumarMeses(mes, 1)}" aria-label="Mes siguiente">${ic("flecha")}</a></div>
    <div class="kpi"><span>Faltan por recordar</span><b>${xs.filter(x => !ya.includes(x.contrato.id)).length} de ${xs.length}</b><span>Toca «Mandar» y se abre WhatsApp con el mensaje listo.</span></div>
    ${sinTel ? `<div class="card aviso">${sinTel} sin teléfono: WhatsApp te pedirá elegir el chat. Captura su teléfono en «Editar datos del inquilino» para que sea un solo toque.</div>` : ""}
    <div class="card">${xs.length ? xs.map(x => {
      const c = x.contrato, l = local(c.localId), hecho = ya.includes(c.id);
      return `<div class="fila">${giroIcono(c.giro || l.giro, l)}<div><b>${esc(c.inquilino.nombre)} · ${esc(l.numero)}</b><small>${pesos(x.saldo)} · ${x.estado === "Atrasado" ? "venció" : "vence"} ${fechaBonita(x.fecha)}</small></div>
        <button class="btn ${hecho ? "sec" : "wa"} chico rec-btn" onclick="recordarMes('${c.id}','${mes}')" aria-label="${hecho ? "Mandar otra vez" : "Mandar"} recordatorio a ${esc(c.inquilino.nombre)}">${hecho ? "✓ Enviado" : ic("wa") + "Mandar"}</button></div>`;
    }).join("") : '<div class="vacio">Todos pagaron 🎉</div>'}</div>`, "#/pagos/" + mes);
}
function recordatorioWA(cid, mes) {
  const c = E.contratos.find(x => x.id === cid), x = cargo(c, mes), l = local(c.localId);
  whatsapp(c.inquilino.tel, `Hola ${c.inquilino.nombre.split(" ")[0]}. Buen día. ¿Cómo estás? Te recuerdo que la renta de ${nombreMes(mes)} del local ${l.numero} (${pesos(x.saldo)}) venció el ${fechaBonita(esNotario(c) ? x.limite : x.fecha)}. ¿Me confirmas tu pago, por favor? Gracias.`);
}

/* ================= Hoja (ventana de abajo) y formularios ================= */
function hoja(html, titulo) {
  $("#hoja-tit").textContent = titulo || "";
  $("#hoja-cuerpo").innerHTML = html;
  // Capturas con monto (teclado de números): la hoja ocupa toda la pantalla para ver las categorías arriba del teclado (Sandra, 28 nov 2026).
  $("#hoja").classList.toggle("alto", html.includes('class="rap-monto"'));
  // Paloma verde arriba para guardar, además del botón de abajo (Sergio, 28 nov 2026)
  const f = $("#hoja-cuerpo form"); $("#hoja-ok").hidden = !(f && f.querySelector("button:not([type=button])"));
  $("#velo").classList.add("on");
  document.documentElement.classList.add("con-hoja"); // la pantalla de atrás no se mueve (Sandra, 28 nov 2026)
  pintarMiniaturas($("#hoja-cuerpo"));
}
function guardarHoja() { const f = $("#hoja-cuerpo form"); if (f) f.requestSubmit(); }
function cerrarHoja() { pararVoz(); $("#velo").classList.remove("on"); document.documentElement.classList.remove("con-hoja"); }

// campos: [clave, etiqueta, tipo, opciones]
function formulario(titulo, campos, valores, alGuardar) {
  const html = campos.map(([k, et, tipo = "text", ops]) => {
    const v = valores[k] ?? "";
    if (tipo === "select") return `<label>${et}<select name="${k}">${ops.map(o => { const [val, txt] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(val)}" ${val == v ? "selected" : ""}>${esc(txt)}</option>`; }).join("")}</select></label>`;
    if (tipo === "textarea") return `<label>${et}<textarea name="${k}" rows="${ops || 4}">${esc(v)}</textarea></label>`;
    if (tipo === "dibujo") return selectorDibujo(k, v, true);
    const extra = tipo === "number" ? ' inputmode="decimal" step="any"' : tipo === "tel" ? ' inputmode="tel"' : "";
    return `<label>${et}<input name="${k}" type="${tipo}" value="${esc(v)}"${extra}></label>`;
  }).join("");
  hoja(`<form id="f">${html}<button class="btn">Guardar</button></form>`, titulo);
  if ($("#dibGrid")) activarSelector();
  $("#f").onsubmit = async ev => {
    ev.preventDefault();
    const datos = Object.fromEntries(new FormData(ev.target));
    for (const [k, , tipo] of campos) if (tipo === "number") datos[k] = datos[k] === "" ? "" : Number(datos[k]);
    if ((await alGuardar(datos)) === false) return;
    await guardar(); cerrarHoja(); render();
  };
}

/* ================= Pantallas ================= */
const chip = ([t, c]) => `<span class="chip c-${c}">${esc(t)}</span>`;
function pantalla(titulo, sub, cuerpo, atras) {
  $("#tit").textContent = titulo;
  $("#sub").textContent = sub || "";
  $("#atras").style.display = atras ? "" : "none";
  $("#atras").onclick = () => (atras === true ? history.back() : (location.hash = atras));
  $("#main").innerHTML = cuerpo;
  pintarMiniaturas($("#main"));
}

// Saludo de broma que sale una sola vez; la × lo quita para siempre (Sergio, 28 nov 2026).
async function quitarSaludo() { E.saludoVisto = true; await guardar(); render(); }
function vInicio(arg) {
  const mes = /^\d{4}-\d{2}$/.test(arg || "") ? arg : mesActual();
  const cs = activos().filter(c => mesesCobro(c).includes(mes)).map(c => cargo(c, mes));
  const esperado = cs.reduce((s, x) => s + x.total, 0), cobrado = cs.reduce((s, x) => s + Math.min(x.pagado, x.total), 0);
  const pct = esperado ? Math.round((cobrado / esperado) * 100) : 0;
  const rent = E.locales.filter(l => l.estado === "rentado").length, vac = E.locales.filter(l => l.estado === "vacio").length;
  const hoy = new Date(), fechaHoy = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"][hoy.getDay()] + " " + hoy.getDate() + " de " + MESES[hoy.getMonth()];
  const A = alertas();
  // Cuánto debería haber en el banco este mes: cobrado − gastos − personal − préstamos (+ abonos de préstamos que regresaron).
  const cm = cierreDe(mes), enMes = f => (f || "").startsWith(mes);
  // Préstamo = lo que pagaste este mes de tus deudas (no es ingreso).
  // Préstamo = lo que aún debes al cierre de este mes (acumulado de todas las deudas); sale cada mes hasta liquidarse y no afecta otros saldos (Sandra, 9 dic 2026).
  const finMes = mes + "-31";
  const pagoPrestamos = (E.prestamos || []).filter(x => (x.fecha || "") <= finMes).reduce((t, x) => t + Math.max(0, Number(x.monto || 0) - (x.abonos || []).filter(a => (a.fecha || "") <= finMes).reduce((u, a) => u + Number(a.monto || 0), 0)), 0);
  // Bancos: los abonos bajan el banco; lo personal (gastos personales) es solo informativo (Sandra, 8 dic 2026).
  // Total (antes Bancos): cobrado + Pago Sandy − gastos − reparaciones; lo personal y el acumulado de préstamos son informativos.
  const abonosMes = (E.prestamos || []).flatMap(x => x.abonos || []).filter(a => enMes(a.fecha)).reduce((t, a) => t + Number(a.monto || 0), 0);
  const banco = cm.ingresos + abonosMes - cm.gastos - cm.reparaciones; // Total = cobrado + Pago Sandy − gastos (Sandra, 9 dic 2026)
  pantalla("Hola, " + E.ajustes.arrendador.split(" ")[0], fechaHoy + " · " + rent + " de " + E.locales.length + " rentados", `
    ${selectorMeses(mes)}
    <div class="kpis cinco">
      <a class="kpi" href="#/pagos/${mes}"><span>Cobrados</span><b>${pesos(cm.ingresos)}</b></a>
      <a class="kpi" href="#/gastos"><span>Gastos</span><b>${pesos(cm.gastos + cm.reparaciones)}</b></a>
      <a class="kpi" href="#/personales/${mes}"><span>Personal</span><b>${pesos(cm.personales)}</b></a>
      <a class="kpi" href="#/prestamos"><span>Préstamo</span><b>${pesos(pagoPrestamos)}</b></a>
      <a class="kpi banco" href="#/cierre/${mes}" style="background:linear-gradient(135deg,var(--p-menta),var(--p-turq));text-align:center"><span>Total</span><b class="${banco < 0 ? "rojo" : ""}">${pesos(banco)}</b></a>
    </div>
    <div class="cuatro"><a class="btn" href="#/pagos/${mes}">${ic("pago")}Pago</a><button class="btn sec" onclick="movimiento('gasto')">${ic("gasto")}Gasto</button>
      <button class="btn sec" onclick="movimiento('personal')">${ic("gasto")}Personal</button><button class="btn sec" onclick="movimiento('prestamo')">${ic("mas")}Préstamo</button></div>
    ${guiaArranque()}
    <h2>Hoy hay que ver ${A.length ? "(" + A.length + ")" : ""}</h2>
    ${listaAlertas(A)}
  `);
  if (!E.saludoVisto) {
    $("#tit").innerHTML = `Hola, Chacha pendeja <button type="button" class="saludo-x" onclick="quitarSaludo()" aria-label="Quitar saludo">×</button>`;
  }
}

// Mes en Inicio con flechas, igual que en Pagos (Sandra, 1 dic 2026).
function selectorMeses(mes) {
  return `<div class="mesnav"><a href="#/inicio/${sumarMeses(mes, -1)}" aria-label="Mes anterior"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></a><b>${nombreMes(mes)}</b><a href="#/inicio/${sumarMeses(mes, 1)}" aria-label="Mes siguiente">${ic("flecha")}</a></div>`;
}

// Guía para los primeros días: se oculta sola cuando todo está listo.
function guiaArranque() {
  const rentados = E.locales.filter(l => l.estado === "rentado");
  const faltan = rentados.filter(l => !contratoActivo(l.id));
  const drv = driveConectado();
  if (!faltan.length && drv) return "";
  const listos = rentados.length - faltan.length, pct = rentados.length ? Math.round((listos / rentados.length) * 100) : 100;
  const paso = (ok, texto, ir) => `<a class="guia-paso${ok ? " ok" : ""}" href="${ir}"><span class="guia-check">${ok ? '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>' : ""}</span><span>${texto}</span>${ok ? "" : ic("flecha")}</a>`;
  const sig = faltan[0];
  return `<section class="guia"><b>Para arrancar</b>
    ${paso(drv, "Conecta tu Google Drive", "#/drive")}
    ${paso(!faltan.length, `Captura a tus inquilinos · ${listos} de ${rentados.length}`, sig ? "#/rentar/" + sig.id + "?existente=1" : "#/locales")}
    <div class="barra"><i style="width:${pct}%"></i></div>
    ${sig ? `<a class="btn chico" href="#/rentar/${sig.id}?existente=1">${ic("mas")}Capturar el siguiente: ${esc(nombreLocal(sig))}</a>` : ""}
  </section>`;
}

let filtroLocales = "todos";
// Plazas desplegadas; se recuerda en este aparato.
const plazasAbiertas = new Set((() => { try { return JSON.parse(localStorage.getItem("plazasAbiertas") || "[]"); } catch (e) { return []; } })());
function plazaAbierta(id, abierta) {
  if (filtroLocales !== "todos" || location.hash.startsWith("#/vacios")) return;
  abierta ? plazasAbiertas.add(id) : plazasAbiertas.delete(id);
  try { localStorage.setItem("plazasAbiertas", JSON.stringify([...plazasAbiertas])); } catch (e) {}
}
function vLocales(soloVacios) {
  const debeL = l => { const c = contratoActivo(l.id); return !!(c && atrasos(c).length); };
  const vacioL = l => l.estado === "vacio" || l.estado === "venta";
  const pasa = l => soloVacios || filtroLocales === "vacios" ? vacioL(l) : filtroLocales === "deben" ? debeL(l) : true;
  const nDeben = E.locales.filter(debeL).length, nVac = E.locales.filter(vacioL).length;
  const grupos = E.plazas.map(p => {
    const ls = E.locales.filter(l => l.plazaId === p.id && pasa(l));
    if (!ls.length) return "";
    const r = ls.filter(l => l.estado === "rentado").length;
    const abierta = soloVacios || filtroLocales !== "todos" || plazasAbiertas.has(p.id);
    return `<details class="card plaza-d" ${abierta ? "open" : ""} ontoggle="plazaAbierta('${p.id}',this.open)"><summary class="plaza-cab"><span><b>${esc(p.nombre)}</b><small>${ls.length} ${ls.length === 1 ? "local" : "locales"}${soloVacios ? "" : " · " + r + (r === 1 ? " rentado" : " rentados")}</small></span>${ic("flecha")}</summary>
      ${ls.map(l => {
        const c = contratoActivo(l.id);
        const sub = [l.nivel, c ? c.inquilino.nombre : ""].filter(Boolean).join(" · ");
        const est = estadoLocal(l);
        if (est[0] === "Atrasado") est[0] = "Debe " + pesos(atrasos(c).reduce((s, x) => s + x.saldo, 0));
        return `<a class="fila" href="${soloVacios ? "#/rentar/" + l.id : "#/local/" + l.id}">${giroIcono(l.giro, l)}<div><b>${esc(l.numero)}${l.giro ? " · " + esc(l.giro) : ""}</b><small>${esc(sub)}</small></div>${chip(est)}</a>`;
      }).join("")}</details>`;
  }).join("");
  pantalla(soloVacios ? "Elige el local" : "Locales", soloVacios ? "Locales disponibles" : E.plazas.length + " plazas",
    (soloVacios ? "" : `<label class="buscar">${ic("buscar")}<input placeholder="Buscar local o inquilino" aria-label="Buscar local o inquilino" oninput="filtrar(this.value)"></label>
      <div class="filtros">${[["todos", "Todos"], ["deben", `Deben (${nDeben})`], ["vacios", `Vacíos (${nVac})`]].map(([k, t]) => `<button class="${filtroLocales === k ? "on" : ""}" onclick="filtroLocales='${k}';render()">${t}</button>`).join("")}</div>`) +
    (grupos || '<div class="card vacio">Nada por aquí</div>') +
    (soloVacios ? "" : `<button class="btn sec" onclick="nuevoLocal()">${ic("mas")}Agregar local</button>`), soloVacios ? "#/inicio" : false);
}
function filtrar(q) {
  q = q.toLowerCase();
  document.querySelectorAll("#main .fila").forEach(f => (f.style.display = f.textContent.toLowerCase().includes(q) ? "" : "none"));
  // Al buscar se abren las plazas que tienen resultados
  document.querySelectorAll("#main .plaza-d").forEach(d => {
    const hay = [...d.querySelectorAll(".fila")].some(f => f.style.display !== "none");
    d.style.display = hay ? "" : "none";
    if (q) d.open = hay;
  });
}

function vLocal(id) {
  const l = local(id);
  if (!l) return (location.hash = "#/locales");
  const p = plaza(l.plazaId), c = contratoActivo(id);
  let h = `<div class="card"><div class="plaza">${giroIcono(l.giro, l)}${esc(l.numero)}${l.giro ? " · " + esc(l.giro) : ""} ${chip(estadoLocal(l))}</div>
    <div class="dato"><span>Plaza</span>${esc(p.nombre)}</div><div class="dato"><span>Nivel</span>${esc(l.nivel || "—")}</div>
    ${l.notas ? `<div class="dato"><span>Notas</span>${esc(l.notas)}</div>` : ""}
    <button class="btn sec chico" onclick="editarLocal('${id}')">Editar local</button></div>`;

  if (!c) {
    if (l.estado === "rentado") h += `<div class="card aviso">Este local está rentado pero aún no tiene los datos del inquilino.</div><a class="btn" href="#/rentar/${id}?existente=1">Capturar inquilino actual</a>`;
    else h += `<a class="btn" href="#/rentar/${id}">Rentar este local</a>`;
    h += `<button class="btn sec" onclick="whatsappRequisitos()">Mandar requisitos por WhatsApp</button>`;
  } else {
    const fin = finC(c), dias = diasEntre(hoyISO(), fin);
    const at = atrasos(c);
    const iniciales = c.inquilino.nombre.split(" ").filter(Boolean).slice(0, 2).map(x => x[0]).join("").toUpperCase();
    const debe = at.reduce((s, x) => s + x.saldo, 0);
    h += `<div class="card"><div class="persona"><span class="avatar">${esc(iniciales)}</span><div><b>${esc(c.inquilino.nombre)}</b><small><a href="tel:${esc(c.inquilino.tel)}">${esc(c.inquilino.tel)}</a>${c.fiador.nombre ? " · Fiador: " + esc(c.fiador.nombre) : ""}</small></div></div>
      <div class="cifras"><div><span>Renta</span><b>${pesos(c.renta)}</b></div><div><span>Paga el</span><b>día ${c.diaPago}</b></div><div><span>Debe</span><b class="${debe ? "rojo" : ""}">${pesos(debe)}</b></div></div>
      ${(r => `<div class="dato"><span>Calificación<small>${esc(r.texto)}</small></span>${chip(r.k)}</div>`)(calificacion(c))}
      ${c.inquilino.correo ? `<div class="dato"><span>Correo</span>${esc(c.inquilino.correo)}</div>` : ""}
      ${c.inquilino.rfc ? `<div class="dato"><span>RFC</span>${esc(c.inquilino.rfc)} · ${esc(c.inquilino.tipo)}</div>` : ""}
      <div class="dato"><span>Contrato</span>${fechaBonita(c.inicio)} a ${fechaBonita(fin)}</div>
      <div class="dato"><span>Propietaria</span>${esc(propietariaDe(c))}</div>
      ${c.iva === "Sí" ? `<div class="dato"><span>Renta</span>${pesos(c.renta)} más IVA</div>` : ""}
      <div class="dos"><button class="btn" onclick="registrarPago('${c.id}')">Registrar pago</button><button class="btn wa" onclick="mensajesWA('${c.id}')">${ic("wa")}WhatsApp</button></div>
      <button class="btn sec chico" onclick="editarContrato('${c.id}')">Editar datos del inquilino</button></div>`;

    // Pagos del contrato (antes del expediente: Sandra, 29 nov 2026)
    const meses = mesesCobro(c).reverse().slice(0, 12);
    h += `<h2>Pagos</h2><div class="card">${meses.length ? meses.map(m => {
      const x = cargo(c, m);
      return `<div class="fila" onclick="detalleCargo('${c.id}','${m}')"><div>${nombreMes(m)}<small>${x.pagado ? "Pagó " + pesos(x.pagado) : "Vence " + fechaBonita(x.fecha)}</small></div>${chip([x.estado, x.estado === "Pagado" ? "v" : x.estado === "Atrasado" ? "r" : "a"])}</div>`;
    }).join("") : '<div class="vacio">Aún no hay meses por cobrar</div>'}</div>`;

    // Expediente
    h += `<h2>Expediente · ${DOCS_EXPEDIENTE.length - expedienteFaltan(c).length} de ${DOCS_EXPEDIENTE.length}</h2><div class="card">` +
      DOCS_EXPEDIENTE.map(d => {
        const x = (c.docs && c.docs[d.id]) || {};
        let extra = "";
        if (d.vigencia && x.vigencia) extra = ` · vigencia ${x.vigencia}`;
        if (d.fecha && x.fecha) extra = ` · ${fechaBonita(x.fecha)}`;
        return `<div class="doc"><div class="chk"><span>${esc(d.nombre)}<small>${extra}</small></span><span class="acc">
          ${d.foto && !esINE(d.id) && cabeFoto(d.id, x.fotos) ? `<button class="cam" onclick="fotoDoc('${c.id}','${d.id}')" aria-label="Foto de ${esc(d.nombre)}">${ic("foto")}</button>` : ""}
          <input type="checkbox" ${x.ok ? "checked" : ""} onchange="marcarDoc('${c.id}','${d.id}',this.checked)" aria-label="Entregado"></span></div>
          ${esINE(d.id) ? casillasINE(x.frente || x.vuelta ? x : { frente: (x.fotos || [])[0], vuelta: (x.fotos || [])[1] }, "fotoINEDoc.bind(null,'" + c.id + "','" + d.id + "')") : x.fotos && x.fotos.length ? `<div class="fotos">${miniaturas(x.fotos)}</div>` : ""}</div>`;
      }).join("") + `</div>`;

    // Contrato
    h += `<h2>Contrato</h2><div class="card">
      <div class="dos"><button class="btn sec chico" onclick="compartirContrato('${c.id}')">${ic("pdf")}Contrato PDF</button><button class="btn sec chico" onclick="compartirPagares('${c.id}')">${ic("pdf")}Pagarés PDF</button></div>
      <div class="dato"><span>${c.rentaRenovacion ? "Renta para renovar" : "Renta sugerida al renovar"}</span><b>${pesos(rentaRenovar(c))}</b></div>
      <button class="btn sec chico" onclick="precioRenovacion('${c.id}')">Poner precio de renovación</button>
      <button class="btn wa chico" onclick="avisoWA('${c.id}','renovar')">${ic("wa")}Mandar aviso de renovación por WhatsApp</button>
      ${dias <= E.ajustes.avisoRenovacion ? `<div class="aviso">Vence en ${dias} días</div>` : ""}
      <div class="dos"><button class="btn sec chico" onclick="renovar('${c.id}')">Renovar</button><button class="btn sec chico" onclick="terminar('${c.id}')">Terminar contrato</button></div></div>`;

    // Depósito
    h += `<h2>Depósito</h2><div class="card">
      <div class="dato"><span>Recibido</span>${pesos(c.depositoRecibido ?? c.deposito)}</div>
      ${c.depositoDescuentos ? `<div class="dato"><span>Descuentos</span>${pesos(c.depositoDescuentos)}</div>` : ""}
      <button class="btn sec chico" onclick="editarDeposito('${c.id}')">Editar depósito</button></div>`;

  }

  // Medidas del local: m² y plano en PDF o foto (Sergio, 29 nov 2026: «Agregar sección para subir PDF de cada local con sus medidas y otro campo para poner m2»).
  h += `<h2>Medidas y plano</h2><div class="card">
    <label>m² del local<input type="text" inputmode="decimal" value="${esc(l.m2 || "")}" placeholder="Ej. 45.5" aria-label="m² del local" onchange="m2Local('${id}',this.value)"></label>
    <div class="sub">Plano con medidas (PDF o foto)</div>
    <div class="fotos">${miniaturas(l.plano)}${botonFoto("planoLocal", l.plano, `fotoLocal('${id}','plano')`, "Agregar plano del local")}</div></div>`;
  // Documentos para su licencia (Sandra los junta y los manda por WhatsApp; no se da seguimiento)
  const fl = l.fotosLicencia || [];
  h += `<h2>Documentos para su licencia</h2><div class="card">
    <div class="sub">3 fotos del local: frente y los dos costados, que se vean los vecinos</div>
    <div class="fotos">${miniaturas(fl)}${botonFoto("fotosLicencia", fl, `fotoLocal('${id}','fotosLicencia')`, "Agregar foto para licencia")}</div>
    ${c ? `<button class="btn wa" onclick="docsLicencia('${c.id}')">${ic("wa")}Mandar documentos por WhatsApp</button>` : ""}</div>`;
  // Fotos del local
  h += `<h2>Fotos del local</h2><div class="card">
    <div class="sub">Al entregarlo</div><div class="fotos">${miniaturas(l.fotosEntrega)}${botonFoto("fotosEntrega", l.fotosEntrega, `fotoLocal('${id}','fotosEntrega')`)}</div>
    <div class="sub">Al recibirlo</div><div class="fotos">${miniaturas(l.fotosRecepcion)}${botonFoto("fotosRecepcion", l.fotosRecepcion, `fotoLocal('${id}','fotosRecepcion')`)}</div></div>`;

  // Reparaciones
  const reps = E.reparaciones.filter(r => r.localId === id);
  h += `<h2>Reparaciones</h2><div class="card">${reps.map(r => `<div class="fila" onclick="editarReparacion('${r.id}')"><div>${esc(r.titulo)}<small>${fechaBonita(r.fecha)} · ${esc(r.proveedor || "")} · ${pesos(r.costo)}</small></div>${chip([r.estado, r.estado === "Terminada" ? "v" : "a"])}</div>`).join("")}
    <button class="btn sec chico" onclick="editarReparacion('', '${id}')">${ic("mas")}Agregar reparación</button></div>`;

  // Historial
  const viejos = E.contratos.filter(x => x.localId === id && x.terminado);
  if (viejos.length) h += `<h2>Inquilinos anteriores</h2><div class="card">${viejos.map(x => `<div class="fila"><div>${esc(x.inquilino.nombre)}<small>${fechaBonita(x.inicio)} → ${fechaBonita(x.terminado)} · ${pesos(x.renta)}</small></div></div>`).join("")}</div>`;

  pantalla(nombreLocal(l), p.nombre, h, "#/locales");
}

let filtroPagos = "cobrar";
function vPagos(mes) {
  mes = mes || mesActual();
  const todos = activos().filter(c => mesesCobro(c, mes).includes(mes)).map(c => cargo(c, mes));
  const orden = { Atrasado: 0, Parcial: 1, Pendiente: 2, Pagado: 3 };
  todos.sort((a, b) => orden[a.estado] - orden[b.estado] || a.fecha.localeCompare(b.fecha));
  const porCobrar = todos.filter(x => x.estado !== "Pagado"), pagados = todos.filter(x => x.estado === "Pagado");
  const cs = filtroPagos === "cobrar" ? porCobrar : pagados;
  // Cobrado = todo lo que entró por las rentas del mes, aunque paguen de más (mes y depósito) (Sandra, 29 nov 2026). Falta = lo que aún deben.
  const total = todos.reduce((s, x) => s + x.total, 0), cobrado = todos.reduce((s, x) => s + x.pagado, 0), falta = todos.reduce((s, x) => s + Math.max(0, x.saldo), 0);
  // Atrasos: pagos recibidos este mes de meses anteriores (los que debían y ya pagaron).
  const atrasos = E.pagos.filter(p => (p.fecha || "").startsWith(mes) && p.mes && p.mes < mes && E.contratos.some(c => c.id === p.contratoId)).sort((a, b) => b.fecha.localeCompare(a.fecha));
  const atr = todos.filter(x => x.estado === "Atrasado");
  const sinDatos = E.locales.filter(l => l.estado === "rentado" && !contratoActivo(l.id)).length;
  pantalla("Pagos", nombreMes(mes), `
    <div class="mesnav"><a href="#/pagos/${sumarMeses(mes, -1)}" aria-label="Mes anterior"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></a><b>${nombreMes(mes)}</b><a href="#/pagos/${sumarMeses(mes, 1)}" aria-label="Mes siguiente">${ic("flecha")}</a></div>
    <div class="kpi"><div class="dato" style="padding:0"><span>Cobrado</span><span>Falta</span></div><div class="dato" style="padding:0"><b style="font-size:24px">${pesos(cobrado)}</b><b class="${falta ? "rojo" : ""}" style="font-size:20px">${pesos(falta)}</b></div><div class="barra"><i style="width:${total ? Math.min(100, Math.round(((total - falta) / total) * 100)) : 0}%"></i></div></div>
    <div class="filtros"><button class="${filtroPagos === "cobrar" ? "on" : ""}" onclick="filtroPagos='cobrar';render()">Por cobrar (${porCobrar.length})</button><button class="${filtroPagos === "pagados" ? "on" : ""}" onclick="filtroPagos='pagados';render()">Pagados (${pagados.length})</button><button class="${filtroPagos === "atrasos" ? "on" : ""}" onclick="filtroPagos='atrasos';render()">Atrasos (${atrasos.length})</button></div>
    ${sinDatos ? `<div class="card aviso">${sinDatos} locales rentados aún sin datos del inquilino; no aparecen aquí.<a class="btn sec chico" href="#/locales">Capturarlos</a></div>` : ""}
    ${filtroPagos === "atrasos" ? `<div class="card">${atrasos.length ? atrasos.map(p => {
      const c = E.contratos.find(x => x.id === p.contratoId), l = local(c.localId) || {};
      return `<div class="fila" onclick="detalleCargo('${c.id}','${p.mes}')">${giroIcono(c.giro || l.giro, l)}<div><b>${esc(c.inquilino.nombre)} · ${esc(l.numero || "")}</b><small>Pagó ${nombreMes(p.mes)} el ${fechaBonita(p.fecha)}</small></div><b>${pesos(p.monto)}</b></div>`;
    }).join("") + `<div class="dato"><span>Total de atrasos cobrados</span><b>${pesos(atrasos.reduce((s, p) => s + Number(p.monto || 0), 0))}</b></div>` : '<div class="vacio">Nadie pagó atrasos este mes</div>'}</div>` :
    `<div class="card">${cs.length ? cs.map(x => {
      const c = x.contrato, l = local(c.localId);
      const sub = x.estado === "Pagado" ? "Pagó " + fechaBonita(x.pagos[x.pagos.length - 1].fecha) : x.pagado ? `Pagó ${pesos(x.pagado)} de ${pesos(x.total)}` : `${pesos(x.total)}<br>${fechaCorta(x.limite)}`;
      return `<div class="fila" onclick="detalleCargo('${c.id}','${mes}')">${giroIcono(c.giro || l.giro, l)}<div><b>${esc(c.inquilino.nombre)} · ${esc(l.numero)}</b><small>${esc(plaza(l.plazaId).nombre)} · ${sub}</small></div>${chip([x.estado, x.estado === "Pagado" ? "v" : x.estado === "Atrasado" ? "r" : "a"])}</div>`;
    }).join("") : `<div class="vacio">${filtroPagos === "cobrar" ? "Nada por cobrar" : "Aún no hay pagos"}</div>`}</div>`}
    ${porCobrar.length ? `<a class="btn wa" href="#/recordatorios/${mes}">${ic("wa")}Mandar recordatorios (${porCobrar.length})</a>` : ""}
    <a class="btn sec" href="#/calendario">${ic("cal")}Ver calendario de locales</a>
    <a class="btn sec" href="#/cierre">${ic("pdf")}Cierre de mes</a>
    <a class="btn sec" href="#/banco">${ic("banco")}Revisar con estado de cuenta</a>
  `);
}
// Nota directa por local y mes: no cambia el saldo, sale en la columna de notas del cierre (Sandra, 2 dic 2026).
const notaDe = (localId, mes) => ((E.notasCierre || []).find(n => n.localId === localId && n.mes === mes) || {}).texto || "";
function notaCierre(cid, mes) {
  const c = E.contratos.find(x => x.id === cid);
  formulario("Nota para el cierre de mes", [["mes", "Mes en el que sale", "month"], ["texto", "Nota", "textarea", 4]], { mes, texto: notaDe(c.localId, mes) }, d => {
    const m = /^\d{4}-\d{2}$/.test(d.mes) ? d.mes : mes, t = String(d.texto || "").trim();
    E.notasCierre = (E.notasCierre || []).filter(n => !(n.localId === c.localId && n.mes === m));
    if (t) E.notasCierre.push({ id: "N" + uid(), localId: c.localId, mes: m, texto: t });
  });
}
function detalleCargo(cid, mes) {
  const c = E.contratos.find(x => x.id === cid), x = cargo(c, mes), l = local(c.localId);
  hoja(`<div class="dato"><span>Local</span>${esc(nombreLocal(l))}</div>
    <div class="dato"><span>Renta</span>${pesos(x.renta)}</div>
    ${x.recargo ? `<div class="dato"><span>Recargo por atraso</span>${pesos(x.recargo)}</div>` : ""}
    <div class="dato"><span>Fecha de pago</span>${fechaBonita(x.fecha)}</div>
    <div class="dato"><span>Límite con gracia</span>${fechaBonita(x.limite)}</div>
    <div class="dato"><span>Pagado</span>${pesos(x.pagado)}</div>
    <div class="dato"><span>${x.saldo > 0 ? "Aún debe" : "Saldo"}</span><b class="${x.saldo > 0 ? "rojo" : ""}">${pesos(x.saldo)}</b></div>
    ${x.pagos.map(p => `<div class="card pago"><div class="dato"><span>${fechaBonita(p.fecha)} · ${esc(p.forma)}</span>${pesos(p.monto)}</div>
      ${p.foto ? miniaturas([p.foto]) : ""}
      <div class="tres"><button class="btn wa chico" onclick="reciboWA('${p.id}')">Recibo WhatsApp</button><button class="btn sec chico" onclick="reciboPDF('${p.id}')">Recibo PDF</button><button class="btn peligro chico" onclick="borrarPago('${p.id}')">Borrar</button></div>
      <button class="btn sec chico" onclick="editarPago('${p.id}')">✏️ Editar pago</button></div>`).join("")}
    ${x.saldo > 0 ? `<div class="dos"><button class="btn" onclick="registrarPago('${cid}','${mes}')">Registrar pago</button><button class="btn sec" onclick="abonar('${cid}','${mes}')">${ic("mas")}Abono</button></div>` : ""}
    ${x.saldo > 0 ? `<button class="btn sec" onclick="totalPagado('${cid}','${mes}')">✅ Total pagado (${pesos(x.saldo)})</button>` : ""}
    ${x.saldo > 0 ? `<button class="btn wa" onclick="recordarMes('${cid}','${mes}')">${ic("wa")}Recordarle por WhatsApp</button>` : ""}
    <button class="btn sec" onclick="notaCierre('${cid}','${mes}')">📝 Nota${notaDe(c.localId, mes) ? ": " + esc(notaDe(c.localId, mes)) : ""}</button>`, c.inquilino.nombre + " · " + nombreMes(mes));
}
// Lee el monto de la foto de un ticket o comprobante: el que va junto a TOTAL/IMPORTE/MONTO, o el más grande.
function montoDeTicket(texto) {
  const num = t => Number(t.replace(/[,\s]/g, "").replace(/\.(?=\d{3}\b)/g, ""));
  const montos = l => [...l.matchAll(/\$?\s?(\d{1,3}(?:[,.\s]\d{3})+(?:\.\d{2})?|\d+\.\d{2}|\d{3,6})(?!\d)/g)].map(m => num(m[1])).filter(n => n >= 50 && n < 1e6);
  const ls = sinAcento(texto.toUpperCase()).split("\n");
  for (const l of ls) if (/TOTAL|IMPORTE|MONTO|CANTIDAD|DEPOSITO|PAGO|ABONO|TRANSFERENCIA/.test(l) && !/SALDO/.test(l)) { const m = montos(l); if (m.length) return Math.max(...m); }
  const todos = ls.flatMap(montos);
  return todos.length ? Math.max(...todos) : 0;
}
// Abono: cuando no pagan completo. Monto a mano o de la foto del ticket; siempre muestra en rojo cuánto debe aún.
function abonar(cid, mes) {
  const c = E.contratos.find(x => x.id === cid), x = cargo(c, mes);
  let foto = "";
  hoja(`<form id="f">
    <div class="dato"><span>Debía</span><b class="rojo">${pesos(x.saldo)}</b></div>
    <button type="button" class="btn sec" id="bticket">${ic("foto")}Subir foto del ticket (lo sumo solo)</button><div id="vfoto" class="fotos"></div><p class="sub" id="lticket"></p>
    <label>Monto del abono<input name="monto" type="number" inputmode="decimal" step="any" required></label>
    <div class="dato"><span>Aún debe</span><b class="rojo" id="aundebe">${pesos(x.saldo)}</b></div>
    <label>Fecha<input name="fecha" type="date" value="${hoyISO()}" required></label>
    <label>Forma de pago<select name="forma"><option>Efectivo</option><option>Transferencia</option><option>Depósito</option></select></label>
    <button class="btn">Guardar abono</button></form>`, "Abono · " + c.inquilino.nombre);
  const campo = $("#f [name=monto]");
  const actualiza = () => { $("#aundebe").textContent = pesos(Math.max(0, x.saldo - (Number(campo.value) || 0))); };
  campo.oninput = actualiza;
  $("#bticket").onclick = async () => {
    const [id] = await pedirFotos(false); if (!id) return;
    foto = id; $("#vfoto").innerHTML = miniaturas([id]); pintarMiniaturas($("#vfoto"));
    $("#lticket").textContent = "Leyendo el ticket…";
    try {
      const w = await lector(); await w.setParameters({ tessedit_pageseg_mode: "3" });
      const { data } = await w.recognize(await imagenParaLeer(await leerFoto(id), 0, { largo: 2000, claro: 0.6 }));
      const m = montoDeTicket(data.text);
      if (m) { campo.value = m; actualiza(); $("#lticket").textContent = `Leí ${pesos(m)}. Confírmalo o corrígelo abajo.`; }
      else $("#lticket").textContent = "No pude leer el monto. Escríbelo abajo.";
    } catch (e) { $("#lticket").textContent = "No pude leer el ticket (¿sin internet?). Escribe el monto abajo."; }
  };
  $("#f").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target)), monto = Number(d.monto) || 0;
    if (!monto) return;
    if (!confirm(`¿Guardar abono de ${pesos(monto)}? Aún debería ${pesos(Math.max(0, x.saldo - monto))}.`)) return;
    const p = { id: "P" + uid(), contratoId: cid, mes, monto, fecha: d.fecha, forma: d.forma, nota: "Abono", foto };
    E.pagos.push(p); await guardar();
    const resta = cargo(c, mes).saldo;
    hoja(`<div class="ok">✅ Abono guardado: ${pesos(monto)}</div>
      <div class="dato"><span>Aún debe</span><b class="${resta ? "rojo" : ""}">${pesos(resta)}</b></div>
      <button class="btn wa" onclick="reciboWA('${p.id}')">Mandar recibo por WhatsApp</button>
      <button class="btn sec" onclick="cerrarHoja()">Listo</button>`, "Abono guardado");
    render();
  };
}
// Un toque: ya pagó lo que faltaba de ese mes (Sergio, 29 nov 2026: «un botón que diga "total pagado" y ya le pico yo ahí»).
async function totalPagado(cid, mes) {
  const c = E.contratos.find(x => x.id === cid), x = cargo(c, mes);
  if (!(x.saldo > 0)) return;
  if (cierreGuardado(mes) && !confirm(`${nombreMes(mes)} ya está cerrado. ¿Registrar el pago de todos modos?`)) return;
  const ult = x.pagos[x.pagos.length - 1], forma = ult ? ult.forma : "Transferencia";
  if (!confirm(`¿${c.inquilino.nombre} ya pagó lo que faltaba de ${nombreMes(mes)}?\n\nSe registra ${pesos(x.saldo)} hoy, en ${forma.toLowerCase()}.`)) return;
  E.pagos.push({ id: "P" + uid(), contratoId: cid, mes, monto: x.saldo, fecha: hoyISO(), forma, nota: x.pagado ? "Liquidó el mes" : "", foto: "" });
  await guardar(); detalleCargo(cid, mes); render();
}
function registrarPago(cid, mes) {
  const c = E.contratos.find(x => x.id === cid);
  if (!mes) { // el mes más viejo con saldo; si no hay, el actual
    const deuda = mesesCobro(c).map(m => cargo(c, m)).find(x => x.saldo > 0);
    mes = deuda ? deuda.mes : mesActual();
  }
  if (cierreGuardado(mes) && !confirm(`${nombreMes(mes)} ya está cerrado. ¿Registrar el pago de todos modos?`)) return;
  const x = cargo(c, mes);
  let foto = "";
  hoja(`<form id="f">
    <div class="dato"><span>${esc(c.inquilino.nombre)}</span>${esc(nombreLocal(local(c.localId)))}</div>
    <label>Mes que paga<input name="mes" type="month" value="${mes}"></label>
    <label>Monto<input name="monto" type="number" inputmode="decimal" step="any" value="${x.saldo || c.renta}" required></label>
    <label>Fecha en que pagó<input name="fecha" type="date" value="${hoyISO()}" required></label>
    <label>Forma de pago<select name="forma"><option>Transferencia</option><option>Efectivo</option><option>Depósito</option><option>Cheque</option></select></label>
    <label>Nota<input name="nota"></label>
    <button type="button" class="btn sec" id="bfoto">${ic("foto")}Foto del comprobante</button><div id="vfoto" class="fotos"></div>
    <button class="btn">Guardar pago</button></form>`, "Registrar pago");
  $("#bfoto").onclick = async () => { const [id] = await pedirFotos(false); if (id) { foto = id; $("#vfoto").innerHTML = miniaturas([id]); pintarMiniaturas($("#vfoto")); } };
  $("#f").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target));
    // Que no quede el mismo pago dos veces.
    if (E.pagos.some(x => x.contratoId === cid && x.mes === d.mes && Number(x.monto) === Number(d.monto) && x.fecha === d.fecha) && !confirm(`Ya hay un pago igual de ${c.inquilino.nombre}: ${pesos(d.monto)} de ${nombreMes(d.mes)}, el mismo día. ¿Registrar otro?`)) return;
    const p = { id: "P" + uid(), contratoId: cid, mes: d.mes, monto: Number(d.monto), fecha: d.fecha, forma: d.forma, nota: d.nota, foto };
    E.pagos.push(p);
    await guardar();
    hoja(`<div class="ok">✅ Pago guardado: ${pesos(p.monto)}</div>
      <button class="btn wa" onclick="reciboWA('${p.id}')">Mandar recibo por WhatsApp</button>
      <button class="btn sec" onclick="reciboPDF('${p.id}')">Recibo en PDF</button>
      <button class="btn sec" onclick="cerrarHoja()">Listo</button>`, "Pago guardado");
    render();
  };
}
// Editar un pago ya registrado: monto, fecha y forma (Sandra, 29 nov 2026: «Aqui agregar la opcion de editar»).
function editarPago(pid) {
  const p = E.pagos.find(x => x.id === pid); if (!p) return;
  const c = E.contratos.find(x => x.id === p.contratoId);
  const formas = ["Efectivo", "Transferencia", "Depósito"]; if (p.forma && !formas.includes(p.forma)) formas.push(p.forma);
  hoja(`<form id="fep"><label>Monto<input name="monto" type="number" inputmode="decimal" step="any" value="${esc(p.monto)}" required></label>
    <label>Fecha<input name="fecha" type="date" value="${esc(p.fecha)}" required></label>
    <label>Forma de pago<select name="forma">${formas.map(f => `<option${f === p.forma ? " selected" : ""}>${esc(f)}</option>`).join("")}</select></label>
    <button class="btn">Guardar cambios</button><button type="button" class="btn sec" onclick="detalleCargo('${p.contratoId}','${p.mes}')">Cancelar</button></form>`, "Editar pago · " + (c ? c.inquilino.nombre : ""));
  $("#fep").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target)), m = Number(d.monto);
    if (!(m > 0)) return alert("Escribe el monto.");
    Object.assign(p, { monto: m, fecha: d.fecha, forma: d.forma });
    await guardar(); render(); detalleCargo(p.contratoId, p.mes);
  };
}
async function borrarPago(pid) {
  if (!confirm("¿Borrar este pago?")) return;
  E.pagos = E.pagos.filter(p => p.id !== pid);
  await guardar(); cerrarHoja(); render();
}
function recordarTodos(mes) {
  const cs = activos().map(c => cargo(c, mes)).filter(x => x.estado === "Atrasado");
  hoja(`<p class="sub">Toca cada uno para abrir WhatsApp con el mensaje listo.</p>` + cs.map(x => {
    const c = x.contrato;
    return `<button class="btn wa" onclick="recordatorioWA('${c.id}','${mes}');this.classList.add('hecho')">${esc(c.inquilino.nombre)} · ${pesos(x.saldo)}</button>`;
  }).join(""), "Recordar atrasados");
}

/* ===== Rentar un local (nuevo inquilino o capturar el actual) ===== */
let borrador = null;
function vRentar(id, existente) {
  const l = local(id);
  if (!borrador || borrador.localId !== id) {
    borrador = {
      id: "C" + uid(), localId: id, existente, giro: l.giro, docs: {},
      inquilino: { nombre: "", tel: "", correo: "", domicilio: "", curp: "", rfc: "", tipo: "Persona física" },
      fiador: { nombre: "", tel: "", domicilio: "", curp: "" },
      renta: "", deposito: "", diaPago: 1, inicio: hoyISO(), meses: E.ajustes.mesesContrato, cobrarDesde: mesActual(),
    };
  }
  const b = borrador;
  const fotoBtn = (k, et) => {
    const fotos = b.docs[k]?.fotos || [];
    if (esINE(k)) return `<div class="doc"><div class="chk"><span>${et}</span><span>${b.docs[k]?.frente && b.docs[k]?.vuelta ? "✅" : ""}</span></div>
      ${casillasINE(b.docs[k], "fotoINEBorrador.bind(null,'" + k + "')")}</div>`;
    if (!cabeFoto(k, fotos)) return `<div class="doc"><div class="chk"><span>${et}</span><span>✅</span></div><div class="fotos">${miniaturas(fotos)}<button class="mas-foto" aria-label="Cambiar foto" onclick="borrador.docs['${k}'].fotos=[];fotoBorrador('${k}')">↺</button></div></div>`;
    return `<div class="doc"><div class="chk"><span>${et}</span><span>${fotos.length ? "✅" : ""}</span></div>
      <div class="fotos">${miniaturas(fotos)}<button class="mas-foto" aria-label="Agregar foto" onclick="fotoBorrador('${k}')">${ic("foto")}</button></div></div>`;
  };
  pantalla(existente ? "Capturar inquilino" : "Nuevo inquilino", nombreLocal(l) + (l.nivel ? " · " + l.nivel : ""), `
    <div class="pasos"><i class="on"></i><i class="${Object.keys(b.docs).length ? "on" : ""}"></i><i class="${b.inquilino.nombre ? "on" : ""}"></i><i></i></div>
    ${existente ? "" : `<div class="paso"><div class="n">1</div><div><b>Manda los requisitos</b><p>Por WhatsApp, con la lista de documentos.</p></div></div>
    <button class="btn wa" onclick="whatsappRequisitos()">${ic("wa")}Mandar requisitos por WhatsApp</button>`}
    <div class="paso"><div class="n">${existente ? 1 : 2}</div><div><b>Sube las fotos de sus documentos</b><p>Toma foto o elige de tu galería. Puedes hacerlo después.</p></div></div>
    <div class="card">${fotoBtn("ineInq", "INE del inquilino")}${fotoBtn("compInq", "Comprobante de domicilio del inquilino")}
    ${fotoBtn("ineFia", "INE del obligado solidario")}${fotoBtn("compFia", "Comprobante de domicilio del obligado solidario")}
    <button class="btn sec" onclick="leerINEs()">${ic("buscar")}Leer datos de las INE</button><p class="sub" id="ocr"></p></div>
    <div class="paso"><div class="n">${existente ? 2 : 3}</div><div><b>Revisa los datos</b><p>Corrige lo que haga falta.</p></div></div>
    <form id="fr" class="card">
      <div class="sub">Inquilino</div>
      <label>Nombre completo<input name="i_nombre" value="${esc(b.inquilino.nombre)}" required></label>
      <label>Teléfono (10 dígitos)<input name="i_tel" type="tel" inputmode="tel" value="${esc(b.inquilino.tel)}"></label>
      <label>Correo<input name="i_correo" type="email" value="${esc(b.inquilino.correo)}"></label>
      <label>Domicilio<input name="i_domicilio" value="${esc(b.inquilino.domicilio)}"></label>
      <label>CURP<input name="i_curp" value="${esc(b.inquilino.curp)}"></label>
      <label>Clave de elector (INE)<input name="i_clave" maxlength="18" autocapitalize="characters" value="${esc(b.inquilino.clave || "")}"></label>
      <label>RFC (si pide factura)<input name="i_rfc" value="${esc(b.inquilino.rfc)}"></label>
      <label>Tipo<select name="i_tipo">${["Persona física", "Empresa (persona moral)"].map(o => `<option ${o === b.inquilino.tipo ? "selected" : ""}>${o}</option>`).join("")}</select></label>
      <label>Giro del negocio<input name="giro" value="${esc(b.giro)}"></label>
      <div class="sub">Obligado solidario</div>
      <label>Nombre completo<input name="f_nombre" value="${esc(b.fiador.nombre)}"></label>
      <label>Teléfono<input name="f_tel" type="tel" inputmode="tel" value="${esc(b.fiador.tel)}"></label>
      <label>Domicilio<input name="f_domicilio" value="${esc(b.fiador.domicilio)}"></label>
      <label>CURP<input name="f_curp" value="${esc(b.fiador.curp)}"></label>
      <label>Clave de elector (INE)<input name="f_clave" maxlength="18" autocapitalize="characters" value="${esc(b.fiador.clave || "")}"></label>
      <div class="sub">Condiciones</div>
      <label>Renta mensual<input name="renta" type="number" inputmode="decimal" step="any" value="${b.renta}" required></label>
      <label>Depósito<input name="deposito" type="number" inputmode="decimal" step="any" value="${b.deposito}" placeholder="${existente ? "Igual a la renta" : "2 meses de renta"}"></label>
      <label>Día de pago (1 a 31)<input name="diaPago" type="number" inputmode="numeric" min="1" max="31" value="${b.diaPago}" required></label>
      <label>Inicio del contrato<input name="inicio" type="date" value="${b.inicio}" required></label>
      <label>Duración (meses)<input name="meses" type="number" inputmode="numeric" min="1" value="${b.meses}" required></label>
      <label>Empezar a cobrar en la app desde<input name="cobrarDesde" type="month" value="${b.cobrarDesde}" required></label>
      <button class="btn">${existente ? "Guardar inquilino" : "Guardar y hacer contrato"}</button>
    </form>`, "#/local/" + id);
  $("#fr").oninput = () => leerBorrador();
  $("#fr").onsubmit = async ev => {
    ev.preventDefault();
    leerBorrador();
    if (!existente) b.formato = "notario";
    if (!b.deposito) b.deposito = existente ? b.renta : 2 * b.renta;
    b.depositoRecibido = b.deposito;
    b.firma = hoyISO();
    b.fin = finContrato(b.inicio, b.meses);
    // Propietaria: la del último contrato de este local; si no hay, Sandra.
    const ant = E.contratos.filter(x => x.localId === id).pop();
    b.propietaria = existente ? (ant && ant.propietaria) || E.ajustes.arrendador : duenaDe(id);
    const { existente: _, ...c } = b;
    E.contratos.push(c);
    const l2 = local(id); l2.estado = "rentado"; l2.giro = b.giro;
    await guardar();
    borrador = null;
    location.hash = "#/local/" + id;
    if (!existente) setTimeout(() => hoja(`<div class="ok">✅ Inquilino guardado</div>
      <div class="paso"><div class="n">4</div><div><b>Contrato y pagarés</b><p>Se llenan solos. Compártelos o imprímelos para firmar.</p></div></div>
      <button class="btn" onclick="compartirContrato('${c.id}')">${ic("pdf")}Contrato PDF</button>
      <button class="btn" onclick="compartirPagares('${c.id}')">${ic("pdf")}Pagarés PDF</button>`, "Siguiente paso"), 200);
  };
}
function leerBorrador() {
  const d = Object.fromEntries(new FormData($("#fr")));
  const b = borrador;
  for (const k of ["nombre", "tel", "correo", "domicilio", "curp", "clave", "rfc", "tipo"]) if (d["i_" + k] !== undefined) b.inquilino[k] = d["i_" + k].trim();
  for (const k of ["nombre", "tel", "domicilio", "curp", "clave"]) b.fiador[k] = (d["f_" + k] || "").trim();
  Object.assign(b, { giro: d.giro, renta: Number(d.renta) || "", deposito: Number(d.deposito) || "", diaPago: Number(d.diaPago) || 1, inicio: d.inicio, meses: Number(d.meses) || 12, cobrarDesde: d.cobrarDesde });
}
async function fotoINEBorrador(k, lado) {
  if ($("#fr")) leerBorrador();
  const blob = await pedirUnaFoto();
  if (!blob) return;
  const msg = m => { const o = $("#ocr"); if (o) o.textContent = m; };
  msg("Acomodando la foto…");
  const x = (borrador.docs[k] = borrador.docs[k] || { ok: false, fotos: [] });
  const r = await acomodarINE(x, lado, blob);
  render();
  if (x.frente && x.vuelta) leerINEs(); // con los dos lados, se leen solas
  else msg(r === "ambos" ? "" : `Ahora sube la ${x.frente ? "vuelta" : "frente"} de la INE.`);
}
async function fotoBorrador(k) {
  if ($("#fr")) leerBorrador();
  const ids = (await pedirFotos((MAX_FOTOS[k] || 99) > 1)).slice(0, (MAX_FOTOS[k] || 99) - (borrador.docs[k]?.fotos || []).length);
  if (!ids.length) return;
  const d = (borrador.docs[k] = borrador.docs[k] || { ok: false, fotos: [] });
  d.fotos.push(...ids); d.ok = true;
  render();
}

/* ===== Lectura de INE (OCR en el celular) ===== */
let ocrListo = null;
function cargarOCR() {
  if (window.Tesseract) return Promise.resolve();
  if (ocrListo) return ocrListo;
  return (ocrListo = new Promise((ok, mal) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
    s.integrity = "sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F";
    s.crossOrigin = "anonymous";
    s.onload = ok; s.onerror = () => { ocrListo = null; mal(new Error("Sin internet")); };
    document.head.appendChild(s);
  }));
}
/* ===== Lectura de INE =====
   Cada foto se endereza (prueba 0°, 90°, 270° y 180°) y se lee varias veces con distinto contraste y acomodo;
   de cada lectura se sacan los datos y se escoge el mejor por campo. De la vuelta se usa el renglón de máquina
   (APELLIDO<APELLIDO<<NOMBRE), que casi no falla. La CURP se acepta solo si cuadra su dígito verificador. */
const CURP_DIC = "0123456789ABCDEFGHIJKLMNÑOPQRSTUVWXYZ";
const CURP_FORMA = /^[A-Z]{4}\d{6}[HM][A-Z]{5}[A-Z0-9]\d$/;
function curpValida(c) {
  if (!CURP_FORMA.test(c)) return false;
  let suma = 0;
  for (let i = 0; i < 17; i++) suma += CURP_DIC.indexOf(c[i]) * (18 - i);
  return (10 - (suma % 10)) % 10 === Number(c[17]);
}
// Confusiones típicas del lector, para letras y para números.
const A_LETRA = { 0: "O", 1: "I", 2: "Z", 4: "A", 5: "S", 6: "G", 8: "B" }, A_DIGITO = { O: "0", Q: "0", D: "0", U: "0", I: "1", L: "1", T: "1", J: "1", Z: "2", S: "5", G: "6", B: "8", A: "4" };
const PARECIDAS = { I: "JLT1", J: "I", L: "IT", T: "IL", O: "QD0", Q: "O", D: "O", M: "NH", N: "M", H: "MN", U: "V", V: "U", C: "G", G: "C", E: "F", F: "E", P: "R", R: "P", "0": "8", "8": "03", "3": "8", "1": "7", "7": "1", "5": "6", "6": "5" };
const ESTADOS_CURP = "AS BC BS CC CL CM CS CH DF DG GT GR HG JC MC MN MS NT NL OC PL QT QR SP SL SR TC TS TL VZ YN ZS NE".split(" ");
// La CURP leída debe parecer CURP de verdad: fecha posible, estado válido y consonantes donde van.
function curpCreible(c) {
  const mm = Number(c.slice(6, 8)), dd = Number(c.slice(8, 10));
  return CURP_FORMA.test(c) && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31 && ESTADOS_CURP.includes(c.slice(11, 13)) && /^[B-DF-HJ-NP-TV-Z]{3}$/.test(c.slice(13, 16)) && /^[AEIOUX]$/.test(c[1]);
}
function curpDeTexto(t) {
  const limpio = sinAcento(t.toUpperCase()).replace(/[^A-Z0-9\n]/g, "");
  const letras = [0, 1, 2, 3, 11, 12, 13, 14, 15], digitos = [4, 5, 6, 7, 8, 9, 17];
  const arreglar = w => {
    const c = [...w];
    for (const k of letras) c[k] = A_LETRA[c[k]] || c[k];
    for (const k of digitos) c[k] = A_DIGITO[c[k]] || c[k];
    if (c[10] === "N") c[10] = "M";
    const siglo19 = Number(c[4] + c[5]) > new Date().getFullYear() % 100;
    c[16] = siglo19 ? A_DIGITO[c[16]] || c[16] : A_LETRA[c[16]] || c[16];
    return c;
  };
  // Primero lo que viene después de la palabra CURP; luego todo el texto.
  const k0 = limpio.search(/CU[RF]P|CURF|CUR/);
  const zonas = k0 >= 0 ? [limpio.slice(k0 + 3, k0 + 40), limpio] : [limpio];
  for (const z of zonas) for (let i = 0; i + 18 <= z.length; i++) {
    const w = z.slice(i, i + 18);
    if (w.includes("\n")) continue;
    const c = arreglar(w), base = c.join("");
    if (curpValida(base) && curpCreible(base)) return base;
    if (!CURP_FORMA.test(base)) continue;
    // Una sola letra o número mal leído: se cambia por su parecido hasta que cuadre el verificador.
    for (let k = 0; k < 18; k++) for (const alt of PARECIDAS[c[k]] || "") {
      const prueba = base.slice(0, k) + alt + base.slice(k + 1);
      if (curpValida(prueba) && curpCreible(prueba)) return prueba;
    }
  }
  return "";
}
const sinAcento = s => s.normalize("NFD").replace(/[̀-ͯ]/g, "");
// Vuelta de la INE: renglones de máquina (IDMEX…; nacimiento, sexo y vencimiento; APELLIDO<APELLIDO<<NOMBRE).
function leerMRZ(texto) {
  const r = {};
  const ls = texto.toUpperCase().split("\n").map(x => x.replace(/[«‹(\[{]/g, "<").replace(/\s+/g, "")).filter(x => x.length >= 15);
  for (const l of ls) {
    const m2 = l.match(/\d[MFH](\d{2})\d{4,5}\s*[MN]EX/);
    if (m2 && /<|MEX/.test(l)) r.vigencia = "20" + m2[1];
    // Nacimiento AAMMDD + dígito verificador (pesos 7-3-1 del renglón de máquina): solo se usa si cuadra.
    const mn = l.match(/(\d{6})(\d)[MFH]\d{6}/);
    if (mn && [...mn[1]].reduce((a, d, i) => a + Number(d) * [7, 3, 1][i % 3], 0) % 10 === Number(mn[2])) r.nacimiento = mn[1];
    const m3 = l.match(/([A-ZÑ]{2,}(?:<[A-ZÑ]{2,})*)<<([A-ZÑ]{2,}(?:<[A-ZÑ]{2,})*)<{2,}/);
    if (m3 && !/IDMEX|MEX<|\d/.test(l)) r.nombre = m3[2].replace(/</g, " ") + " " + m3[1].replace(/</g, " ");
  }
  return r;
}
// Etiquetas de la credencial (también mal leídas: «nomcIo», «vicencia», «cuvenemectos»…).
const ETQ = /NOMBRE|DOMICILIO|NOMCIO|SEXO|CLAVE|ELECT|CURP|FECHA|NACIMIENTO|SECCI|REGISTRO|VIGENCIA|VICENCIA|ESTADO|MUNICIPIO|LOCALIDAD|EMISI|INSTITUTO|NACIONAL|CREDENCIAL|VOTAR|MEXICO/;
function interpretarINE(texto) {
  const t = sinAcento(texto.toUpperCase().replace(/[|]/g, ""));
  const lineas = t.split("\n").map(x => x.trim()).filter(Boolean);
  const r = { ...leerMRZ(t) };
  const curp = curpDeTexto(t);
  if (curp) r.curp = curp;
  if (!r.vigencia) {
    const vig = t.match(/(20\d\d)\s*[-–—]\s*(20\d\d)/) || t.match(/V[I1L][GC][EC]NC[I1L]A\W*(20\d\d)/) || t.match(/V[I1L][GC][EC]NC[I1L]A[^\n]*\n[^\n]*?(20\d\d)\D*$/m);
    if (vig) r.vigencia = vig[2] || vig[1];
  }
  const palabras = l => l.replace(/[^A-ZÑ ]/g, " ").split(/\s+/).filter(w => w.length >= 3 && !ETQ.test(w));
  const esDomicilio = l => /D?OM[I1]C[I1]L|NOMC[I1]O|DOMIC/.test(l);
  const iN = lineas.findIndex(x => /N[O0]MBRE/.test(x));
  let iD = lineas.findIndex(esDomicilio);
  if (iN >= 0) {
    const n = [];
    for (let i = iN + 1; i < lineas.length && n.length < 3 && !esDomicilio(lineas[i]) && !/\d{3,}\s+[A-Z]|\d{5}/.test(lineas[i].replace(/\d\d\/\d\d\/\d{4}/, "")); i++) {
      const ws = palabras(lineas[i]);
      if (ws.length) n.push(ws.reduce((a, b) => (b.length > a.length ? b : a))); // un dato por renglón: apellido, apellido, nombre
      if (iD < 0 && n.length === 3) iD = i;
    }
    if (n.length === 3) r.nombre = [n[2], n[0], n[1]].join(" ");
  }
  // Domicilio: los renglones entre DOMICILIO (o el nombre) y CLAVE DE ELECTOR; el del código postal (5 cifras) es la clave.
  const iC = lineas.findIndex(x => /CLAVE|ELECT|EMECTO|CLAVEDE/.test(x));
  if (iC > 0) {
    const desde = iD >= 0 ? iD + 1 : Math.max(0, iC - 3);
    const d = [];
    for (let i = desde; i < iC; i++) {
      let l = lineas[i].replace(/[^A-ZÑ0-9 .,#\-]/g, " ").replace(/\s+/g, " ").trim();
      l = l.split(" ").filter((w, k, ws) => w.length >= 3 || /^\d+$/.test(w) || (k > 0 && k < ws.length - 1 && /^(DE|LA|EL|Y)$/.test(w))).join(" ");
      if (/[A-ZÑ]{3,}|\d{3,}/.test(l) && !/^(N[O0]MBRE|SEXO)/.test(l)) d.push(l);
    }
    const sinCP = d.findIndex(x => /\b\d{5}\b/.test(x));
    const ds = d.slice(Math.max(0, (sinCP >= 0 ? sinCP : d.length) - 1), (sinCP >= 0 ? sinCP : d.length - 1) + 2).slice(-3);
    if (ds.length) r.domicilio = ds.join(", ");
  }
  return r;
}
// Puntos para saber si la foto está derecha: cuántas palabras de INE se leyeron.
const puntosINE = t => (sinAcento(t.toUpperCase()).match(/NOMBRE|DOMICILIO|CURP|CLAVE|ELECTOR|VIGENCIA|INSTITUTO|NACIONAL|CREDENCIAL|IDMEX|MEX<|<<</g) || []).length;
// Prepara la foto: girada, a buen tamaño y en gris con más contraste (borra el fondo de seguridad).
async function imagenParaLeer(blob, grados, { largo = 1800, claro = 0.6 } = {}) {
  const bmp = await createImageBitmap(blob);
  const esc = Math.min(3, largo / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * esc), h = Math.round(bmp.height * esc), gira = grados % 180 !== 0;
  const c = document.createElement("canvas"); c.width = gira ? h : w; c.height = gira ? w : h;
  const g = c.getContext("2d");
  g.translate(c.width / 2, c.height / 2); g.rotate((grados * Math.PI) / 180); g.drawImage(bmp, -w / 2, -h / 2, w, h);
  if (!claro) return c; // a color, sin tocar
  const im = g.getImageData(0, 0, c.width, c.height), d = im.data, hist = new Array(256).fill(0);
  for (let i = 0; i < d.length; i += 4) { const y = Math.min(d[i], d[i + 1], d[i + 2]); d[i] = y; hist[y]++; }
  const n = d.length / 4, perc = q => { let a = 0; for (let v = 0; v < 256; v++) { a += hist[v]; if (a >= n * q) return v; } return 255; };
  const bajo = perc(0.02), alto = Math.max(bajo + 20, perc(claro));
  for (let i = 0; i < d.length; i += 4) { const v = Math.max(0, Math.min(255, ((d[i] - bajo) * 255) / (alto - bajo))); d[i] = d[i + 1] = d[i + 2] = v; }
  g.putImageData(im, 0, 0);
  return c;
}
// Junta lo leído en varias pasadas: CURP que cuadre, nombre de la vuelta, el domicilio más completo.
function juntarINE(rs) {
  const r = {};
  const masVotado = xs => { const c = {}; for (const x of xs.filter(Boolean)) c[x] = (c[x] || 0) + 1; return Object.keys(c).sort((a, b) => c[b] - c[a])[0]; };
  // La fecha de nacimiento de la vuelta confirma la CURP; si no coincide, se corrige la fecha y se revisa el verificador.
  const nac = masVotado(rs.map(x => x.nacimiento));
  const curps = rs.map(x => x.curp).filter(Boolean);
  r.curp = (nac && masVotado(curps.filter(c => c.slice(4, 10) === nac))) || "";
  if (!r.curp && nac) for (const c of curps) { const p = c.slice(0, 4) + nac + c.slice(10); if (curpValida(p)) { r.curp = p; break; }
    for (let k = 16; k < 18 && !r.curp; k++) for (const d of "0123456789") { const q = p.slice(0, k) + d + p.slice(k + 1); if (curpValida(q) && curpCreible(q)) { r.curp = q; break; } } if (r.curp) break; }
  if (!r.curp) r.curp = masVotado(curps);
  r.nombre = masVotado(rs.filter(x => x.mrz).map(x => x.nombre)) || masVotado(rs.map(x => x.nombre));
  r.vigencia = masVotado(rs.filter(x => x.mrz).map(x => x.vigencia)) || masVotado(rs.map(x => x.vigencia));
  const puntosDom = d => (d ? (/\b\d{5}\b/.test(d) ? 4 : 0) + (/\b\d{1,5}\b/.test(d.replace(/\b\d{5}\b/, "")) ? 2 : 0) + Math.min(3, d.split(",").length) - (d.match(/\b[A-Z]{1,2}\b/g) || []).length * 0.3 : -9);
  // Solo un domicilio con código postal; si no, mejor vacío para escribirlo a mano.
  r.domicilio = rs.map(x => x.domicilio).filter(d => d && puntosDom(d) >= 4).sort((a, b) => puntosDom(b) - puntosDom(a))[0];
  for (const k of Object.keys(r)) if (!r[k]) delete r[k];
  return r;
}
let lectorINE = null;
async function lector() { await cargarOCR(); if (!lectorINE) lectorINE = await Tesseract.createWorker("spa"); return lectorINE; }
const RE_FRENTE = /N[O0]MBRE|DOMICILIO|CURP|CLAVE|ELECTOR|VIGENCIA|INSTITUTO|CREDENCIAL|VOTAR|NACIMIENTO|SECCI/, RE_VUELTA = /IDMEX|<<|[A-Z0-9]{4,}<[A-Z0-9<]{4,}|ELECCIONES|SECRETARI|EJECUTIV/;
// Lee una foto: la endereza y dice si es frente, vuelta o las dos (con los recuadros de cada lado).
async function ladoDeFoto(blob, avance = () => {}) {
  const w = await lector();
  await w.setParameters({ tessedit_pageseg_mode: "3" });
  let mejor = { p: -1 };
  for (const grados of [0, 90, 270, 180]) {
    avance();
    const lienzo = await imagenParaLeer(blob, grados, { largo: 2400, claro: 0.6 });
    const { data } = await w.recognize(lienzo);
    const p = puntosINE(data.text);
    if (p > mejor.p) mejor = { p, data, grados, lienzo };
    if (p >= 3) break;
  }
  const caja = () => ({ x0: 1e9, y0: 1e9, x1: -1, y1: -1, n: 0 }), F = caja(), V = caja();
  const sumar = (c, b) => { c.x0 = Math.min(c.x0, b.x0); c.y0 = Math.min(c.y0, b.y0); c.x1 = Math.max(c.x1, b.x1); c.y1 = Math.max(c.y1, b.y1); c.n++; };
  for (const bl of mejor.data?.blocks || []) for (const pa of bl.paragraphs) for (const li of pa.lines) {
    const t = sinAcento(li.text.toUpperCase()).replace(/\s+/g, "");
    if (RE_VUELTA.test(t)) sumar(V, li.bbox); else if (RE_FRENTE.test(t)) sumar(F, li.bbox);
  }
  const lado = F.n >= 2 && V.n >= 1 ? "ambos" : V.n >= 1 && V.n >= F.n ? "vuelta" : F.n >= 1 ? "frente" : "";
  return { lado, F, V, grados: mejor.grados, lienzo: mejor.lienzo, texto: mejor.data?.text || "" };
}
// Si en una foto vienen los dos lados, corta cada credencial (ya derecha) y regresa [frente, vuelta].
async function separarINE(blob, avance) {
  const r = await ladoDeFoto(blob, avance);
  if (r.lado !== "ambos") return { lado: r.lado };
  const { F, V, lienzo: c } = r, W = c.width, H = c.height;
  const encima = Math.max(F.y0, V.y0) >= Math.min(F.y1, V.y1) - 5; // uno arriba del otro
  let a, b; // recuadros [x, y, w, h]
  if (encima) {
    const fArriba = F.y0 < V.y0, corte = Math.round(fArriba ? F.y1 + (V.y0 - F.y1) * 0.15 : V.y1 + (F.y0 - V.y1) * 0.5);
    a = fArriba ? [0, 0, W, corte] : [0, corte, W, H - corte];
    b = fArriba ? [0, corte, W, H - corte] : [0, 0, W, corte];
  } else {
    const fIzq = F.x0 < V.x0, corte = Math.round(fIzq ? F.x1 + (V.x0 - F.x1) * 0.3 : V.x1 + (F.x0 - V.x1) * 0.5);
    a = fIzq ? [0, 0, corte, H] : [corte, 0, W - corte, H];
    b = fIzq ? [corte, 0, W - corte, H] : [0, 0, corte, H];
  }
  // Se recorta de la foto original a color (misma orientación), no de la versión en gris.
  const color = await imagenParaLeer(blob, r.grados, { largo: 2400, claro: 0 });
  const recorta = async ([x, y, w, h]) => {
    const k = document.createElement("canvas"); k.width = Math.max(1, w); k.height = Math.max(1, h);
    k.getContext("2d").drawImage(color, x, y, w, h, 0, 0, w, h);
    return new Promise(ok => k.toBlob(ok, "image/jpeg", 0.85));
  };
  return { lado: "ambos", frente: await recorta(a), vuelta: await recorta(b) };
}
const PASADAS = [{ largo: 1800, claro: 0.6, psm: "3" }, { largo: 2200, claro: 0.4, psm: "3" }, { largo: 2200, claro: 0.6, psm: "11" }, { largo: 1500, claro: 0, psm: "6" }];
async function ocrINE(blobs, avance = () => {}) {
  await lector();
  const leer = async (blob, grados, pas) => {
    await lectorINE.setParameters({ tessedit_pageseg_mode: pas.psm });
    const { data } = await lectorINE.recognize(await imagenParaLeer(blob, grados, pas));
    return data.text;
  };
  const rs = [];
  for (const [k, blob] of blobs.entries()) {
    const quien = `foto ${k + 1} de ${blobs.length}`;
    // 1) Enderezar: la primera pasada en cada giro hasta que se lean palabras de INE.
    let mejor = { p: -1 };
    for (const grados of [0, 90, 270, 180]) {
      avance(`Leyendo ${quien}…`);
      const t = await leer(blob, grados, PASADAS[0]);
      const p = puntosINE(t);
      if (p > mejor.p) mejor = { p, t, grados };
      if (p >= 3) break;
    }
    const lecturas = [mejor.t];
    // 2) Vuelta con renglón de máquina: basta. Frente: más pasadas con otro contraste y acomodo.
    const mrz = leerMRZ(mejor.t);
    if (!mrz.nombre) for (const [i, pas] of PASADAS.slice(1).entries()) { avance(`Leyendo ${quien} (${i + 2} de ${PASADAS.length})…`); lecturas.push(await leer(blob, mejor.grados, pas)); }
    for (const t of lecturas) { const x = interpretarINE(t); x.mrz = !!leerMRZ(t).nombre; rs.push(x); }
  }
  return juntarINE(rs);
}
const titulo = s => s.toLowerCase().replace(/(^|\s)\S/g, m => m.toUpperCase());
async function leerINEs() {
  if ($("#fr")) leerBorrador();
  const msg = m => { const o = $("#ocr"); if (o) o.textContent = m; };
  try {
    msg("Preparando lector… (la primera vez necesita internet)");
    await cargarOCR();
    const pares = [["ineInq", "inquilino"], ["ineFia", "fiador"]];
    let algo = false; const resumen = [];
    for (const [k, quien] of pares) {
      const x = borrador.docs[k] || {};
      const fotos = [x.frente, x.vuelta].filter(Boolean).length ? [x.frente, x.vuelta].filter(Boolean) : x.fotos || [];
      if (!fotos.length) continue;
      const blobs = [];
      for (const f of fotos) blobs.push(await leerFoto(f));
      if (blobs.some(b => b && b.type === "application/pdf")) { resumen.push(`INE del ${quien}: está en PDF. El lector solo lee fotos; escribe los datos a mano.`); continue; }
      const r = await ocrINE(blobs, t => msg(`INE del ${quien}: ${t.toLowerCase()}`));
      const destino = k === "ineInq" ? borrador.inquilino : borrador.fiador;
      // Se reemplaza lo que esté vacío o lo que puso una lectura anterior; lo escrito a mano no se toca.
      const antes = (borrador.leido = borrador.leido || {})[k] || {};
      const poner = (campo, valor) => { if (valor && (!destino[campo] || destino[campo] === antes[campo])) { destino[campo] = valor; antes[campo] = valor; } };
      poner("nombre", r.nombre && titulo(r.nombre)); poner("domicilio", r.domicilio && titulo(r.domicilio)); poner("curp", r.curp);
      borrador.leido[k] = antes;
      if (r.vigencia) borrador.docs[k].vigencia = r.vigencia;
      algo = algo || !!(r.nombre || r.curp || r.domicilio);
      const falta = [["nombre", "nombre"], ["domicilio", "domicilio"], ["curp", "CURP"]].filter(([c]) => !r[c]).map(([, t]) => t);
      resumen.push(`INE del ${quien}: ${falta.length ? "falta " + falta.join(", ") + " (escríbelo a mano)" : "todo leído"}`);
    }
    render();
    msg(algo ? "✅ " + resumen.join(". ") + ". Revisa abajo." : "No pude leer datos. Toma la foto con buena luz, sin reflejo y que se vea toda la credencial.");
  } catch (e) {
    msg("No se pudo leer: " + e.message + ". Escribe los datos a mano.");
  }
}

/* ===== Acciones de local y contrato ===== */
async function cambiarLocal(id, campo, valor) { local(id)[campo] = valor; await guardar(); render(); }
function editarLocal(id) {
  const l = local(id);
  formulario("Editar local", [
    ["numero", "Número de local"], ["nivel", "Nivel", "select", ["", "Planta baja", "1er nivel", "2do nivel", "3er nivel"]],
    ["giro", "Giro"], ["alias", "Nombre en el reporte (ej. Chilaquiles)"], ["estado", "Estado", "select", [["rentado", "Rentado"], ["vacio", "Vacío"], ["venta", "En venta/renta"], ["entrega", "Por entregar"]]], ["notas", "Notas", "textarea", 3], ["icono", "Dibujo", "dibujo"],
  ], l, d => {
    recordarDibujo(d.icono);
    if (d.estado !== "rentado" && contratoActivo(id)) { alert("Primero termina el contrato del inquilino."); return false; }
    Object.assign(l, d);
  });
}
function nuevoLocal() {
  formulario("Agregar local", [["plaza", "Plaza", "select", E.plazas.map(p => p.nombre)], ["numero", "Número de local"],
    ["nivel", "Nivel", "select", ["", "Planta baja", "1er nivel", "2do nivel", "3er nivel"]], ["giro", "Giro"]], {}, d => {
    const p = E.plazas.find(x => x.nombre === d.plaza);
    E.locales.push({ id: "L" + uid(), plazaId: p.id, numero: d.numero, nivel: d.nivel, giro: d.giro, estado: "vacio", licencia: "No", licenciaVence: "", luz: "", notas: "", fotosEntrega: [], fotosRecepcion: [] });
  });
}
function editarContrato(cid) {
  const c = E.contratos.find(x => x.id === cid);
  const v = { ...Object.fromEntries(Object.entries(c.inquilino).map(([k, x]) => ["i_" + k, x])), ...Object.fromEntries(Object.entries(c.fiador).map(([k, x]) => ["f_" + k, x])), ...c };
  formulario("Editar datos", [
    ["i_nombre", "Inquilino"], ["i_tel", "Teléfono", "tel"], ["i_correo", "Correo", "email"], ["i_domicilio", "Domicilio"], ["i_curp", "CURP"], ["i_clave", "Clave de elector (INE)"], ["i_rfc", "RFC"],
    ["i_tipo", "Tipo", "select", ["Persona física", "Empresa (persona moral)"]], ["giro", "Giro"],
    ["f_nombre", "Obligado solidario"], ["f_tel", "Tel. obligado solidario", "tel"], ["f_domicilio", "Domicilio obligado solidario"], ["f_curp", "CURP obligado solidario"], ["f_clave", "Clave de elector obligado solidario"],
    ["renta", "Renta mensual", "number"], ["deposito", "Depósito", "number"], ["diaPago", "Día de pago", "number"],
    ["inicio", "Inicio del contrato", "date"], ["meses", "Duración (meses)", "number"], ["fin", "Fin (como dice el contrato)", "date"], ["cobrarDesde", "Cobrar desde", "month"],
    ["propietaria", "Propietaria (arrendadora en el contrato)"], ["iva", "¿La renta es más IVA?", "select", ["No", "Sí"]],
  ], { ...v, fin: finC(c), propietaria: propietariaDe(c), iva: c.iva || "No" }, d => {
    for (const [k, x] of Object.entries(d)) {
      if (k.startsWith("i_")) c.inquilino[k.slice(2)] = x;
      else if (k.startsWith("f_")) c.fiador[k.slice(2)] = x;
      else c[k] = x;
    }
  });
}
function editarDeposito(cid) {
  const c = E.contratos.find(x => x.id === cid);
  formulario("Depósito", [["depositoRecibido", "Recibido", "number"], ["depositoDescuentos", "Descuentos por daños o adeudos", "number"], ["depositoNota", "Nota", "textarea", 2]],
    { depositoRecibido: c.depositoRecibido ?? c.deposito, depositoDescuentos: c.depositoDescuentos || "", depositoNota: c.depositoNota || "" }, d => Object.assign(c, d));
}
async function marcarDoc(cid, did, ok) {
  const c = E.contratos.find(x => x.id === cid);
  c.docs = c.docs || {};
  c.docs[did] = c.docs[did] || { fotos: [] };
  c.docs[did].ok = ok;
  const def = DOCS_EXPEDIENTE.find(d => d.id === did);
  if (ok && def.fecha && !c.docs[did].fecha) {
    const f = prompt("Fecha del comprobante (AAAA-MM-DD):", hoyISO());
    if (f && /^\d{4}-\d{2}-\d{2}$/.test(f)) {
      c.docs[did].fecha = f;
      if (diasEntre(f, hoyISO()) > 92) alert("⚠️ Ese comprobante tiene más de 3 meses.");
    }
  }
  if (ok && def.vigencia && !c.docs[did].vigencia) {
    const y = prompt("Año de vigencia de la INE (ej. 2031):", "");
    if (y && /^\d{4}$/.test(y)) { c.docs[did].vigencia = y; if (Number(y) < new Date().getFullYear()) alert("⚠️ Esa INE está vencida."); }
  }
  await guardar(); render();
}
async function fotoINEDoc(cid, did, lado) {
  const blob = await pedirUnaFoto();
  if (!blob) return;
  const c = E.contratos.find(x => x.id === cid);
  c.docs = c.docs || {};
  const x = (c.docs[did] = c.docs[did] || { fotos: [] });
  if (!x.frente && !x.vuelta && x.fotos && x.fotos.length) { x.frente = x.fotos[0]; x.vuelta = x.fotos[1]; }
  hoja('<p class="sub" style="font-weight:400">Acomodando la foto…</p>', "INE");
  await acomodarINE(x, lado, blob);
  cerrarHoja(); await guardar(); render();
}
async function fotoDoc(cid, did) {
  const c0 = E.contratos.find(x => x.id === cid), ya = (c0.docs?.[did]?.fotos || []).length;
  const ids = (await pedirFotos((MAX_FOTOS[did] || 99) > 1)).slice(0, (MAX_FOTOS[did] || 99) - ya);
  if (!ids.length) return;
  if (!ids.length) return;
  const c = E.contratos.find(x => x.id === cid);
  c.docs = c.docs || {};
  const d = (c.docs[did] = c.docs[did] || { fotos: [] });
  d.fotos = [...(d.fotos || []), ...ids];
  await guardar();
  if (!d.ok) await marcarDoc(cid, did, true); else render();
}
async function fotoLocal(id, campo) {
  const ids = (await pedirFotos()).slice(0, (MAX_FOTOS[campo] || 99) - (local(id)[campo] || []).length);
  if (!ids.length) return;
  const l = local(id);
  (l[campo] = l[campo] || []).push(...ids);
  await guardar(); render();
}
function renovar(cid) {
  const c = E.contratos.find(x => x.id === cid);
  const fin = finC(c);
  formulario("Renovar contrato", [["renta", "Renta nueva", "number"], ["inicio", "Inicio del nuevo contrato", "date"], ["meses", "Duración (meses)", "number"]],
    { renta: rentaRenovar(c), inicio: sumarDias(fin, 1), meses: 12 }, d => {
      c.terminado = sumarDias(d.inicio, -1);
      const n = { ...structuredClone(c), id: "C" + uid(), terminado: undefined, formato: "notario", propietaria: duenaDe(c.localId), renovacion: true, renta: d.renta, deposito: c.deposito, inicio: d.inicio, meses: d.meses, fin: finContrato(d.inicio, d.meses), cobrarDesde: d.inicio.slice(0, 7), firma: hoyISO() }; n.depositoRecibido = c.deposito; n.depositoDescuentos = ""; n.depositoNota = ""; delete n.rentaRenovacion;
      // Documentos de identidad siguen; contrato y pagarés se firman de nuevo.
      n.docs = n.docs || {};
      for (const k of ["pagRenta", "pagDep", "contrato"]) delete n.docs[k];
      E.contratos.push(n);
      setTimeout(() => alert("Contrato renovado. Genera el contrato y pagarés nuevos para firmar."), 300);
    });
}
async function terminar(cid) {
  const c = E.contratos.find(x => x.id === cid);
  const debe = atrasos(c).reduce((s, x) => s + x.saldo, 0);
  if (!confirm(`¿Terminar el contrato de ${c.inquilino.nombre}?${debe ? "\n⚠️ Debe " + pesos(debe) : ""}\nEl local quedará vacío y el inquilino pasa al historial.`)) return;
  c.terminado = hoyISO();
  local(c.localId).estado = "vacio";
  await guardar();
  alert("Recuerda tomar fotos del local al recibirlo y registrar la devolución del depósito.");
  render();
}
function whatsappRequisitos() {
  const tel = prompt("Teléfono del interesado (10 dígitos). Déjalo vacío para elegir el contacto en WhatsApp:", "");
  if (tel === null) return;
  whatsapp(tel, E.ajustes.textoRequisitos);
}
const envio = {};
const municipioDe = l => E.ajustes.municipios.find(m => m.nombre === plaza(l.plazaId).municipio);
function docsLicencia(cid) {
  const c = E.contratos.find(x => x.id === cid), l = local(c.localId), p = plaza(l.plazaId), m = municipioDe(l);
  const fl = l.fotosLicencia || [], ine = E.ajustes.inePropietaria || [];
  const ineInq = c.docs?.ineInq?.fotos || [], compInq = c.docs?.compInq?.fotos || [];
  const listo = (ok, texto, accion) => `<div class="chk"><span>${ok ? "✓ " : ""}${texto}</span>${ok ? "" : accion || '<span class="chip c-a">Falta</span>'}</div>`;
  envio.tel = c.inquilino.tel;
  envio.texto = `Hola ${c.inquilino.nombre.split(" ")[0]}, para tu licencia de giro del local ${l.numero}:\n\n*Datos del inmueble*\n${p.direccion}\nLocal ${l.numero}${l.nivel ? ", " + l.nivel : ""}\n${p.predial ? "Cuenta predial: " + p.predial + "\n" : ""}\n*Documentos que te comparto*\n${E.ajustes.docsLicencia.split("\n").map(x => "• " + x).join("\n")}` +
    (m ? `\n\n*${m.oficina} de ${m.nombre}*\nTel. ${m.telefono}\nPágina: ${m.pagina}\nFormato de pago: ${m.formato}` : "") + `\n\nAvísame cuando tengas tu licencia para registrarla. Gracias.`;
  envio.cid = cid;
  hoja(`<div class="card">
      ${listo(true, "Contrato de arrendamiento (se hace solo)")}
      ${listo(ine.length, "INE de la propietaria", `<a class="btn sec chico boton-dato" href="#/ajustes">Subir</a>`)}
      ${listo(ineInq.length, "INE del inquilino")}
      ${listo(compInq.length, "Comprobante de domicilio del inquilino")}
      ${listo(fl.length >= 3, `3 fotos del local (${Math.min(fl.length, 3)} de 3)`)}
      ${listo(!!m, m ? "Datos de " + m.nombre : "Municipio de la plaza", `<a class="btn sec chico boton-dato" href="#/plazas">Elegir</a>`)}
    </div>
    ${m ? `<div class="card"><b>${esc(m.nombre)} · Padrón y Licencias</b><p class="sub" style="font-weight:400">${esc(m.oficina)}</p>
      <div class="dato"><span>Teléfono</span><a href="tel:${esc(m.telefono.replace(/\(.*\)/, "").replace(/\s/g, ""))}">${esc(m.telefono)}</a></div>
      <div class="dato"><span>Página</span><a href="${esc(m.pagina)}" target="_blank" rel="noopener">Abrir</a></div>
      <div class="dato"><span>Formato de pago</span><a href="${esc(m.formato)}" target="_blank" rel="noopener">Abrir</a></div></div>` : ""}
    <p class="sub">1. Manda el mensaje. 2. Comparte los archivos en el mismo chat.</p>
    <button class="btn wa" onclick="whatsapp(envio.tel, envio.texto)">${ic("wa")}Mandar mensaje por WhatsApp</button>
    <button class="btn" onclick="compartirPaqueteLicencia(envio.cid)">${ic("pdf")}Compartir contrato, INE y fotos</button>`, "Docs para licencia");
}
// Junta contrato en PDF y fotos en un solo envío (WhatsApp, correo, Drive…).
async function compartirPaqueteLicencia(cid) {
  const c = E.contratos.find(x => x.id === cid), l = local(c.localId);
  const archivos = [];
  const contrato = contratoPDF(c);
  if (contrato) archivos.push(contrato);
  const grupos = [["INE propietaria", E.ajustes.inePropietaria], ["INE inquilino", c.docs?.ineInq?.fotos], ["Comprobante inquilino", c.docs?.compInq?.fotos], ["Foto local", l.fotosLicencia]];
  for (const [nombre, ids] of grupos) {
    let n = 1;
    for (const id of ids || []) {
      const b = await leerFoto(id);
      if (b) archivos.push(new File([b], `${nombre} ${n++}.jpg`, { type: "image/jpeg" }));
    }
  }
  if (navigator.canShare && navigator.canShare({ files: archivos })) {
    try { await navigator.share({ files: archivos, title: "Docs para licencia" }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  for (const f of archivos) await compartirArchivo(f, f.name);
}
function editarReparacion(rid, localId) {
  const r = E.reparaciones.find(x => x.id === rid) || { id: "R" + uid(), localId, titulo: "", proveedor: "", costo: "", estado: "Pendiente", fecha: hoyISO(), fotos: [], nuevo: true };
  formulario(r.nuevo ? "Nueva reparación" : "Reparación", [["titulo", "¿Qué se repara?"], ["proveedor", "Proveedor / técnico"], ["costo", "Costo", "number"],
    ["fecha", "Fecha", "date"], ["estado", "Estado", "select", ["Pendiente", "En proceso", "Terminada"]], ["quienPaga", "¿Quién paga?", "select", ["Sandra", "Inquilino"]]], r, d => {
    Object.assign(r, d);
    if (r.nuevo) { delete r.nuevo; E.reparaciones.push(r); }
  });
}

/* ===== Gastos ===== */
function vGastos() {
  const y = new Date().getFullYear();
  const gs = [...E.gastos].sort((a, b) => (a.pagado === b.pagado ? (b.vence || b.fecha || "").localeCompare(a.vence || a.fecha || "") : a.pagado ? 1 : -1));
  const delAño = E.gastos.filter(g => g.pagado && (g.fecha || "").startsWith(y)).reduce((s, g) => s + Number(g.monto || 0), 0)
    + E.reparaciones.filter(r => r.quienPaga !== "Inquilino" && (r.fecha || "").startsWith(y)).reduce((s, r) => s + Number(r.costo || 0), 0);
  const cats = categorias("gasto");
  pantalla("Gastos", String(y), `
    <div class="kpi"><span>Gastado en ${y} (incluye reparaciones)</span><b>${pesos(delAño)}</b></div>
    <div class="dos"><button class="btn" onclick="movimiento('gasto')">${ic("mas")}Agregar gasto</button><a class="btn sec" href="#/categorias/gasto">${ic("ajustes")}Categorías</a></div>
    <button class="btn sec chico" onclick="movimiento('gasto','',{porPagar:true})">${ic("cal")}Gasto por pagar (con fecha límite)</button>
    <div class="card">${gs.length ? gs.map(g => `<div class="fila" onclick="movimiento('gasto','',{id:'${g.id}'})"><span class="giro-ic" aria-hidden="true">${dib(iconoCat(g.categoria || g.concepto, cats))}</span><div>${esc(g.concepto)}<small>${[plaza(g.plazaId).nombre, g.pagado ? "pagado " + fechaBonita(g.fecha) : "vence " + fechaBonita(g.vence)].filter(Boolean).map(esc).join(" · ")}</small></div><span class="fila-der">${pesos(g.monto)}${g.pagado ? "" : chip(["Por pagar", "a"])}</span></div>`).join("") : '<div class="vacio">Sin gastos. Agrega predial, agua, mantenimiento…</div>'}</div>`, "#/mas");
}

/* ===== Gastos personales (separados de los de los locales) ===== */
function vPersonales(arg) {
  const mes = /^\d{4}-\d{2}$/.test(arg || "") ? arg : mesActual();
  const gs = E.gastosPersonales.filter(g => g.mes === mes);
  const total = gs.reduce((s, g) => s + Number(g.monto || 0), 0);
  const año = mes.slice(0, 4), delAño = E.gastosPersonales.filter(g => (g.mes || "").startsWith(año)).reduce((s, g) => s + Number(g.monto || 0), 0);
  const cats = categorias("personal"), fechaNueva = mes === mesActual() ? hoyISO() : mes + "-01";
  pantalla("Gastos personales", nombreMes(mes), `
    <div class="mesnav"><a href="#/personales/${sumarMeses(mes, -1)}" aria-label="Mes anterior"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></a><b>${nombreMes(mes)}</b><a href="#/personales/${sumarMeses(mes, 1)}" aria-label="Mes siguiente">${ic("flecha")}</a></div>
    <div class="cifras"><div><span>Este mes</span><b>${pesos(total)}</b></div><div><span>En ${año}</span><b>${pesos(delAño)}</b></div></div>
    <div class="dos"><button class="btn" onclick="movimiento('personal','',{fecha:'${fechaNueva}'})">${ic("mas")}Agregar gasto personal</button><a class="btn sec" href="#/categorias/personal">${ic("ajustes")}Categorías</a></div>
    <div class="card">${gs.length ? gs.map(g => `<div class="fila" onclick="movimiento('personal','',{id:'${g.id}'})"><span class="giro-ic" aria-hidden="true">${dib(iconoCat(g.concepto, cats))}</span><div>${esc(g.concepto)}${g.nota ? `<small>${esc(g.nota)}</small>` : ""}</div><span>${pesos(g.monto)}</span></div>`).join("") : '<div class="vacio">Sin gastos personales este mes</div>'}</div>
    <p class="sub" style="font-weight:400">No se mezclan con los gastos de los locales ni entran al cierre de mes ni a ningún reporte. Son para tu control personal.</p>`, "#/mas");
}
// Borra un gasto o un gasto personal desde su captura.
async function borrarRapido(t, id) {
  if (!confirm(t === "personal" ? "¿Borrar este gasto personal?" : "¿Borrar este gasto?")) return;
  if (t === "personal") E.gastosPersonales = E.gastosPersonales.filter(x => x.id !== id);
  else E.gastos = E.gastos.filter(x => x.id !== id);
  await guardar(); cerrarHoja(); render();
}

/* ===== Captura rápida (como la app que usa Sandra): monto con teclado numérico, categoría, nota, guardar ===== */
const CAT_GASTO = [["Predial", "🏛️"], ["Agua", "💧"], ["Luz áreas comunes", "💡"], ["Mantenimiento", "🧹"], ["Reparación", "🔧"], ["Material", "🧱"], ["Impuestos", "🧾"], ["Otro", "📌"]];
const CAT_PERSONAL = [["Súper", "🛒"], ["Farmacia", "💊"], ["Gasolina", "⛽"], ["Escuela", "🎒"], ["Médico", "🩺"], ["Tarjeta", "💳"], ["Efectivo", "💵"], ["Otro", "📌"]];
const PALABRAS_CAT = [[/sueldo|n[oó]mina/i, "💼"], [/renta|alquiler/i, "🏠"], [/efectivo|retiro/i, "💵"], [/s[uú]per|walmart|soriana|oxxo|cremer/i, "🛒"], [/tarjeta|platinum|oro|banco|santander|banamex/i, "💳"],
  [/escuela|colegi|inscrip/i, "🎒"], [/farmac|medicin|vitamin/i, "💊"], [/gasolin|gas\b/i, "⛽"], [/m[eé]dic|doctor|dentist|ginec|estudio|chopo|rehab|orto/i, "🩺"], [/comida|tacos|pizza|pollo|restau/i, "🍽️"],
  [/uber|taxi|camion/i, "🚕"], [/luz|cfe/i, "💡"], [/agua|pipa/i, "💧"], [/celular|internet|telmex|sky|tel[eé]fono/i, "📱"], [/pr[eé]stamo/i, "🤝"], [/placas|tenencia|carro|auto|bater/i, "🚗"],
  [/ropa|pantal/i, "👕"], [/croqueta|perro|mascota/i, "🐶"], [/cigarr/i, "🚬"], [/mami|mam[aá]|bernie|marlo|sandy|sergio|t[ií]a/i, "👤"]];
const iconoCat = (c, lista) => (lista.find(([n]) => n.toLowerCase() === String(c).toLowerCase()) || [, (PALABRAS_CAT.find(([r]) => r.test(c)) || GIROS.find(([r]) => r.test(c)) || [, "📌"])[1]])[1];
// Categorías de Sandra: se guardan y ella las crea, edita o borra con el menú ⋮ (Sandra, 27 nov 2026).
// La primera vez se arman con las más usadas de su historial y luego las fijas.
function categorias(tipo) {
  if (tipo === "prestamo") return (E.prestamos || []).filter(x => saldoPrestamo(x) > 0).map(x => [x.persona, x.icono || "🤝"]).filter((v, i, arr) => arr.findIndex(y => y[0] === v[0]) === i);
  E.categorias = E.categorias || {};
  if (!Array.isArray(E.categorias[tipo])) E.categorias[tipo] = categoriasSugeridas(tipo);
  return E.categorias[tipo];
}
function categoriasSugeridas(tipo) {
  const base = tipo === "gasto" ? CAT_GASTO : CAT_PERSONAL;
  const lista = tipo === "gasto" ? E.gastos.map(g => g.categoria) : (E.gastosPersonales || []).map(g => g.concepto);
  const c = {}; lista.filter(Boolean).forEach(x => (c[x] = (c[x] || 0) + 1));
  const top = Object.keys(c).sort((a, b) => c[b] - c[a]).slice(0, 8).map(n => [n, iconoCat(n, base)]);
  return [...top, ...base.filter(([n]) => !top.some(([t]) => t.toLowerCase() === n.toLowerCase()))].slice(0, 12);
}
const rapido = { tipo: "gasto", cat: "", plaza: "" };
// Lo ya registrado se edita con la misma captura (Sandra, 28 nov 2026: «Que funcionen todos los apartados igual que el que tiene emojis»).
const registroRapido = (t, id) => (!id ? null : t === "gasto" ? E.gastos.find(g => g.id === id) : t === "personal" ? E.gastosPersonales.find(g => g.id === id) : null);
function notaDeGasto(g) {
  if (g.nota !== undefined) return g.nota;
  const c = g.categoria || "", k = g.concepto || "";
  return k === c ? "" : k.startsWith(c + " · ") ? k.slice(c.length + 3) : k;
}
// op: { id } edita uno ya guardado; { fecha } fecha sugerida; { porPagar } gasto con fecha límite; { plazaId } la plaza que dijo por voz.
function movimiento(tipo, pre, op = {}) {
  catDesde = "captura";
  rapido.tipo = tipo || rapido.tipo;
  const t = rapido.tipo, viejo = registroRapido(t, op.id);
  rapido.cat = viejo ? (t === "gasto" ? viejo.categoria || "" : viejo.concepto || "") : pre || "";
  let cats = categorias(t);
  if (rapido.cat && t !== "prestamo" && !cats.some(([n]) => n === rapido.cat)) cats = [...cats, [rapido.cat, iconoCat(rapido.cat, cats)]];
  let porPagar = viejo ? t === "gasto" && !viejo.pagado : t === "gasto" && !!op.porPagar;
  const fecha = (viejo ? (t === "gasto" ? (viejo.pagado ? viejo.fecha : viejo.vence) : viejo.fecha || (viejo.mes ? viejo.mes + "-01" : "")) : op.fecha) || hoyISO();
  const nota = viejo ? (t === "gasto" ? notaDeGasto(viejo) : viejo.nota || "") : "";
  const quien = t === "prestamo" ? "deuda" : "categoría";
  const titulo = viejo ? (t === "gasto" ? "Editar gasto" : "Editar gasto personal") : { gasto: porPagar ? "Gasto por pagar" : "Nuevo gasto", personal: "Nuevo gasto personal", prestamo: "Pago de préstamo" }[t];
  const fechaTxt = () => (porPagar ? "Fecha límite (te aviso antes)" : "Fecha");
  hoja(`${viejo ? "" : `<div class="rap-top"><div class="seg rap-tabs" role="tablist">${[["gasto", "Gasto"], ["personal", "Personal"], ["prestamo", "Préstamo"]].map(([k, n]) => `<button type="button" class="${k === t ? "on" : ""}" onclick="movimiento('${k}')">${n}</button>`).join("")}</div>
    <button type="button" class="menu3-btn" aria-label="Opciones: crear, editar o borrar ${quien}" aria-expanded="false" aria-controls="menu3" onclick="const m=$('#menu3');m.hidden=!m.hidden;this.setAttribute('aria-expanded',!m.hidden)">⋮</button></div>
    <div id="menu3" class="menu3-lista" hidden>
      <button type="button" onclick="formCategoria(-1)">＋ Crear ${quien}</button>
      <button type="button" onclick="listaCategorias('editar')">✏️ Editar ${quien === "deuda" ? "deudas" : "categorías"}</button>
      <button type="button" onclick="listaCategorias('borrar')">🗑️ Borrar ${quien === "deuda" ? "deudas" : "categorías"}</button></div>`}
    <form id="fr2" class="rapido">
      <input id="rmonto" class="rap-monto" name="monto" type="text" inputmode="decimal" placeholder="$0" autocomplete="off" aria-label="Monto" value="${viejo ? esc(viejo.monto) : ""}" required>
      ${t === "gasto" ? `<div class="seg rap-pago" role="group" aria-label="¿Ya se pagó?"><button type="button" data-p="no" class="${porPagar ? "" : "on"}">Ya pagado</button><button type="button" data-p="si" class="${porPagar ? "on" : ""}">Por pagar</button></div>` : ""}
      <div class="sub">${t === "prestamo" ? "¿A quién le pagas?" : "Categoría"}</div>
      <div class="rap-cats">${cats.map(([n, e]) => `<button type="button" class="rap-cat${n === rapido.cat ? " on" : ""}" data-c="${esc(n)}"><span>${dib(e)}</span>${esc(n)}</button>`).join("")}
        ${!cats.length ? `<p class="sub rap-otro" style="font-weight:400">${t === "prestamo" ? "No tienes deudas registradas." : "No hay categorías."} Toca ⋮ › Crear.</p>` : ""}</div>
      ${t === "prestamo" ? `<div class="dato"><span>Después de este pago debes</span><b class="rojo" id="rdebe">—</b></div>` : ""}
      <label>Nota<input name="nota" placeholder="Escribe una nota (opcional)" value="${esc(nota)}"></label>
      <label><span id="rfechaTxt">${fechaTxt()}</span><input name="fecha" type="date" value="${fecha}"></label>
      <button class="btn">Guardar</button>
      ${viejo ? `<button type="button" class="btn sec" onclick="borrarRapido('${t}','${viejo.id}')">Borrar este gasto</button>` : ""}</form>`, titulo);
  const deuda = () => (E.prestamos || []).find(x => x.persona === rapido.cat && saldoPrestamo(x) > 0);
  const pinta = () => { const r = $("#rdebe"), x = deuda(); if (r) r.textContent = x ? pesos(Math.max(0, saldoPrestamo(x) - (Number($("#rmonto").value.replace(/[^\d.]/g, "")) || 0))) : "—"; };
  document.querySelectorAll(".rap-cat").forEach(b => (b.onclick = () => { rapido.cat = b.dataset.c; document.querySelectorAll(".rap-cat").forEach(x => x.classList.toggle("on", x === b)); pinta(); }));
  // Ya pagado / Por pagar: cambia la fecha a «fecha límite»
  document.querySelectorAll(".rap-pago button").forEach(b => (b.onclick = () => {
    porPagar = b.dataset.p === "si";
    document.querySelectorAll(".rap-pago button").forEach(x => x.classList.toggle("on", x === b));
    $("#rfechaTxt").textContent = fechaTxt();
    if (!porPagar && viejo && !viejo.pagado) $("#fr2 [name=fecha]").value = hoyISO();
  }));
  $("#rmonto").oninput = pinta; pinta();
  if (!viejo) setTimeout(() => $("#rmonto") && $("#rmonto").focus(), 60);
  $("#fr2").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target)), monto = Number(String(d.monto).replace(/[^\d.]/g, "")) || 0;
    const cat = rapido.cat;
    if (!monto) return alert("Pon el monto.");
    if (!cat) return alert(t === "prestamo" ? "Elige a quién le pagas." : "Elige la categoría.");
    if (!d.fecha) return alert(porPagar ? "Pon la fecha límite." : "Pon la fecha.");
    if (t === "gasto") {
      // Sin «Plaza» en la captura (Sergio, 27 nov 2026: «Quita la sección de plaza en ese apartado»); si la dijo por voz, se guarda.
      const datos = { concepto: cat + (d.nota ? " · " + d.nota : ""), categoria: cat, plazaId: viejo ? viejo.plazaId || "" : op.plazaId || "", monto, nota: d.nota || "", pagado: !porPagar,
        fecha: porPagar ? "" : d.fecha, vence: porPagar ? d.fecha : viejo ? viejo.vence || "" : "" };
      if (viejo) Object.assign(viejo, datos); else E.gastos.push({ id: "G" + uid(), ...datos });
    } else if (t === "personal") {
      const datos = { mes: d.fecha.slice(0, 7), fecha: d.fecha, concepto: cat, monto, nota: d.nota || "" };
      if (viejo) Object.assign(viejo, datos); else E.gastosPersonales.push({ id: "P" + uid(), ...datos });
    } else { const x = deuda(); if (!x) return alert("No encontré esa deuda."); (x.abonos = x.abonos || []).push({ monto, fecha: d.fecha, nota: d.nota || "" }); }
    await guardar(); cerrarHoja(); render();
  };
}

/* ===== Dibujos en 2 estilos: Animados (caricatura, sin movimiento) y Realistas, más «Mis emojis» (Sergio, 27 nov 2026) ===== */
// Animados: Noto Color Emoji (Google, Apache 2.0). Realistas: Fluent Emoji 3D (Microsoft, MIT).
// Son imágenes (emojis/noto y emojis/3d, las arma herramientas/emojis.py) para que se vean igual en cualquier celular.
const CATALOGO = [
  ["Dinero y trabajo", "💵 💰 🤑 💳 🏦 🧾 💼 📈 📉 🪙 💸 🤝 📊 🗂️ 📋 ✍️ 📝 🖊️ 🏷️ 🧮 🔖 💲"],
  ["Casa y locales", "🏠 🏡 🏢 🏬 🏪 🏛️ 🏗️ 🏘️ 🔑 🗝️ 🚪 🪟 🛋️ 🛏️ 🚿 🛁 🚽 🪑 🧺 🪞"],
  ["Mantenimiento", "🔧 🔨 🪛 🪚 🧰 🔩 ⚙️ 🧱 🪣 🧹 🧽 🧴 🧯 🪜 🖌️ 🎨 💡 🔌 🔋 💧 🔥 ❄️ 🧊 🗑️ ♻️ 🪠"],
  ["Tiendas y servicios", "🛒 🛍️ 👗 👕 👖 👔 👟 👠 👜 👛 💄 💅 💇 💈 💍 🕶️ ⌚ 🧵 🪡 📦 📮 🖨️ 📷 💻 📱 📺 🖥️ 🎮 🎧 ☎️ 🧸 🚬"],
  ["Comida y bebida", "🍽️ 🌮 🌯 🍔 🍕 🌭 🍟 🍗 🥩 🍖 🍳 🥚 🍲 🍜 🍝 🍣 🍤 🦐 🥗 🥑 🌶️ 🍅 🥕 🌽 🍞 🥐 🧀 🥛 ☕ 🍵 🧃 🥤 🍺 🍻 🍷 🍹 🍾 🍰 🎂 🍩 🍪 🍫 🍬 🍦 🍉 🍎 🍌 🍇 🍓 🍋 🥞 🧁"],
  ["Transporte", "🚗 🚙 🚕 🛻 🚚 🚌 🏍️ 🛵 🚲 ⛽ 🅿️ 🛞 🚦 ✈️ 🚆 🚢"],
  ["Salud y cuidado", "💊 🩺 🏥 🦷 👓 🩹 💉 🧼 🪥 🧻 🌡️ 🩻"],
  ["Personas y familia", "👤 👥 👩 👨 👧 👦 👶 👵 👴 👪 👷 👮 🧑‍🍳 🧑‍🔧 🧑‍💼 🧑‍⚕️ 🙋 💃 🕺"],
  ["Escuela y oficina", "🎒 📚 📖 ✏️ 📐 🖍️ 🏫 🎓 📎 📌 📍 🗓️ ✉️ 📧"],
  ["Animales y plantas", "🐶 🐱 🐟 🐦 🐴 🐄 🐔 🐷 🦜 🦋 🐝 🐢 🐾 🌳 🌵 🌻 🌹 🌷 🌱 🍀 🌸 🪴"],
  ["Fiestas y diversión", "🎉 🎊 🎁 🎈 🎄 🎃 🎆 🎬 🎤 🎵 🎸 ⚽ 🏀 🏋️ 🏊 🎯 🎲 🎟️ 🏆 🏖️ 🧳 ⛪ 🕯️ 🛡️ ☀️ 🌈"],
  ["Caritas", "😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇 🙂 😉 😍 🥰 😘 😋 😜 🤪 😎 🤩 🥳 😏 😌 😔 😢 😭 😤 😠 😡 🤯 😳 😱 🤗 🤔 🤭 🤫 😐 😬 🙄 😮 😴 🤤 😵 🥴 🤢 🤧 😷 🤒 🤕 🤠 😈 🤡 💩 👻 💀 👽 🤖"],
  ["Corazones y manos", "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 💕 💞 💓 💗 💖 💘 💝 👍 👎 👌 ✌️ 🤞 🤟 🤘 🤙 👋 👏 🙌 🙏 💪 ✊ 👊 🫶"],
  ["Señales", "⭐ 🌟 ✨ ✅ ❌ ⚠️ 🔔 📣 🔒 🔓 🌙 ⏰ ⌛ 💯 🆕 🆓 ❓ ❗ 🔴 🟢 🔵 🟡 🟣 🟠"]
];
// Un dibujo se guarda como texto: «🛒» (animado) o «3d:🛒» (realista).
const claveEmoji = e => [...e].map(c => c.codePointAt(0)).filter(c => c !== 0xfe0f).map(c => c.toString(16)).join("-");
const estiloDib = v => (/^3d:/.test(v || "") ? "3d" : "");
const baseDib = v => String(v || "").replace(/^(3d|an):/, "");
const conEstilo = (e, s) => (s === "3d" ? "3d:" + e : e);
function dib(v, lento) {
  const e = baseDib(v);
  if (!e) return "";
  return `<img class="emo" src="emojis/${estiloDib(v) === "3d" ? "3d" : "noto"}/${claveEmoji(e)}.webp" alt="${esc(e)}" decoding="async"${lento ? ' loading="lazy"' : ""}>`;
}
// Si la imagen no carga (sin internet la primera vez), queda el emoji normal.
document.addEventListener("error", ev => { const t = ev.target; if (t && t.classList && t.classList.contains("emo")) t.replaceWith(document.createTextNode(t.alt)); }, true);
// Selector de dibujos (categorías y locales): estilo, «Mis emojis» y el catálogo. El valor va en un campo oculto.
let selDib = { valor: "", estilo: "", quitar: false, vacio: false };
const vistaDib = () => (selDib.valor ? dib(selDib.valor) : "—");
function selectorDibujo(nombre, valor, vacio) {
  selDib = { valor: valor || "", estilo: estiloDib(valor), quitar: false, vacio: !!vacio };
  return `<input type="hidden" name="${nombre}" id="dibValor" value="${esc(selDib.valor)}">
    <div class="sub">Dibujo: elige uno o agrega los tuyos</div>
    <div class="rap-propio"><span class="giro-ic" id="vistaDib" aria-hidden="true">${vistaDib()}</span><label>Tu propio dibujo (toca y elige un emoji del teclado)<input id="emojiPropio" placeholder="😀" autocomplete="off"></label>
      <button type="button" class="btn sec chico" id="emojiAgregar">＋ Agregar a mis emojis</button></div>
    <div class="seg dib-estilos">${[["", "Animados"], ["3d", "Realistas"]].map(([k, n]) => `<button type="button" class="${k === selDib.estilo ? "on" : ""}" data-s="${k}">${n}</button>`).join("")}</div>
    <div id="dibGrid" class="dib-grid">${gridDibujos()}</div>
    <p class="creditos">Animados: Noto Color Emoji de Google (Apache 2.0). Realistas: Fluent Emoji de Microsoft (MIT).</p>`;
}
function gridDibujos() {
  const s = selDib.estilo, mis = E.misEmojis || [];
  const boton = e => { const v = conEstilo(e, s); return `<button type="button" class="rap-emo${v === selDib.valor ? " on" : ""}" data-e="${esc(e)}" aria-label="Dibujo ${esc(e)}">${dib(v, true)}</button>`; };
  return `${selDib.vacio ? `<button type="button" class="btn sec chico${selDib.valor ? "" : " on"}" data-e="">Según el giro</button>` : ""}
    ${mis.length ? `<div class="dib-sec"><b>Mis emojis</b><button type="button" class="btn sec chico" id="dibQuitar">${selDib.quitar ? "Listo" : "Quitar"}</button></div>
    ${selDib.quitar ? `<p class="sub" style="font-weight:400">Toca el que quieras quitar de tu lista.</p>` : ""}
    <div class="rap-emojis${selDib.quitar ? " quitando" : ""}" id="misEmojis">${mis.map(boton).join("")}</div>` : ""}
    ${CATALOGO.map(([t, l]) => `<div class="dib-sec"><b>${t}</b></div><div class="rap-emojis">${l.split(" ").map(boton).join("")}</div>`).join("")}`;
}
function activarSelector() {
  const pon = v => {
    selDib.valor = v; $("#dibValor").value = v; $("#vistaDib").innerHTML = vistaDib();
    document.querySelectorAll("#dibGrid [data-e]").forEach(b => b.classList.toggle("on", (b.dataset.e ? conEstilo(b.dataset.e, selDib.estilo) : "") === v));
  };
  const repinta = () => { $("#dibGrid").innerHTML = gridDibujos(); };
  $("#dibGrid").onclick = async ev => {
    if (ev.target.closest("#dibQuitar")) { selDib.quitar = !selDib.quitar; return repinta(); }
    const b = ev.target.closest("[data-e]"); if (!b) return;
    if (selDib.quitar && b.closest("#misEmojis")) { E.misEmojis = (E.misEmojis || []).filter(x => x !== b.dataset.e); await guardar(); if (!E.misEmojis.length) selDib.quitar = false; return repinta(); }
    $("#emojiPropio").value = "";
    pon(b.dataset.e ? conEstilo(b.dataset.e, selDib.estilo) : "");
  };
  document.querySelectorAll(".dib-estilos button").forEach(b => (b.onclick = () => {
    selDib.estilo = b.dataset.s; selDib.quitar = false;
    document.querySelectorAll(".dib-estilos button").forEach(x => x.classList.toggle("on", x === b));
    repinta();
    const e = baseDib(selDib.valor); if (e) pon(conEstilo(e, selDib.estilo));
  }));
  $("#emojiPropio").oninput = ev => { const e = primerDibujo(ev.target.value); if (e) pon(conEstilo(e, selDib.estilo)); };
  $("#emojiAgregar").onclick = async () => {
    const nuevos = todosDibujos($("#emojiPropio").value);
    if (!nuevos.length) { alert("Toca el campo de arriba, elige uno o varios emojis del teclado y luego «Agregar»."); return $("#emojiPropio").focus(); }
    E.misEmojis = [...new Set([...nuevos, ...(E.misEmojis || [])])].slice(0, 80);
    await guardar(); $("#emojiPropio").value = ""; selDib.quitar = false; repinta(); pon(conEstilo(nuevos[0], selDib.estilo));
  };
}
// Al guardar: si eligió un emoji que no está en la lista, se suma a «Mis emojis».
function recordarDibujo(v) {
  const e = baseDib(v);
  if (e && !CATALOGO.some(([, l]) => l.split(" ").includes(e)) && !(E.misEmojis || []).includes(e)) E.misEmojis = [e, ...(E.misEmojis || [])].slice(0, 80);
}
// Todos los emojis de un texto (sin letras), sin repetir.
function todosDibujos(txt) {
  const t = String(txt || "");
  const gs = window.Intl && Intl.Segmenter ? [...new Intl.Segmenter("es", { granularity: "grapheme" }).segment(t)].map(x => x.segment) : [...t];
  return [...new Set(gs.filter(g => /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(g)))];
}
const nombreTipo = t => ({ gasto: "Gasto", personal: "Personal", prestamo: "Préstamo" }[t]);
// Desde dónde se abrió: la captura rápida o la pantalla Más › Categorías.
let catDesde = "captura";
function despuesCat(t, elegida) { if (catDesde === "pantalla") { cerrarHoja(); render(); } else movimiento(t, elegida); }
function vCategorias(arg) {
  const t = arg === "personal" ? "personal" : "gasto", lista = categorias(t);
  rapido.tipo = t; catDesde = "pantalla";
  pantalla("Categorías", "Crea, edita o borra las tuyas", `
    <div class="seg rap-tabs">${[["gasto", "Gasto"], ["personal", "Personal"]].map(([k, n]) => `<a class="${k === t ? "on" : ""}" href="#/categorias/${k}">${n}</a>`).join("")}</div>
    <button class="btn" onclick="rapido.tipo='${t}';catDesde='pantalla';formCategoria(-1)">${ic("mas")}Crear categoría</button>
    <div class="card">${lista.map(([n, e], i) => `<div class="fila"><span class="giro-ic" aria-hidden="true">${dib(e)}</span><div><b>${esc(n)}</b></div>
      <button class="ic-btn" onclick="rapido.tipo='${t}';catDesde='pantalla';formCategoria(${i})" aria-label="Editar ${esc(n)}">✏️</button>
      <button class="ic-btn" onclick="rapido.tipo='${t}';catDesde='pantalla';borrarCategoria(${i})" aria-label="Borrar ${esc(n)}">🗑️</button></div>`).join("") || '<div class="vacio">Sin categorías</div>'}</div>
    <p class="sub" style="font-weight:400">También desde Inicio: Gasto o Personal › ⋮. Las deudas se manejan en Más › Préstamos.</p>`, "#/mas");
}
function listaCategorias(modo) {
  const t = rapido.tipo, deudas = t === "prestamo";
  const filas = deudas ? (E.prestamos || []).map((x, i) => [i, x.persona, x.icono || "🤝", `debes ${pesos(saldoPrestamo(x))}`]) : categorias(t).map(([n, e], i) => [i, n, e, ""]);
  hoja(`<p class="sub" style="font-weight:400">${modo === "editar" ? "Toca la que quieras cambiar." : "Toca la que quieras borrar. Lo que ya registraste no se borra."}</p>
    <div class="card">${filas.length ? filas.map(([i, n, e, x]) => `<button type="button" class="fila cat-fila" onclick="${modo === "editar" ? `formCategoria(${i})` : `borrarCategoria(${i})`}"><span class="giro-ic" aria-hidden="true">${dib(e)}</span><div><b>${esc(n)}</b>${x ? `<small>${x}</small>` : ""}</div><span class="${modo === "borrar" ? "rojo" : ""}">${modo === "editar" ? "✏️" : "🗑️"}</span></button>`).join("") : '<div class="vacio">No hay nada todavía</div>'}</div>
    <button class="btn sec" onclick="formCategoria(-1)">＋ Crear ${deudas ? "deuda" : "categoría"}</button>
    <button class="btn sec" onclick="despuesCat('${t}')">Volver</button>`, `${modo === "editar" ? "Editar" : "Borrar"} ${deudas ? "deudas" : "categorías"} · ${nombreTipo(t)}`);
}
function formCategoria(i) {
  const t = rapido.tipo, deudas = t === "prestamo";
  if (deudas) return formDeuda(i);
  const lista = categorias(t), [viejo, dib0] = lista[i] || ["", "📌"];
  hoja(`<form id="fcat"><label>Nombre<input name="nombre" value="${esc(viejo)}" placeholder="Ej. Súper" required></label>
    ${i >= 0 ? `<p class="sub" style="font-weight:400">Si le cambias el nombre, también se cambia en lo que ya registraste.</p>` : ""}
    <div class="dos"><button class="btn">Guardar</button><button type="button" class="btn sec" onclick="despuesCat('${t}')">Volver</button></div>
    ${selectorDibujo("dibujo", dib0)}</form>`, (i < 0 ? "Nueva categoría · " : "Editar · ") + nombreTipo(t));
  activarSelector();
  $("#fcat").onsubmit = async ev => {
    ev.preventDefault();
    const fd = new FormData(ev.target), nuevo = fd.get("nombre").trim(), elegido = fd.get("dibujo") || "📌";
    if (!nuevo) return;
    recordarDibujo(elegido);
    if (lista.some(([n], k) => k !== i && n.toLowerCase() === nuevo.toLowerCase())) return alert("Ya existe una categoría con ese nombre.");
    if (i < 0) lista.push([nuevo, elegido]);
    else {
      lista[i] = [nuevo, elegido];
      if (nuevo !== viejo) { // lo ya registrado sigue a la categoría
        if (t === "personal") for (const g of E.gastosPersonales) if (g.concepto === viejo) g.concepto = nuevo;
        if (t === "gasto") for (const g of E.gastos) if (g.categoria === viejo) { g.categoria = nuevo; if (g.concepto === viejo || g.concepto.startsWith(viejo + " · ")) g.concepto = nuevo + g.concepto.slice(viejo.length); }
      }
    }
    await guardar(); despuesCat(t, nuevo);
  };
}
// El primer dibujo (emoji) de lo que escribió; si escribió letras, no cuenta.
function primerDibujo(txt) {
  const t = String(txt || "").trim(); if (!t) return "";
  const g = window.Intl && Intl.Segmenter ? [...new Intl.Segmenter("es", { granularity: "grapheme" }).segment(t)].map(x => x.segment)[0] : [...t][0];
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(g) ? g : "";
}
async function borrarCategoria(i) {
  const t = rapido.tipo;
  if (t === "prestamo") {
    const x = E.prestamos[i];
    if (!x || !confirm(`¿Borrar la deuda con ${x.persona} y sus pagos?`)) return;
    E.prestamos.splice(i, 1);
  } else {
    const lista = categorias(t), [n] = lista[i] || [];
    if (!n || !confirm(`¿Borrar «${n}»? Lo que ya registraste con esta categoría no se borra.`)) return;
    lista.splice(i, 1);
  }
  await guardar();
  if (catDesde === "pantalla") render(); else listaCategorias("borrar");
}

/* ===== Préstamos: dinero que Sandra DEBE y los pagos que hace (Sergio, 27 nov 2026) ===== */
const pagadoPrestamo = x => (x.abonos || []).reduce((t, a) => t + Number(a.monto || 0), 0);
const saldoPrestamo = x => Math.max(0, Number(x.monto || 0) - pagadoPrestamo(x));
function vPrestamos() {
  const ps = E.prestamos || [], total = ps.reduce((t, x) => t + saldoPrestamo(x), 0);
  pantalla("Préstamos", "Lo que debes", `
    <div class="kpi"><span>Debes en total</span><b class="${total ? "rojo" : ""}">${pesos(total)}</b></div>
    <div class="dos"><button class="btn" onclick="movimiento('prestamo')">${ic("pago")}Pagar</button><button class="btn sec" onclick="editarPrestamo('')">${ic("mas")}Nueva deuda</button></div>
    <div class="card">${ps.length ? ps.map(x => `<div class="fila" onclick="verPrestamo('${x.id}')"><span class="giro-ic" aria-hidden="true">${dib(x.icono || "🤝")}</span><div><b>${esc(x.persona)}</b><small>Te prestó ${pesos(x.monto)} · pagado ${pesos(pagadoPrestamo(x))}${x.nota ? " · " + esc(x.nota) : ""}</small></div><span>${saldoPrestamo(x) > 0 ? `<b class="rojo">${pesos(saldoPrestamo(x))}</b>` : chip(["Pagado", "v"])}</span></div>`).join("") : '<div class="vacio">Sin préstamos</div>'}</div>`, "#/mas");
}
function editarPrestamo(id) {
  catDesde = "pantalla"; rapido.tipo = "prestamo";
  formDeuda((E.prestamos || []).findIndex(p => p.id === id));
}
// Nueva deuda con el mismo formato de la captura: monto grande con teclado de números, dibujo y nota (Sandra, 28 nov 2026).
function formDeuda(i) {
  E.prestamos = E.prestamos || [];
  const x = E.prestamos[i] || { persona: "", monto: "", fecha: hoyISO(), nota: "", icono: "🤝" };
  hoja(`<form id="fcat" class="rapido">
    <input id="rmonto" class="rap-monto" name="monto" type="text" inputmode="decimal" placeholder="$0" autocomplete="off" aria-label="Cuánto debes en total" value="${x.monto ? esc(x.monto) : ""}" required>
    <div class="sub">Cuánto debes en total</div>
    <label>¿Quién te prestó?<input name="persona" value="${esc(x.persona)}" placeholder="Ej. Banco, Mami" required></label>
    <label>Nota<input name="nota" value="${esc(x.nota)}" placeholder="Escribe una nota (opcional)"></label>
    <label>Fecha<input name="fecha" type="date" value="${esc(x.fecha || hoyISO())}"></label>
    <div class="dos"><button class="btn">Guardar</button><button type="button" class="btn sec" onclick="despuesCat('prestamo')">Volver</button></div>
    ${selectorDibujo("dibujo", x.icono || "🤝")}</form>`, i < 0 ? "Nueva deuda" : "Editar deuda");
  activarSelector();
  if (i < 0) setTimeout(() => $("#rmonto") && $("#rmonto").focus(), 60);
  $("#fcat").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target)), monto = Number(String(d.monto).replace(/[^\d.]/g, "")) || 0, persona = String(d.persona || "").trim();
    if (!monto) return alert("Pon cuánto debes.");
    if (!persona) return alert("Escribe quién te prestó.");
    const icono = d.dibujo || "🤝";
    recordarDibujo(icono);
    if (i < 0) E.prestamos.push({ id: "R" + uid(), persona, monto, fecha: d.fecha, nota: d.nota || "", icono, abonos: [] });
    else Object.assign(E.prestamos[i], { persona, monto, fecha: d.fecha, nota: d.nota || "", icono });
    await guardar(); despuesCat("prestamo", persona);
  };
}
function verPrestamo(id) {
  const x = E.prestamos.find(p => p.id === id);
  hoja(`<div class="dato"><span>Te prestó</span>${pesos(x.monto)} · ${fechaBonita(x.fecha)}</div>
    ${(x.abonos || []).map(a => `<div class="dato"><span>Pagaste ${fechaBonita(a.fecha)}${a.nota ? " · " + esc(a.nota) : ""}</span>${pesos(a.monto)}</div>`).join("")}
    <div class="dato"><span>Aún debes</span><b class="rojo">${pesos(saldoPrestamo(x))}</b></div>
    <button class="btn" onclick="rapido.cat='${esc(x.persona)}';movimiento('prestamo','${esc(x.persona)}')">${ic("pago")}Registrar pago</button>
    <button class="btn sec" onclick="editarPrestamo('${x.id}')">Editar</button>
    <button class="btn sec" onclick="borrarPrestamo('${x.id}')">Borrar</button>`, x.persona);
}
async function borrarPrestamo(id) {
  if (!confirm("¿Borrar este préstamo y sus pagos?")) return;
  E.prestamos = E.prestamos.filter(p => p.id !== id); await guardar(); cerrarHoja(); render();
}

/* ===== Reporte con el formato de la hoja de Sandra, del mes o de la semana =====
   Sergio, 28 nov 2026: «cualquier reporte que se vaya a emitir, que sea con este formato y bajo esas indicaciones».
   Sandra: «en Gris los locales vacios y en verdecito menta los que tienen adeudo»; «metemos todos los movimientos de dinero menos lo de gastos personales».
   Saldo = ingresos − gastos + Deuda Sandy (se suma, como en su hoja) = Banco + Efectivo = Total entregado. */
const lunesDe = f => sumarDias(f, -((aFecha(f).getDay() + 6) % 7));
const fechaCorta = f => { const d = aFecha(f); return d.getDate() + " " + MESES[d.getMonth()].slice(0, 3); };
const pesoSigno = n => (Math.round(Number(n) || 0) < 0 ? "-" : "") + pesos(Math.abs(Number(n) || 0));
function periodoDe(arg) {
  if (/^s\d{4}-\d{2}-\d{2}$/.test(arg || "")) {
    const desde = lunesDe(arg.slice(1)), hasta = sumarDias(desde, 6);
    return { tipo: "semana", clave: "s" + desde, desde, hasta, titulo: `${fechaCorta(desde)} al ${fechaCorta(hasta)}`, cabeza: `SEMANA ${fechaCorta(desde)} AL ${fechaCorta(hasta)}`.toUpperCase(),
      año: hasta.slice(0, 4), ant: "s" + sumarDias(desde, -7), sig: "s" + sumarDias(desde, 7) };
  }
  const mes = /^\d{4}-\d{2}$/.test(arg || "") ? arg : mesActual(), [y, m] = mes.split("-").map(Number);
  return { tipo: "mes", clave: mes, desde: mes + "-01", hasta: `${mes}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`, titulo: nombreMes(mes), cabeza: MESES[m - 1].toUpperCase(),
    año: String(y), ant: sumarMeses(mes, -1), sig: sumarMeses(mes, 1) };
}
// Nombre del local en el reporte: el que Sandra le ponga (Editar local › Nombre en el reporte), o el del inquilino.
const primerNombre = n => { const w = String(n || "").trim().split(/\s+/); return (w[0] || "") + (w[0] && (w[0].length <= 2 || w[0].endsWith(".")) && w[1] ? " " + w[1] : ""); };
const nombreReporte = (l, c) => String(l.alias || "").trim() || (c ? primerNombre(c.inquilino.nombre) : "") || l.giro || l.numero;
function reporteDe(per) {
  const en = f => !!f && f >= per.desde && f <= per.hasta, hoy = hoyISO(), mesFin = per.hasta.slice(0, 7);
  const hist = per.tipo === "mes" ? (E.historico || {})[per.clave] : null;
  const ingresos = [], usados = new Set();
  // Meses del Excel (antes de la app): tal como estaban anotados.
  if (hist) for (const x of hist.ingresos || []) ingresos.push({ plaza: x.plaza || "", nombre: x.concepto, local: "", monto: Number(x.monto || 0), nota: x.nota || "", tono: /^vac[ií]o/i.test(x.concepto || "") ? "vacio" : "" });
  for (const p of E.plazas) for (const l of E.locales.filter(l => l.plazaId === p.id)) {
    const cs = E.contratos.filter(c => c.localId === l.id);
    const pagos = E.pagos.filter(x => en(x.fecha) && cs.some(c => c.id === x.contratoId));
    pagos.forEach(x => usados.add(x));
    if (hist && !pagos.length && !notaDe(l.id, mesFin)) continue;
    const c = contratoActivo(l.id) || cs.filter(c => cubreMes(c, mesFin)).pop();
    const monto = pagos.reduce((s, x) => s + Number(x.monto || 0), 0);
    const debe = c ? mesesCobro(c, mesFin).map(m => cargo(c, m)).filter(x => x.saldo > 0 && x.limite < hoy).reduce((s, x) => s + x.saldo, 0) : 0;
    const vacio = !c && !pagos.length && l.estado !== "rentado";
    // Columna D: desglose de lo pagado por mes de renta («$2,000 de febrero · $3,000 de marzo») y las notas de Sandra en los pagos (Sergio, 29 nov 2026).
    const porMes = {};
    for (const x of pagos) { const k = x.mes || ""; porMes[k] = (porMes[k] || 0) + Number(x.monto || 0); }
    const claves = Object.keys(porMes).sort();
    // Si pagó completo solo su mes y no debe nada, no hace falta desglose (Sergio, 29 nov 2026: «Si pagó completo y no tiene adeudo no necesita desglose»).
    const quedo = m => (c && m && cubreMes(c, m) ? cargo(c, m).saldo : 0);
    const desglose = claves.length > 1 || (claves.length === 1 && (per.tipo === "semana" || claves[0] !== per.clave || quedo(claves[0]) > 0)) ? claves.map(m => pesos(porMes[m]) + (m ? " de " + MESES[Number(m.slice(5)) - 1] + (m.slice(0, 4) !== mesFin.slice(0, 4) ? " " + m.slice(0, 4) : "") + (c && cubreMes(c, m) ? (quedo(m) > 0 ? " (abono)" : " (completo)") : "") : "")).join(" · ") : "";
    const notas = [...new Set(pagos.map(x => String(x.nota || "").trim()).filter(Boolean))].join(" · ");
    // Lo que deben va abajo en «Debo rentas», no en la nota (Sergio, 29 nov 2026: «que me diga cuánto pagó»).
    const nota = [desglose, notas, notaDe(l.id, mesFin), !c && l.estado === "rentado" ? "sin datos" : ""].filter(Boolean).join(" · ");
    ingresos.push({ plaza: p.nombre, nombre: vacio ? { venta: "En venta", entrega: "Por entregar" }[l.estado] || "Vacío" : nombreReporte(l, c), local: l.numero, monto, nota, tono: vacio ? "vacio" : debe || (c && !monto) ? "debe" : "" });
  }
  for (const x of E.pagos) if (en(x.fecha) && !usados.has(x)) ingresos.push({ plaza: "", nombre: "Otro ingreso", local: "", monto: Number(x.monto || 0), nota: x.nota || "", tono: "" });
  // Gastos: todo el dinero que salió menos lo personal (gastos pagados, reparaciones que pagó Sandra y pagos de préstamos).
  const gastos = [];
  if (hist) for (const g of hist.gastos || []) gastos.push({ concepto: g.concepto, monto: Number(g.monto || 0), nota: g.nota || "", fecha: "" });
  for (const g of E.gastos) if (g.pagado && en(g.fecha)) gastos.push({ concepto: g.concepto, monto: Number(g.monto || 0), nota: plaza(g.plazaId).nombre, fecha: g.fecha });
  for (const r of E.reparaciones) if (r.quienPaga !== "Inquilino" && en(r.fecha)) { const l = local(r.localId); gastos.push({ concepto: r.titulo, monto: Number(r.costo || 0), nota: l ? nombreLocal(l) : "", fecha: r.fecha }); }
  // Abonos a deudas: no entran a ingresos ni a gastos; Sandra los anota a mano (9 dic 2026).
  gastos.sort((a, b) => (a.fecha || "").localeCompare(b.fecha || ""));
  // Deuda Sandy sale sola de Préstamos (lo que le prestaron en ese periodo). Sergio, 29 nov 2026: «que la haga toda su chamba».
  // Lo anotado a mano se queda, salvo si repite un préstamo (mismo monto y el nombre de quien prestó): así no se cuenta doble.
  const norm = t => " " + sinAcento(String(t || "").toLowerCase()).replace(/[^a-z0-9]+/g, " ").trim() + " ";
  // Préstamos: el saldo pendiente sale cada mes hasta liquidarse; el total de Deuda Sandy suma anteriores y nuevas (Sandra, 8 dic 2026).
  const saldoAl = x => Math.max(0, Number(x.monto || 0) - (x.abonos || []).filter(a => (a.fecha || "") <= per.hasta).reduce((t, a) => t + Number(a.monto || 0), 0));
  const dePrestamos = (E.prestamos || []).filter(x => (en(x.fecha) || x.fecha < per.desde) && saldoAl(x) > 0).map(x => ({ prestamoId: x.id, concepto: "Préstamo " + x.persona + (x.nota ? " (" + x.nota + ")" : ""), persona: x.persona, monto: saldoAl(x), montoOrig: Number(x.monto || 0), fecha: x.fecha, arrastre: !en(x.fecha) }));
  const aMano = (E.deudaSandy || []).filter(x => en(x.fecha) && !dePrestamos.some(p => Number(x.monto || 0) === p.montoOrig && norm(p.persona).trim() && norm(x.concepto).includes(norm(p.persona))))
    .map(x => ({ id: x.id, concepto: x.concepto, monto: Number(x.monto || 0), fecha: x.fecha, pagada: !!x.pagadaEl }));
  const deuda = [...dePrestamos.map(({ persona, montoOrig, ...d }) => d), ...aMano].sort((a, b) => a.fecha.localeCompare(b.fecha));
  const suma = a => a.reduce((s, x) => s + Number(x.monto || 0), 0);
  // «Debo rentas» (como la hoja de Sandra): lo que quedó sin pagar de la renta de ese mes, por recuperar. Es aparte: no suma ni resta al saldo.
  const debo = per.tipo === "mes" ? activos().filter(c => cubreMes(c, per.clave)).map(c => ({ c, x: cargo(c, per.clave), l: local(c.localId) })).filter(o => o.x.saldo > 0)
    .map(o => ({ cid: o.c.id, nombre: nombreReporte(o.l, o.c), local: o.l ? o.l.numero : "", monto: o.x.saldo })) : [];
  // Deuda Sandy del reporte = deudas anteriores pendientes + deudas nuevas (Sandra, 8 dic 2026: «para saber cuánto dinero debo aún»).
  const tI = suma(ingresos), tG = suma(gastos), tD = suma(deuda);
  const tPago = (E.prestamos || []).flatMap(x => x.abonos || []).filter(a => en(a.fecha)).reduce((t, a) => t + Number(a.monto || 0), 0);
  return { per, ingresos, gastos, deuda, debo, tDebo: suma(debo), tI, tG, tD, tPago, saldo: tI + tPago - tG, // Ingresos + Pago Sandy − Gastos (Sandra, 9 dic 2026) delExcel: !!hist, entregadoExcel: hist ? Number(hist.entregado || 0) : 0,
    efectivoPagos: E.pagos.filter(x => en(x.fecha) && /efectivo/i.test(x.forma || "")).reduce((s, x) => s + Number(x.monto || 0), 0) };
}
// Banco, efectivo y fecha de entrega los pone Sandra; no se congelan al cerrar el mes.
function conEntrega(R) {
  const ent = (E.entregas || {})[R.per.clave] || {}, manual = ent.efectivo !== undefined && ent.efectivo !== "";
  const efectivo = manual ? Number(ent.efectivo) || 0 : R.efectivoPagos || 0;
  return { ...R, efectivo, efectivoManual: manual, banco: R.saldo - efectivo, entregado: R.saldo, fechaEntrega: ent.fecha || "" };
}
const reporteVivo = per => { const c = per.tipo === "mes" ? cierreGuardado(per.clave) : null; return conEntrega(c && c.reporte ? c.reporte : reporteDe(per)); };
let REP = null;
function vReporte(arg) {
  if (/^\d{4}$/.test(arg || "")) return vReporteAnual(arg);
  const per = periodoDe(arg), cerrado = per.tipo === "mes" ? cierreGuardado(per.clave) : null, fijo = !!(cerrado && cerrado.reporte);
  const R = (REP = reporteVivo(per));
  const aMes = per.tipo === "mes" ? per.clave : per.desde.slice(0, 7);
  const aSemana = per.tipo === "semana" ? per.clave : "s" + lunesDe(per.clave === mesActual() ? hoyISO() : per.desde);
  pantalla("Reporte", per.tipo === "mes" ? "Del mes" : "De la semana", `
    <div class="seg rap-tabs rep-tipo"><a class="${per.tipo === "mes" ? "on" : ""}" href="#/reporte/${aMes}">Mes</a><a class="${per.tipo === "semana" ? "on" : ""}" href="#/reporte/${aSemana}">Semana</a></div>
    <div class="mesnav"><a href="#/reporte/${per.ant}" aria-label="${per.tipo === "mes" ? "Mes anterior" : "Semana anterior"}"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></a><b>${esc(per.titulo)}</b><a href="#/reporte/${per.sig}" aria-label="${per.tipo === "mes" ? "Mes siguiente" : "Semana siguiente"}">${ic("flecha")}</a></div>
    ${fijo ? `<p class="aviso">Mes cerrado: es la copia guardada. Para cambiarlo, reábrelo en <a href="#/cierre/${per.clave}">Cierre de mes</a>.</p>` : ""}
    ${R.delExcel ? `<p class="aviso">Mes del Excel (antes de la app). Los gastos que se separaron como personales no salen aquí.</p>` : ""}
    ${htmlReporte(R, fijo)}
    <div class="rep-ley"><span><i class="sw vacio"></i>Vacío</span><span><i class="sw debe"></i>Con adeudo</span><span><i class="sw deu"></i>Deuda Sandy</span><span><i class="sw debo"></i>Debo rentas</span></div>
    <div class="dos"><button class="btn" onclick="reporteArchivo('pdf')">${ic("pdf")}PDF</button><button class="btn sec" onclick="reporteArchivo('csv')">${ic("gasto")}Excel (CSV)</button></div>
    <a class="btn sec chico" href="#/reporte/${per.año}">Para el contador (todo el año)</a>
    <p class="sub" style="font-weight:400">Ingresos = pagos recibidos ${per.tipo === "mes" ? "en el mes" : "en la semana"}. Gastos = gastos pagados y reparaciones. Lo personal no entra. Deuda Sandy = lo que falta por pagar de cada deuda (informativo). Saldo = Ingresos + Pago Sandy (abonos del periodo) − Gastos.</p>`, "#/mas");
}
function htmlReporte(R, fijo) {
  let plazaAnt = null, ing = "";
  for (const x of R.ingresos) {
    if (x.plaza !== plazaAnt) { ing += `<tr class="rep-plaza"><td colspan="3">${esc(x.plaza || "Otros")}</td></tr>`; plazaAnt = x.plaza; }
    ing += `<tr class="${x.tono ? "t-" + x.tono : ""}"><td>${esc(x.nombre)}${x.local ? `<small>${esc(x.local)}</small>` : ""}</td><td class="m">${x.tono === "vacio" && !x.monto ? "" : x.monto ? pesos(x.monto) : "—"}</td><td class="nota">${esc(x.nota)}</td></tr>`;
  }
  const gas = R.gastos.map(g => `<tr><td>${esc(g.concepto)}${g.nota ? `<small>${esc(g.nota)}</small>` : ""}</td><td class="m">${pesos(g.monto)}</td></tr>`).join("") || `<tr><td colspan="2" class="vacio-t">Sin gastos</td></tr>`;
  const deu = R.deuda.map(d => `<tr class="deu-f"><td>${fijo ? esc(d.concepto) : d.prestamoId ? `<button type="button" class="rep-link" onclick="verPrestamo('${d.prestamoId}')">${esc(d.concepto)}</button><small>De Préstamos</small>` : `<button type="button" class="rep-link" onclick="editarDeudaSandy('${d.id}')">${esc(d.concepto)}</button>`}${d.pagada ? "<small>Ya se pagó</small>" : ""}</td><td class="m">${pesos(d.monto)}</td></tr>`).join("")
    || `<tr><td colspan="2" class="vacio-t">Nada ${R.per.tipo === "mes" ? "este mes" : "esta semana"}</td></tr>`;
  const ent = R.fechaEntrega ? `Entregado ${aFecha(R.fechaEntrega).getDate()}/${aFecha(R.fechaEntrega).getMonth() + 1}` : "Sin entregar";
  return `<div class="rep">
    <div class="rep-cab"><span class="rep-mes">${esc(R.per.cabeza)}</span><span class="rep-año">${R.per.año}</span><button type="button" class="rep-ent" onclick="editarEntrega()" aria-label="Fecha de entrega y efectivo">${ent} ✏️</button></div>
    <div class="rep-cols">
      <div class="rep-col"><table class="rep-t ing"><thead><tr><th colspan="3">INGRESOS</th></tr></thead><tbody>${ing}</tbody>
        <tfoot><tr class="tot"><td>Total:</td><td class="m">${pesos(R.tI)}</td><td></td></tr></tfoot></table></div>
      <div class="rep-col"><table class="rep-t gas"><thead><tr><th colspan="2">GASTOS</th></tr></thead><tbody>${gas}</tbody>
        <tfoot><tr class="tot"><td>Total:</td><td class="m">${pesos(R.tG)}</td></tr></tfoot></table>
        <table class="rep-t deu"><thead><tr><th colspan="2">Deuda Sandy</th></tr></thead><tbody>${deu}</tbody></table>
        ${fijo ? "" : `<button type="button" class="btn sec chico" onclick="editarDeudaSandy('')">${ic("mas")}Agregar a Deuda Sandy</button>`}
        ${R.per.tipo === "mes" ? `<table class="rep-t deu"><thead><tr><th colspan="2">Debo rentas</th></tr></thead><tbody>${(R.debo || []).map(d => `<tr class="debo-f"><td>${fijo || !d.cid ? esc(d.nombre) : `<button type="button" class="rep-link" onclick="detalleCargo('${d.cid}','${R.per.clave}')">${esc(d.nombre)}</button>`}${d.local ? `<small>${esc(d.local)}</small>` : ""}</td><td class="m">${pesos(d.monto)}</td></tr>`).join("") || `<tr><td colspan="2" class="vacio-t">Nadie debe este mes</td></tr>`}</tbody></table>` : ""}</div>
    </div>
    <div class="rep-cols">
      <table class="rep-t res"><tbody>
        <tr class="r-ing"><td>Total Ingresos:</td><td class="m">${pesos(R.tI)}</td></tr>
        <tr class="r-deu"><td>Pago Sandy</td><td class="m">${pesos(R.tPago || 0)}</td></tr>
        <tr class="r-gas"><td>Total Gastos:</td><td class="m">${pesos(R.tG)}</td></tr>
        <tr class="r-sal"><td>Saldo:</td><td class="m">${pesoSigno(R.saldo)}</td></tr></tbody></table>
      <table class="rep-t res"><tbody>
        <tr><td>Banco</td><td class="m">${pesoSigno(R.banco)}</td></tr>
        <tr><td>Efectivo${R.efectivoManual ? "" : "<small>pagos en efectivo</small>"}</td><td class="m">${pesoSigno(R.efectivo)}</td></tr>
        <tr class="r-sal"><td>Total Entregado:</td><td class="m">${pesoSigno(R.entregado)}</td></tr></tbody></table>
    </div>
    ${R.delExcel && R.entregadoExcel ? `<p class="sub" style="font-weight:400">Entregado según el Excel: ${pesoSigno(R.entregadoExcel)}</p>` : ""}
  </div>`;
}
// Pago Sandy: renglones que Sandra agrega, cambia o borra; solo informativos (Sandra, 8 dic 2026).
// Un toque para dejarla en ceros cuando ya se pagó, sin volver a editar (Sergio, 29 nov 2026).
async function deudaSandyPagada(id) {
  const x = (E.deudaSandy || []).find(d => d.id === id); if (!x) return;
  if (!confirm(`¿«${x.concepto}» ya se pagó? Queda en $0.`)) return;
  x.montoAntes = Number(x.monto || 0); x.monto = 0; x.pagadaEl = hoyISO();
  await guardar(); cerrarHoja(); render();
}
function editarDeudaSandy(id) {
  E.deudaSandy = E.deudaSandy || [];
  const per = REP ? REP.per : periodoDe(""), hoy = hoyISO();
  const x = E.deudaSandy.find(d => d.id === id) || { id: "", concepto: "", monto: "", fecha: hoy >= per.desde && hoy <= per.hasta ? hoy : per.desde };
  hoja(`<form id="fds" class="rapido">
    <input id="rmonto" class="rap-monto" name="monto" type="text" inputmode="decimal" placeholder="$0" autocomplete="off" aria-label="Monto" value="${x.monto ? esc(x.monto) : ""}" required>
    <label>Concepto<input name="concepto" value="${esc(x.concepto)}" placeholder="Ej. Penalización tarjeta" required></label>
    <label>Fecha<input name="fecha" type="date" value="${esc(x.fecha)}"></label>
    <p class="sub" style="font-weight:400">Se suma al saldo, como en la hoja de Sandra.</p>
    <button class="btn">Guardar</button>
    ${x.id && Number(x.monto) ? `<button type="button" class="btn sec" onclick="deudaSandyPagada('${x.id}')">✅ Ya se pagó (queda en $0)</button>` : ""}
    ${x.id ? `<button type="button" class="btn sec" onclick="borrarDeudaSandy('${x.id}')">Borrar</button>` : ""}</form>`, x.id ? "Deuda Sandy" : "Agregar a Deuda Sandy");
  if (!x.id) setTimeout(() => $("#rmonto") && $("#rmonto").focus(), 60);
  $("#fds").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target)), monto = Number(String(d.monto).replace(/[^\d.-]/g, "")) || 0, concepto = String(d.concepto || "").trim();
    if (!monto) return alert("Pon el monto.");
    if (!concepto) return alert("Escribe el concepto.");
    const datos = { concepto, monto, fecha: d.fecha || hoy };
    if (x.id) Object.assign(x, datos); else E.deudaSandy.push({ id: "DS" + uid(), ...datos });
    await guardar(); cerrarHoja(); render();
  };
}
async function borrarDeudaSandy(id) {
  if (!confirm("¿Borrar este renglón de Deuda Sandy?")) return;
  E.deudaSandy = (E.deudaSandy || []).filter(x => x.id !== id);
  await guardar(); cerrarHoja(); render();
}
function editarEntrega() {
  if (!REP) return;
  const k = REP.per.clave, ent = (E.entregas = E.entregas || {})[k] || {};
  hoja(`<form id="fent">
    <label>¿Cuándo se entregó?<input name="fecha" type="date" value="${esc(ent.fecha || "")}"></label>
    <label>Efectivo<input name="efectivo" type="text" inputmode="decimal" placeholder="Vacío = ${pesos(REP.efectivoPagos)} pagados en efectivo" value="${esc(ent.efectivo ?? "")}"></label>
    <p class="sub" style="font-weight:400">Banco = Saldo − Efectivo. Total entregado = Banco + Efectivo.</p>
    <button class="btn">Guardar</button></form>`, "Entrega · " + REP.per.titulo);
  $("#fent").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target)), ef = String(d.efectivo || "").replace(/[^\d.-]/g, "");
    E.entregas[k] = { fecha: d.fecha || "", ...(ef !== "" ? { efectivo: Number(ef) || 0 } : {}) };
    await guardar(); cerrarHoja(); render();
  };
}
function reporteArchivo(tipo, R = REP) {
  if (!R) return;
  const nombre = "Reporte " + (R.per.tipo === "mes" ? nombreMes(R.per.clave) : "semana " + R.per.titulo);
  if (tipo === "csv") return compartirArchivo(new File([reporteCSV(R)], nombre + ".csv", { type: "text/csv" }), nombre);
  const f = reportePDF(R, nombre + ".pdf");
  if (f) compartirArchivo(f, nombre);
}
// Excel: ingresos a la izquierda y gastos a la derecha, como la hoja.
function reporteCSV(R) {
  const izq = [["", R.per.cabeza, R.per.año, ""], ["", "INGRESOS", "", ""]];
  let plazaAnt = null;
  for (const x of R.ingresos) { izq.push([x.plaza !== plazaAnt ? x.plaza : "", x.nombre + (x.local ? " (" + x.local + ")" : ""), x.tono === "vacio" && !x.monto ? "" : x.monto, x.nota]); plazaAnt = x.plaza; }
  izq.push(["", "Total:", R.tI, ""]);
  const der = [[R.fechaEntrega ? "Entregado " + fechaBonita(R.fechaEntrega) : "Sin entregar", ""], ["GASTOS", ""], ...R.gastos.map(g => [g.concepto + (g.nota ? " (" + g.nota + ")" : ""), g.monto]),
    ["Total:", R.tG], ["", ""], ["Deuda Sandy", ""], ...R.deuda.map(d => [d.concepto, d.monto]),
    ...(R.per.tipo === "mes" ? [["", ""], ["Debo Rentas", ""], ...(R.debo || []).map(d => [d.nombre + (d.local ? " (" + d.local + ")" : ""), d.monto])] : [])];
  const filas = [];
  for (let i = 0; i < Math.max(izq.length, der.length); i++) filas.push([...(izq[i] || ["", "", "", ""]), "", ...(der[i] || ["", ""])]);
  filas.push([], ["", "Total Ingresos:", R.tI, "", "", "Banco", R.banco], ["", "Pago Sandy", R.tPago || 0, "", "", "Efectivo", R.efectivo],
    ["", "Total Gastos:", R.tG, "", "", "Total Entregado:", R.entregado], ["", "Saldo:", R.saldo]);
  return csv(filas);
}
// PDF con los colores de la hoja: ingresos y gastos lado a lado; si no caben, siguen en la hoja siguiente.
function reportePDF(R, nombreArchivo) {
  if (!window.jspdf) { alert("Para hacer PDF necesitas internet la primera vez."); return null; }
  const doc = new window.jspdf.jsPDF({ unit: "pt", format: "letter" });
  const PW = doc.internal.pageSize.getWidth(), PH = doc.internal.pageSize.getHeight(), M = 24, G = 12, CW = (PW - 2 * M - G) / 2, TOPE = PH - M - 10;
  // Hoja carta con letra fija; las notas largas se acomodan en varias líneas.
  let k = 1, RH = 15;
  // Paleta de la app (Sergio, 29 nov 2026).
  const C = { mes: [161, 61, 165], ing: [194, 169, 200], ing2: [194, 169, 200], gas: [111, 208, 214], gas2: [196, 236, 238], mor: [74, 17, 103], deu: [230, 218, 233], debo: [201, 242, 225], sal: [111, 208, 214], vacio: [220, 211, 222], debe: [201, 242, 225], plaza: [244, 239, 246] };
  const txt = t => String(t ?? "").replace(/—/g, "-").replace(/−/g, "-");
  const letra = (f, i) => ((f.chicos && f.chicos[i]) ? 7 : f.grande ? 11 : 9) * k;
  const lineas = (f, w) => f.celdas.map((t, i) => { doc.setFont("helvetica", f.negrita ? "bold" : "normal"); doc.setFontSize(letra(f, i)); return doc.splitTextToSize(txt(t), Math.max(4, f.anchos[i] * w - 6)); });
  const altoDe = (f, w) => Math.max(RH, ...lineas(f, w).map((ls, i) => ls.length * letra(f, i) * 1.15 + 5 * k));
  const renglon = (x, y, w, f) => {
    const ls = lineas(f, w), h = altoDe(f, w);
    if (f.fondo) { doc.setFillColor(...f.fondo); doc.rect(x, y, w, h, "F"); }
    if (!f.sinBorde) { doc.setDrawColor(200, 200, 200); doc.setLineWidth(0.5); doc.rect(x, y, w, h); }
    let cx = x;
    f.celdas.forEach((t, i) => {
      const cw = f.anchos[i] * w, fs = letra(f, i), lh = fs * 1.15;
      doc.setFont("helvetica", f.negrita ? "bold" : "normal"); doc.setFontSize(fs); doc.setTextColor(...(f.blanco ? [255, 255, 255] : [25, 25, 25]));
      const y1 = y + (h - ls[i].length * lh) / 2 + fs * 0.85;
      ls[i].forEach((s, n) => {
        if (f.der && f.der[i]) doc.text(s, cx + cw - 3, y1 + n * lh, { align: "right" });
        else if (f.centro) doc.text(s, cx + cw / 2, y1 + n * lh, { align: "center" });
        else doc.text(s, cx + 3, y1 + n * lh);
      });
      cx += cw;
    });
    return h;
  };
  // Dibuja una columna; si se acaba la hoja, sigue arriba de la siguiente.
  const columna = (x, w, filas, y0) => {
    let pag = 1, y = y0;
    doc.setPage(1);
    for (const f of filas) {
      const h = altoDe(f, w);
      if (y + h > TOPE) { pag++; if (doc.getNumberOfPages() < pag) doc.addPage(); doc.setPage(pag); y = M; }
      renglon(x, y, w, f); y += h;
    }
    return { pag, y };
  };
  const AI = [0.5, 0.22, 0.28], AG = [0.7, 0.3], D3 = [false, true, false], D2 = [false, true];
  const izq = [{ celdas: ["INGRESOS"], anchos: [1], fondo: C.ing, negrita: true, centro: true }];
  let plazaAnt = null;
  for (const x of R.ingresos) {
    if (x.plaza !== plazaAnt) { izq.push({ celdas: [x.plaza || "Otros"], anchos: [1], fondo: C.plaza, negrita: true, chicos: [true] }); plazaAnt = x.plaza; }
    izq.push({ celdas: [x.nombre + (x.local ? " (" + x.local + ")" : ""), x.tono === "vacio" && !x.monto ? "" : x.monto ? pesos(x.monto) : "-", x.nota], anchos: AI, der: D3, chicos: [false, false, true], fondo: x.tono === "vacio" ? C.vacio : x.tono === "debe" ? C.debe : null });
  }
  izq.push({ celdas: ["Total:", pesos(R.tI), ""], anchos: AI, der: D3, fondo: C.mor, negrita: true, blanco: true });
  const der = [{ celdas: ["GASTOS"], anchos: [1], fondo: C.gas, negrita: true, centro: true },
    ...(R.gastos.length ? R.gastos.map(g => ({ celdas: [g.concepto, pesos(g.monto)], anchos: AG, der: D2 })) : [{ celdas: ["Sin gastos", ""], anchos: AG }]),
    { celdas: ["Total:", pesos(R.tG)], anchos: AG, der: D2, fondo: C.gas, negrita: true }];
  const deu = [{ celdas: ["Deuda Sandy", ""], anchos: AG, negrita: true }, ...R.deuda.map(d => ({ celdas: [d.concepto, pesos(d.monto)], anchos: AG, der: D2, fondo: C.deu })),
    ...(R.per.tipo === "mes" ? [{ celdas: ["", ""], anchos: AG, sinBorde: true }, { celdas: ["Debo Rentas", ""], anchos: AG, negrita: true }, ...(R.debo || []).map(d => ({ celdas: [d.nombre + (d.local ? " (" + d.local + ")" : ""), pesos(d.monto)], anchos: AG, der: D2, fondo: C.debo }))] : [])];
  const derTodo = [...der, { celdas: ["", ""], anchos: AG, sinBorde: true }, ...deu];
  const suma = (fs, w) => fs.reduce((t, f) => t + altoDe(f, w), 0);
  // La letra no cambia nunca (Sergio, 29 nov 2026): si no cabe, sigue en la hoja 2, 3, 4…
  k = 0.95; RH = 15 * k;
  // Encabezado: mes, año y entrega
  // Cabecera con el jardín, la niña y la mariposa (Sandra, 4 dic 2026: «que salga también el jardín … para que cuando se imprima se vea»).
  const CAB_W = PW - 2 * M, CAB_H = CAB_W * 170 / 2308;
  if (window.CABECERA_PNG) doc.addImage(window.CABECERA_PNG, "PNG", M, M, CAB_W, CAB_H);
  const y0 = M + (window.CABECERA_PNG ? CAB_H + 8 : 0);
  renglon(M, y0, CW * 0.72, { celdas: [R.per.cabeza], anchos: [1], fondo: C.mes, negrita: true, centro: true, grande: true, blanco: true });
  renglon(M + CW * 0.72, y0, CW * 0.28, { celdas: [R.per.año], anchos: [1], fondo: C.mes, negrita: true, centro: true, grande: true, blanco: true });
  renglon(M + CW + G, y0, CW, { celdas: [R.fechaEntrega ? "Entregado " + aFecha(R.fechaEntrega).getDate() + "/" + (aFecha(R.fechaEntrega).getMonth() + 1) : "Sin entregar"], anchos: [1], negrita: true, centro: true, grande: true });
  const top = y0 + RH * 1.8;
  const a = columna(M, CW, izq, top), b = columna(M + CW + G, CW, derTodo, top);
  // Resumen abajo, en la última hoja usada
  let pag = Math.max(a.pag, b.pag), y = (a.pag === b.pag ? Math.max(a.y, b.y) : a.pag > b.pag ? a.y : b.y) + RH;
  if (y + RH * 4 > TOPE) { pag++; doc.addPage(); y = M; }
  doc.setPage(pag);
  const AR = [0.6, 0.4], DR = [false, true];
  [["Total Ingresos:", pesos(R.tI), C.mor], ["Pago Sandy", pesos(R.tPago || 0), C.deu], ["Total Gastos:", pesos(R.tG), [255, 255, 255]], ["Saldo:", pesoSigno(R.saldo), C.sal]]
    .forEach(([t, v, c], i) => renglon(M, y + i * RH, CW * 0.8, { celdas: [t, v], anchos: AR, der: DR, fondo: c, negrita: i === 3, blanco: i === 0 }));
  [["Banco", pesoSigno(R.banco), null], ["Efectivo", pesoSigno(R.efectivo), null], ["Total Entregado:", pesoSigno(R.entregado), C.sal]]
    .forEach(([t, v, c], i) => renglon(M + CW + G, y + i * RH, CW, { celdas: [t, v], anchos: AR, der: DR, fondo: c, negrita: i === 2 }));
  // Pie con número de hoja
  const n = doc.getNumberOfPages();
  for (let i = 1; i <= n; i++) { doc.setPage(i); doc.setFont("helvetica", "normal"); doc.setFontSize(7.5); doc.setTextColor(120, 120, 120); doc.text(`Reporte ${txt(R.per.titulo)} · hoja ${i} de ${n}`, PW / 2, PH - M / 2, { align: "center" }); }
  return new File([doc.output("blob")], nombreArchivo, { type: "application/pdf" });
}

/* ===== Reporte del año para el contador ===== */
function vReporteAnual(y) {
  y = Number(y) || new Date().getFullYear();
  const pagosA = E.pagos.filter(p => p.fecha.startsWith(y));
  const gastosA = E.gastos.filter(g => g.pagado && (g.fecha || "").startsWith(y));
  const repA = E.reparaciones.filter(r => r.quienPaga !== "Inquilino" && (r.fecha || "").startsWith(y));
  const filas = MESES.map((m, i) => {
    const mm = `${y}-${String(i + 1).padStart(2, "0")}`;
    const ing = pagosA.filter(p => p.fecha.startsWith(mm)).reduce((s, p) => s + p.monto, 0);
    const gas = gastosA.filter(g => g.fecha.startsWith(mm)).reduce((s, g) => s + Number(g.monto), 0) + repA.filter(r => r.fecha.startsWith(mm)).reduce((s, r) => s + Number(r.costo || 0), 0);
    return [m, ing, gas];
  });
  const tI = filas.reduce((s, f) => s + f[1], 0), tG = filas.reduce((s, f) => s + f[2], 0);
  const porPlaza = E.plazas.map(p => [p.nombre, pagosA.filter(x => { const c = E.contratos.find(c => c.id === x.contratoId); return c && local(c.localId).plazaId === p.id; }).reduce((s, x) => s + x.monto, 0)]);
  const morales = E.contratos.filter(c => /moral/.test(c.inquilino.tipo) && pagosA.some(p => p.contratoId === c.id));
  pantalla("Para el contador", String(y), `
    <div class="mesnav"><a href="#/reporte/${y - 1}" aria-label="Año anterior"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></a><b>${y}</b><a href="#/reporte/${y + 1}" aria-label="Año siguiente">${ic("flecha")}</a></div>
    <div class="kpis"><div class="kpi"><span>Cobrado</span><b>${pesos(tI)}</b></div><div class="kpi"><span>Ganancia</span><b>${pesos(tI - tG)}</b></div></div>
    <div class="card"><table class="tabla"><tr><th>Mes</th><th>Cobrado</th><th>Gastos</th></tr>${filas.map(f => `<tr><td>${f[0].slice(0, 3)}</td><td>${pesos(f[1])}</td><td>${pesos(f[2])}</td></tr>`).join("")}
    <tr><th>Total</th><th>${pesos(tI)}</th><th>${pesos(tG)}</th></tr></table></div>
    <h2>Por plaza</h2><div class="card">${porPlaza.map(([n, v]) => `<div class="dato"><span>${esc(n)}</span>${pesos(v)}</div>`).join("")}</div>
    ${morales.length ? `<div class="card aviso">${morales.length} inquilino(s) son empresa: deben retenerte impuestos. Pásale este reporte a tu contador.</div>` : ""}
    <button class="btn" onclick="exportarExcel(${y})">Descargar para el contador (Excel)</button>`, "#/reporte");
}
function csv(filas) { return "﻿" + filas.map(f => f.map(x => `"${String(x ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n"); }
function exportarExcel(y) {
  const filas = [["Fecha", "Mes de renta", "Plaza", "Local", "Inquilino", "RFC", "Tipo", "Monto", "Forma de pago"]];
  for (const p of E.pagos.filter(p => p.fecha.startsWith(y)).sort((a, b) => a.fecha.localeCompare(b.fecha))) {
    const c = E.contratos.find(c => c.id === p.contratoId), l = local(c.localId);
    filas.push([p.fecha, p.mes, plaza(l.plazaId).nombre, l.numero, c.inquilino.nombre, c.inquilino.rfc, c.inquilino.tipo, p.monto, p.forma]);
  }
  filas.push([], ["GASTOS"], ["Fecha", "Concepto", "Tipo", "Plaza", "Monto"]);
  for (const g of E.gastos.filter(g => g.pagado && (g.fecha || "").startsWith(y))) filas.push([g.fecha, g.concepto, g.categoria, plaza(g.plazaId).nombre, g.monto]);
  for (const r of E.reparaciones.filter(r => r.quienPaga !== "Inquilino" && (r.fecha || "").startsWith(y))) filas.push([r.fecha, r.titulo, "Reparación", plaza(local(r.localId).plazaId).nombre, r.costo]);
  compartirArchivo(new File([csv(filas)], `Rentas ${y}.csv`, { type: "text/csv" }), "Reporte " + y);
}

/* ===== Conciliar con el banco ===== */
function vBanco() {
  pantalla("Revisar con el banco", "Estado de cuenta", `
    <div class="card"><p>1. Descarga de tu banco los movimientos en <b>CSV o Excel (.csv)</b>.<br>2. Súbelo aquí.<br>3. La app busca qué depósitos coinciden con las rentas pendientes y tú confirmas.</p>
    <button class="btn" onclick="subirBanco()">Subir estado de cuenta</button></div><div id="res"></div>`, "#/pagos");
}
function leerCSV(txt) {
  const sep = (txt.split("\n")[0].match(/;/g) || []).length > (txt.split("\n")[0].match(/,/g) || []).length ? ";" : ",";
  return txt.split(/\r?\n/).filter(x => x.trim()).map(linea => {
    const out = []; let cur = "", q = false;
    for (const ch of linea) {
      if (ch === '"') q = !q; else if (ch === sep && !q) { out.push(cur.trim()); cur = ""; } else cur += ch;
    }
    out.push(cur.trim()); return out;
  });
}
function aNumero(s) {
  s = String(s || "").replace(/[$\s]/g, "");
  if (/,\d{2}$/.test(s) && !/\.\d{2}$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  return Number(s.replace(/,/g, "")) || 0;
}
function aISO(s) {
  s = String(s || "").trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
  if (m) { const y = m[3].length === 2 ? "20" + m[3] : m[3]; return `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`; }
  return "";
}
let movimientos = [];
function subirBanco() {
  const i = document.createElement("input");
  i.type = "file"; i.accept = ".csv,text/csv";
  i.onchange = async () => {
    const filas = leerCSV(await i.files[0].text());
    const enc = filas[0].map(x => x.toLowerCase());
    const col = re => enc.findIndex(x => re.test(x));
    let cF = col(/fecha|date/), cD = col(/concepto|descrip|referencia|detalle/), cA = col(/abono|dep[oó]sito|cr[eé]dito|ingreso/), cM = col(/importe|monto|cantidad|amount/);
    if (cF < 0) cF = 0;
    movimientos = filas.slice(1).map(f => ({ fecha: aISO(f[cF]), desc: cD >= 0 ? f[cD] : f.join(" "), monto: cA >= 0 ? aNumero(f[cA]) : aNumero(f[cM]) }))
      .filter(m => m.monto > 0 && m.fecha);
    const pend = [];
    for (const c of activos()) for (const m of mesesCobro(c, sumarMeses(mesActual(), 1))) { const x = cargo(c, m); if (x.saldo > 0) pend.push(x); }
    const usados = new Set();
    const sug = movimientos.map((mv, i) => {
      const nombre = mv.desc.toUpperCase();
      const cand = pend.filter(x => !usados.has(x) && Math.abs(x.saldo - mv.monto) < 1);
      const porNombre = cand.find(x => x.contrato.inquilino.nombre.toUpperCase().split(" ").some(p => p.length > 3 && nombre.includes(p)));
      const x = porNombre || (cand.length === 1 ? cand[0] : null);
      if (x) usados.add(x);
      return { i, mv, x };
    }).filter(s => s.x);
    $("#res").innerHTML = `<h2>${sug.length} coincidencias de ${movimientos.length} depósitos</h2>` + (sug.length ? sug.map(s => `
      <div class="card"><div class="dato"><span>${fechaBonita(s.mv.fecha)} · ${esc(s.mv.desc.slice(0, 40))}</span><b>${pesos(s.mv.monto)}</b></div>
      <div class="sub">→ ${esc(s.x.contrato.inquilino.nombre)} · ${esc(nombreLocal(local(s.x.contrato.localId)))} · ${nombreMes(s.x.mes)}</div>
      <button class="btn chico" onclick="confirmarBanco(this,'${s.x.contrato.id}','${s.x.mes}',${s.mv.monto},'${s.mv.fecha}')">Confirmar pago</button></div>`).join("")
      : '<div class="card vacio">No encontré depósitos que coincidan con rentas pendientes.</div>');
  };
  i.click();
}
async function confirmarBanco(btn, cid, mes, monto, fecha) {
  E.pagos.push({ id: "P" + uid(), contratoId: cid, mes, monto, fecha, forma: "Transferencia", nota: "Del estado de cuenta", foto: "" });
  await guardar();
  btn.textContent = "✅ Registrado"; btn.disabled = true;
}

/* ===== Calendario, respaldo y ajustes ===== */
function exportarCalendario() {
  const fmt = s => s.replace(/-/g, "");
  const ev = [];
  const add = (fecha, titulo, rrule) => ev.push(["BEGIN:VEVENT", `UID:${uid()}@rentas`, `DTSTAMP:${fmt(hoyISO())}T000000Z`, `DTSTART;VALUE=DATE:${fmt(fecha)}`, `SUMMARY:${titulo}`,
    rrule ? `RRULE:${rrule}` : "", "BEGIN:VALARM", "TRIGGER:-PT0M", "ACTION:DISPLAY", `DESCRIPTION:${titulo}`, "END:VALARM", "END:VEVENT"].filter(Boolean).join("\r\n"));
  for (const c of activos()) {
    const l = local(c.localId), n = nombreLocal(l), fin = finC(c);
    const primera = cargo(c, mesActual());
    add(primera.limite, `Revisar renta ${n} (${c.inquilino.nombre})`, `FREQ=MONTHLY;UNTIL=${fmt(fin)}`);
    add(sumarDias(fin, -E.ajustes.avisoRenovacion), `Renovar contrato ${n}`);
  }
  for (const g of E.gastos) if (!g.pagado && g.vence) add(sumarDias(g.vence, -7), `Pagar ${g.concepto}${plaza(g.plazaId).nombre ? ` (${plaza(g.plazaId).nombre})` : ""}`);
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Rentas Sandra//ES", ...ev, "END:VCALENDAR"].join("\r\n");
  compartirArchivo(new File([ics], "recordatorios-rentas.ics", { type: "text/calendar" }), "Recordatorios");
}
async function hacerRespaldo() {
  const fotos = {};
  const ids = await tx("fotos", "readonly", s => s.getAllKeys());
  for (const id of ids) {
    const b = await leerFoto(id);
    fotos[id] = await new Promise(ok => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(b); });
  }
  E.ultimoRespaldo = hoyISO();
  await guardar();
  const archivo = new File([JSON.stringify({ app: "rentas-sandra", fecha: hoyISO(), estado: E, fotos })], `respaldo-rentas-${hoyISO()}.json`, { type: "application/json" });
  await compartirArchivo(archivo, "Respaldo rentas");
  render();
}
function restaurar() {
  const i = document.createElement("input");
  i.type = "file"; i.accept = ".json,application/json";
  i.onchange = async () => {
    try {
      const r = JSON.parse(await i.files[0].text());
      if (r.app !== "rentas-sandra" || !r.estado || !Array.isArray(r.estado.locales) || !Array.isArray(r.estado.contratos) || !Array.isArray(r.estado.pagos) || !r.estado.ajustes)
        throw new Error("Ese archivo no es un respaldo válido de esta app");
      if (!confirm(`¿Reemplazar todo con el respaldo del ${fechaBonita(r.fecha)}?`)) return;
      await tx("fotos", "readwrite", s => s.clear());
      for (const [id, url] of Object.entries(r.fotos || {})) await ponerFoto(id, await (await fetch(url)).blob());
      E = migrar(r.estado); await guardar();
      alert("✅ Respaldo cargado"); location.hash = "#/inicio"; render();
    } catch (e) { alert("No se pudo cargar: " + e.message); }
  };
  i.click();
}
function vRespaldo() {
  pantalla("Respaldo", "Tus datos viven en este celular", `
    <div class="card"><p>Todo se guarda <b>solo en este celular</b>. Si lo pierdes o borras el navegador, se pierde. Haz un respaldo cada semana y guárdalo en tu Drive o mándatelo por WhatsApp.</p>
    <div class="dato"><span>Último respaldo</span>${E.ultimoRespaldo ? fechaBonita(E.ultimoRespaldo) : "Nunca"}</div></div>
    <button class="btn" onclick="hacerRespaldo()">Hacer respaldo ahora</button>
    <button class="btn sec" onclick="restaurar()">Cargar un respaldo</button>
    <p class="sub">Para usar la app en otro celular: haz respaldo aquí y cárgalo allá.</p>`, "#/mas");
}
function vMas() {
  pantalla("Más", "", `<div class="card menu">
    <a class="fila" href="#/activos"><div>${ic("plaza")}Activos<small>Cada inmueble: datos, m², plano, fotos y comparativa</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/avisos"><div>${ic("alerta")}Avisos<small>Contratos por vencer y cosas que no cuadran</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/gastos"><div>${ic("gasto")}Gastos de los locales<small>Predial, agua, mantenimiento</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/prestamos"><div>${ic("pago")}Préstamos<small>Lo que debes y lo que pagas</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/categorias/gasto"><div>${ic("ajustes")}Categorías<small>Crea, edita o borra las de gastos y personales</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/personales"><div>${ic("gasto")}Gastos personales<small>Aparte de los locales</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/reporte"><div>${ic("gasto")}Reporte del mes o de la semana<small>Como la hoja de Sandra; también para el contador</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/cierre"><div>${ic("pdf")}Cierre de mes<small>Ingresos, gastos y cuentas del mes</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/calendario"><div>${ic("cal")}Calendario de locales<small>Quién paga y cuándo, por mes</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/banco"><div>${ic("banco")}Revisar con el banco<small>Sube tu estado de cuenta</small></div>${ic("flecha")}</a>
    <a class="fila" onclick="exportarCalendario()"><div>${ic("cal")}Recordatorios en mi calendario<small>Rentas y renovaciones</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/drive"><div>${ic("respaldo")}Google Drive<small>${driveActivo() ? "Conectado: se guarda solo" : "Respaldo automático y usar en varios aparatos"}</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/respaldo"><div>${ic("respaldo")}Respaldo<small>${E.ultimoRespaldo ? "Último: " + fechaBonita(E.ultimoRespaldo) : "Aún no tienes"}</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/vencimientos"><div>${ic("cal")}Vencimientos<small>Predial, luz, agua, licencias: avisa a 60, 30, 15 y 7 días</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/calificacion"><div>${ic("alerta")}Calificación de inquilinos<small>Puntuales, se atrasan y morosos</small></div>${ic("flecha")}</a>
    <a class="fila" href="#/ajustes"><div>${ic("ajustes")}Ajustes<small>Gracia, recargos, contrato modelo</small></div>${ic("flecha")}</a></div>`);
}
/* ===== Calificación de inquilinos: sale sola de sus pagos =====
   Sergio, 28 nov 2026: «Quienes se atrasan, quienes son buenos, quienes son malos, quienes son puntuales». */
function calificacion(c) {
  const hoy = hoyISO();
  const meses = mesesCobro(c).map(m => cargo(c, m)).filter(x => x.pagado >= x.total || x.limite < hoy);
  let aTiempo = 0, tarde = 0, sinPagar = 0, dias = 0;
  for (const x of meses) {
    if (x.pagado >= x.total) {
      const ult = x.pagos.map(p => p.fecha).filter(Boolean).sort().pop() || x.limite;
      if (ult <= x.limite) aTiempo++; else { tarde++; dias += diasEntre(x.limite, ult); }
    } else sinPagar++;
  }
  const n = meses.length, at = atrasos(c), viejo = at.length ? diasEntre(at[0].limite, hoy) : 0, pct = n ? aTiempo / n : 0;
  const k = !n ? ["Sin historial", "g"] : sinPagar >= 2 || viejo > 30 || (n >= 4 && pct < 0.5) ? ["Moroso", "r"] : sinPagar || pct < 0.9 ? ["Se atrasa", "a"] : ["Puntual", "v"];
  const texto = !n ? "Aún no hay meses que calificar" : [`${aTiempo} de ${n} ${n === 1 ? "mes" : "meses"} a tiempo`, tarde ? `${tarde} tarde (${Math.round(dias / tarde)} días en promedio)` : "", sinPagar ? `${sinPagar} sin pagar` : ""].filter(Boolean).join(" · ");
  return { k, n, aTiempo, tarde, sinPagar, pct, texto, deuda: at.reduce((s, x) => s + x.saldo, 0) };
}
function vCalificacion() {
  const filas = activos().map(c => ({ c, l: local(c.localId), r: calificacion(c) })).filter(x => x.l);
  const cuenta = k => filas.filter(x => x.r.k[0] === k).length;
  const nombres = { Moroso: "Morosos", "Se atrasa": "Se atrasan", Puntual: "Puntuales", "Sin historial": "Sin historial todavía" };
  pantalla("Calificación", "De tus inquilinos", `
    <div class="cifras"><div><span>Puntuales</span><b class="verde">${cuenta("Puntual")}</b></div><div><span>Se atrasan</span><b class="ambar">${cuenta("Se atrasa")}</b></div><div><span>Morosos</span><b class="rojo">${cuenta("Moroso")}</b></div></div>
    ${Object.keys(nombres).map(k => { const xs = filas.filter(x => x.r.k[0] === k); return xs.length ? `<h2>${nombres[k]} (${xs.length})</h2><div class="card">${xs.map(({ c, l, r }) => `<a class="fila" href="#/local/${l.id}">${giroIcono(l.giro, l)}<div><b>${esc(c.inquilino.nombre)}</b><small>${esc(nombreLocal(l))} · ${esc(r.texto)}${r.deuda ? " · debe " + pesos(r.deuda) : ""}</small></div>${chip(r.k)}</a>`).join("")}</div>` : ""; }).join("") || '<div class="card vacio">Sin inquilinos</div>'}
    <p class="sub" style="font-weight:400">Sale sola de los pagos que registras. A tiempo = pagó completo antes del límite (día de pago más días de gracia). Puntual: 9 de cada 10 meses a tiempo. Moroso: debe 2 meses o más, o tiene un mes con más de 30 días de atraso. Cuenta desde que la app empezó a cobrar.</p>`, "#/mas");
}

/* ===== Activos: cada inmueble con sus datos, plano, fotos y comparativa por m² =====
   Sergio, 28 nov 2026: «poder subir la cuestión del predial, los metros cuadrados, el plano, fotos, y que ella lo pueda modificar
   y agregar o quitar campos, y que sea dinámico, que no se sature mucho». Las casas y lo personal quedan fuera. */
const CAMPOS_ACTIVO_BASE = [
  { k: "claveCatastral", n: "Clave catastral" }, { k: "predial", n: "Cuenta predial" },
  { k: "m2Terreno", n: "m² de terreno", t: "number" }, { k: "m2Construccion", n: "m² de construcción", t: "number" },
  { k: "costo", n: "Cuánto costó", t: "dinero" }, { k: "fechaCompra", n: "Fecha de compra", t: "date" }, { k: "valorVenta", n: "En cuánto se vende hoy", t: "dinero" },
];
const TIPOS_CAMPO = { "": "Texto", number: "Número", dinero: "Dinero", date: "Fecha" };
function camposActivo() {
  if (!Array.isArray(E.camposActivo)) E.camposActivo = structuredClone(CAMPOS_ACTIVO_BASE);
  return E.camposActivo;
}
const camposVisibles = () => camposActivo().filter(f => !f.quitado);
const valorCampo = (p, f) => (p[f.k] === undefined || p[f.k] === null ? "" : String(p[f.k]).trim());
function textoCampo(p, f) {
  const v = valorCampo(p, f);
  if (!v) return "";
  if (f.t === "date") return fechaBonita(v);
  if (f.t === "dinero") return pesos(v);
  if (f.t === "number") return Number(v).toLocaleString("es-MX");
  return esc(v);
}
function numerosActivo(p) {
  const ls = E.locales.filter(l => l.plazaId === p.id);
  const renta = ls.reduce((s, l) => { const c = contratoActivo(l.id); return s + (c ? Number(c.renta) || 0 : 0); }, 0);
  const m2Locales = ls.reduce((s, l) => s + (Number(l.m2) || 0), 0);
  const m2 = Number(p.m2Construccion) || Number(p.m2Terreno) || m2Locales, costo = Number(p.costo) || 0, venta = Number(p.valorVenta) || 0;
  return { ls, locales: ls.length, rentados: ls.filter(l => l.estado === "rentado").length, renta, m2,
    rentaM2: m2 ? renta / m2 : 0, costoM2: m2 && costo ? costo / m2 : 0, ventaM2: m2 && venta ? venta / m2 : 0, rinde: venta || costo ? (renta * 12) / (venta || costo) * 100 : 0 };
}
const m2Txt = n => Number(n).toLocaleString("es-MX", { maximumFractionDigits: 1 });
function vActivos() {
  const N = E.plazas.map(p => ({ p, ...numerosActivo(p) }));
  pantalla("Activos", `${E.plazas.length} inmuebles · ${pesos(N.reduce((s, x) => s + x.renta, 0))} de renta al mes`, `
    ${tiraVencimientos()}
    <div class="card">${N.map(x => `<a class="fila" href="#/activo/${x.p.id}"><span class="giro-ic" aria-hidden="true">${dib(x.p.icono || "🏢")}</span><div><b>${esc(x.p.nombre)}</b><small>${x.locales} ${x.locales === 1 ? "local" : "locales"} · ${x.rentados} ${x.rentados === 1 ? "rentado" : "rentados"}${x.renta ? " · " + pesos(x.renta) + " al mes" : ""}${x.m2 ? " · " + m2Txt(x.m2) + " m²" : ""}</small></div>${chipVenc(x.p.id)}${ic("flecha")}</a>`).join("")}</div>
    <button class="btn sec" onclick="editarPlaza('')">${ic("mas")}Agregar inmueble</button>
    <h2>Comparativa por m²</h2>
    <div class="card"><div class="comp-wrap"><table class="tabla comp-t"><thead><tr><th>Inmueble</th><th>Renta al mes</th><th>m²</th><th>Renta por m²</th><th>Costo por m²</th><th>Venta por m²</th><th>Rinde al año</th></tr></thead>
      <tbody>${N.map(x => `<tr><td>${esc(x.p.nombre)}</td><td>${x.renta ? pesos(x.renta) : "—"}</td><td>${x.m2 ? m2Txt(x.m2) : "—"}</td><td>${x.rentaM2 ? pesos(x.rentaM2) : "—"}</td><td>${x.costoM2 ? pesos(x.costoM2) : "—"}</td><td>${x.ventaM2 ? pesos(x.ventaM2) : "—"}</td><td>${x.rinde ? x.rinde.toFixed(1) + " %" : "—"}</td></tr>`).join("")}</tbody></table></div>
      <p class="sub" style="font-weight:400">m² de construcción (si no hay, de terreno). Rinde al año = renta de 12 meses ÷ en cuánto se vende (o lo que costó). Llena m², costo y venta en cada inmueble.</p></div>
    <button class="btn sec chico" onclick="editarCamposActivo()">${ic("ajustes")}Agregar o quitar datos que se piden</button>`, "#/mas");
}
function vActivo(id) {
  const p = E.plazas.find(x => x.id === id);
  if (!p) return (location.hash = "#/activos");
  const N = numerosActivo(p), cs = camposVisibles(), llenos = cs.filter(f => valorCampo(p, f)), faltan = cs.length - llenos.length;
  const obs = (E.obligaciones || []).filter(o => o.plazaId === id).sort((a, b) => (a.hecho ? 1 : 0) - (b.hecho ? 1 : 0) || (a.vence || "").localeCompare(b.vence || ""));
  pantalla(p.nombre, "Activo", `
    <div class="card">
      ${p.direccion ? `<div class="dato"><span>Dirección</span>${esc(p.direccion)}</div>` : ""}${p.municipio ? `<div class="dato"><span>Municipio</span>${esc(p.municipio)}</div>` : ""}
      ${llenos.map(f => `<div class="dato"><span>${esc(f.n)}</span>${textoCampo(p, f)}</div>`).join("")}
      ${p.notas ? `<div class="dato"><span>Notas</span>${esc(p.notas)}</div>` : ""}
      <button class="btn sec chico" onclick="editarPlaza('${p.id}')">${faltan ? `Completar datos (faltan ${faltan})` : "Editar datos"}</button></div>
    <details class="grupo-al m2-locales"${m2Abierto ? " open" : ""} ontoggle="m2Abierto=this.open"><summary>▸ m² y plano de cada local (toca para abrir) <span class="globo gris">${N.ls.filter(l => Number(l.m2)).length} de ${N.locales}</span></summary>
      ${N.ls.map(l => `<div class="card m2-local"><div class="m2-cab"><b>${esc(l.numero)}</b><label>m²<input type="text" inputmode="decimal" value="${esc(l.m2 || "")}" placeholder="0" aria-label="m² del local ${esc(l.numero)}" onchange="m2Local('${l.id}',this.value)"></label></div>
        <div class="fotos">${miniaturas(l.plano)}${botonFoto("planoLocal", l.plano, `fotoLocal('${l.id}','plano')`, "Agregar plano o dibujo del local " + l.numero)}</div></div>`).join("") || '<div class="vacio">Sin locales</div>'}</details>
    <div class="cifras"><div><span>Renta al mes</span><b>${pesos(N.renta)}</b></div><div><span>Renta por m²</span><b>${N.rentaM2 ? pesos(N.rentaM2) : "—"}</b></div><div><span>Rinde al año</span><b>${N.rinde ? N.rinde.toFixed(1) + " %" : "—"}</b></div></div>
    <h2>Cumplimiento</h2>
    <div class="card">${obs.length ? obs.map(filaObligacion).join("") : '<div class="vacio">Agrega el predial, la luz, el agua, licencias y permisos para que te avise antes de que venzan.</div>'}
      <button class="btn sec chico" onclick="nuevaObligacion('${p.id}')">${ic("mas")}Agregar predial, luz, agua, licencia…</button></div>
    <h2>Plano</h2><div class="card"><div class="fotos">${miniaturas(p.plano)}${botonFoto("plano", p.plano, `fotoActivo('${p.id}','plano')`, "Agregar plano (foto o PDF)")}</div></div>
    <h2>Fotos</h2><div class="card"><div class="fotos">${miniaturas(p.fotos)}${botonFoto("fotosActivo", p.fotos, `fotoActivo('${p.id}','fotos')`, "Agregar foto del inmueble")}</div></div>
    <h2>Locales (${N.locales})</h2><div class="card">${N.ls.map(l => { const c = contratoActivo(l.id); return `<a class="fila" href="#/local/${l.id}">${giroIcono(l.giro, l)}<div><b>${esc(l.numero)}</b><small>${c ? esc(c.inquilino.nombre) + " · " + pesos(c.renta) : esc(l.giro || "")}</small></div>${chip(estadoLocal(l))}</a>`; }).join("") || '<div class="vacio">Sin locales</div>'}</div>`, "#/activos");
}
function editarPlaza(id) {
  const p = E.plazas.find(x => x.id === id) || { id: "P" + uid(), nombre: "", direccion: "", predial: "", municipio: "", nuevo: true };
  formulario(p.nuevo ? "Nuevo inmueble" : "Datos de " + p.nombre, [["nombre", "Nombre"], ["direccion", "Dirección completa", "textarea", 2],
    ["municipio", "Municipio", "select", ["", ...E.ajustes.municipios.map(m => m.nombre)]],
    ...camposVisibles().map(f => [f.k, f.n, f.t === "dinero" ? "number" : f.t || "text"]), ["notas", "Notas", "textarea", 2]], p, d => {
    if (!String(d.nombre || "").trim()) { alert("Escribe el nombre."); return false; }
    Object.assign(p, d);
    if (p.nuevo) { delete p.nuevo; E.plazas.push(p); }
  });
  $("#hoja-cuerpo").insertAdjacentHTML("beforeend", `<button type="button" class="btn sec chico" onclick="editarCamposActivo()">Agregar o quitar datos que se piden</button>`);
}
// Datos que se piden en cada inmueble: Sandra los agrega o los quita (lo ya escrito no se borra).
function editarCamposActivo() {
  const cs = camposActivo(), vis = cs.filter(f => !f.quitado), quitados = cs.filter(f => f.quitado);
  hoja(`<p class="sub" style="font-weight:400">Se piden en cada inmueble. Quita los que no uses o agrega los tuyos. Deja presionado un dato para cambiarlo. Lo ya escrito no se borra.</p>
    <div class="card">${vis.map(f => `<div class="fila" data-campo="${f.k}"><div><b>${esc(f.n)}</b><small>${TIPOS_CAMPO[f.t || ""]}</small></div><button type="button" class="ic-btn" onclick="quitarCampoActivo('${f.k}')" aria-label="Quitar ${esc(f.n)}">🗑️</button></div>`).join("") || '<div class="vacio">No se pide ningún dato</div>'}</div>
    <form id="fcampo"><label>Nuevo dato<input name="n" placeholder="Ej. Número de medidor de luz" required></label>
      <label>Tipo<select name="t">${Object.entries(TIPOS_CAMPO).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select></label>
      <button class="btn">Agregar</button></form>
    ${quitados.length ? `<details class="card quitados"><summary><b>Quitados (${quitados.length})</b></summary>${quitados.map(f => `<div class="fila"><div><b>${esc(f.n)}</b></div><button type="button" class="btn sec chico" style="width:auto;flex:none;margin-top:0" onclick="ponerCampoActivo('${f.k}')">Volver a pedir</button></div>`).join("")}</details>` : ""}`, "Datos de los inmuebles");
  $("#fcampo").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target)), n = String(d.n || "").trim();
    if (!n) return;
    const ya = cs.find(f => f.n.toLowerCase() === n.toLowerCase());
    if (ya && !ya.quitado) return alert("Ya se pide ese dato.");
    if (ya) delete ya.quitado; else cs.push({ k: "c_" + uid(), n, ...(d.t ? { t: d.t } : {}) });
    await guardar(); editarCamposActivo();
  };
  // Dejar presionado un dato abre su edición (Sergio, 29 nov 2026: «Que ese sea editable dejándolo presionado»).
  document.querySelectorAll("#hoja-cuerpo [data-campo]").forEach(el => {
    let t = null;
    const fin = () => { clearTimeout(t); t = null; };
    el.addEventListener("pointerdown", e => { if (e.target.closest("button")) return; fin(); t = setTimeout(() => { t = null; cambiarCampoActivo(el.dataset.campo); }, 550); });
    ["pointerup", "pointerleave", "pointercancel", "pointermove"].forEach(n => el.addEventListener(n, e => { if (n !== "pointermove" || Math.abs(e.movementX) + Math.abs(e.movementY) > 6) fin(); }));
    el.addEventListener("contextmenu", e => e.preventDefault());
    el.style.userSelect = "none"; el.style.webkitUserSelect = "none";
  });
}
function cambiarCampoActivo(k) {
  const cs = camposActivo(), f = cs.find(x => x.k === k); if (!f) return;
  hoja(`<p class="sub" style="font-weight:400">Lo que ya escribiste en cada inmueble se conserva.</p>
    <form id="fcambia"><label>Nombre del dato<input name="n" value="${esc(f.n)}" required></label>
      <label>Tipo<select name="t">${Object.entries(TIPOS_CAMPO).map(([v, x]) => `<option value="${v}"${(f.t || "") === v ? " selected" : ""}>${x}</option>`).join("")}</select></label>
      <button class="btn">Guardar</button><button type="button" class="btn sec" onclick="editarCamposActivo()">Cancelar</button></form>`, "Cambiar dato");
  $("#fcambia").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target)), n = String(d.n || "").trim();
    if (!n) return;
    if (cs.some(x => x !== f && x.n.toLowerCase() === n.toLowerCase())) return alert("Ya hay un dato con ese nombre.");
    f.n = n; if (d.t) f.t = d.t; else delete f.t;
    await guardar(); editarCamposActivo();
  };
}
async function quitarCampoActivo(k) {
  const f = camposActivo().find(x => x.k === k); if (!f) return;
  if (!confirm(`¿Dejar de pedir «${f.n}»? Lo que ya escribiste se guarda por si lo vuelves a pedir.`)) return;
  f.quitado = true; await guardar(); editarCamposActivo();
}
async function ponerCampoActivo(k) {
  const f = camposActivo().find(x => x.k === k); if (!f) return;
  delete f.quitado; await guardar(); editarCamposActivo();
}
// m² de cada local (Sergio, 28 nov 2026: «que sea desplegable para poner metros, plano y dibujo de cada local»).
let m2Abierto = false;
async function m2Local(id, v) {
  const l = local(id); if (!l) return;
  l.m2 = Number(String(v).replace(/[^\d.]/g, "")) || "";
  await guardar(); render();
}
async function fotoActivo(id, campo) {
  const p = E.plazas.find(x => x.id === id); if (!p) return;
  const ids = await pedirFotos();
  if (!ids.length) return;
  (p[campo] = p[campo] || []).push(...ids);
  await guardar(); render();
}

/* ===== Cumplimiento de cada inmueble: predial, agua, luz, licencias, permisos… =====
   Sergio, 28 nov 2026: «que cada inmueble esté al corriente al predial, de luz, de agua, de permisos, licencias»; avisos a 60, 30, 15 y 7 días,
   escalonados como la foto de ba-ul, con globito con el número y grupos que se ocultan o despliegan. */
const TIPOS_OBLIG = [["Predial", "🏛️", 12], ["Agua", "💧", 2], ["Luz", "💡", 2], ["Licencia", "🧾", 12], ["Protección civil", "🧯", 12], ["Seguro", "🛡️", 12], ["Teléfono e internet", "📱", 1], ["Otro", "📌", 0]];
const tipoOblig = t => TIPOS_OBLIG.find(x => x[0] === t) || TIPOS_OBLIG[TIPOS_OBLIG.length - 1];
const ETAPAS = [["vencido", "Vencidos"], ["7", "Esta semana"], ["15", "En 15 días"], ["30", "Este mes"], ["60", "En 2 meses"]];
const ETAPA_TXT = { vencido: "ya venció", 7: "en 1 semana", 15: "en 15 días", 30: "en 1 mes", 60: "en 2 meses" };
const etapaDe = d => (d < 0 ? "vencido" : d <= 7 ? "7" : d <= 15 ? "15" : d <= 30 ? "30" : d <= 60 ? "60" : "");
const cadaTxt = n => ({ 1: "cada mes", 2: "cada 2 meses", 3: "cada 3 meses", 6: "cada 6 meses", 12: "cada año" }[n] || (n ? `cada ${n} meses` : ""));
const tiempoRestante = d => { const a = Math.abs(d); return a === 0 ? ["Hoy", ""] : a < 14 ? [a, a === 1 ? "día" : "días"] : a < 60 ? [Math.round(a / 7), "sem"] : a < 730 ? [Math.round(a / 30.4), "meses"] : [Math.round(a / 365), "años"]; };
// Lo que vence en los próximos 60 días o ya venció: trámites de los inmuebles y gastos por pagar.
function vencimientos() {
  const hoy = hoyISO(), V = [];
  for (const o of E.obligaciones || []) {
    if (o.hecho || !o.vence) continue;
    const d = diasEntre(hoy, o.vence), et = etapaDe(d);
    if (et) V.push({ tipo: "oblig", id: o.id, nombre: o.nombre, lugar: plaza(o.plazaId).nombre, plazaId: o.plazaId, vence: o.vence, dias: d, etapa: et, monto: Number(o.monto) || 0, icono: tipoOblig(o.tipo)[1], ir: "#/activo/" + o.plazaId });
  }
  for (const g of E.gastos) {
    if (g.pagado || !g.vence) continue;
    const d = diasEntre(hoy, g.vence), et = etapaDe(d);
    if (et) V.push({ tipo: "gasto", id: g.id, nombre: g.concepto, lugar: plaza(g.plazaId).nombre, plazaId: g.plazaId, vence: g.vence, dias: d, etapa: et, monto: Number(g.monto) || 0, icono: iconoCat(g.categoria || g.concepto, categorias("gasto")), ir: "#/gastos" });
  }
  return V.sort((a, b) => a.dias - b.dias);
}
function chipVenc(plazaId) {
  const V = vencimientos().filter(v => v.plazaId === plazaId), ven = V.filter(v => v.dias < 0).length, pronto = V.filter(v => v.dias >= 0 && v.dias <= 30).length;
  return ven ? chip([ven + (ven === 1 ? " vencido" : " vencidos"), "r"]) : pronto ? chip([pronto + " por vencer", "a"]) : "";
}
// Tira como la de ba-ul: 60, 30, 15, 7 días y vencido, con el número de cada etapa (✓ si no hay).
function tiraVencimientos(V = vencimientos()) {
  return `<a class="tira-venc" href="#/vencimientos" aria-label="Vencimientos: ${V.length}">${[["60", "60 días"], ["30", "30 días"], ["15", "15 días"], ["7", "7 días"], ["vencido", "Vencido"]].map(([k, t]) => {
    const n = V.filter(v => v.etapa === k).length; return `<span class="tv-p tv-${k}${n ? " con" : ""}"><b>${n || "✓"}</b><small>${t}</small></span>`; }).join("")}</a>`;
}
function filaVenc(v) {
  const [n, u] = tiempoRestante(v.dias);
  return `<button type="button" class="fila venc-f" onclick="${v.tipo === "oblig" ? `verObligacion('${v.id}')` : `movimiento('gasto','',{id:'${v.id}'})`}">
    <span class="anillo et-${v.etapa}"><b>${n}</b>${u ? `<small>${u}</small>` : ""}</span>
    <div><b>${esc(v.nombre)}${v.lugar ? " · " + esc(v.lugar) : ""}</b><small>${v.tipo === "oblig" ? "Activos" : "Gastos"} · ${v.dias < 0 ? "venció" : "vence"} el ${fechaBonita(v.vence)}${v.monto ? " · " + pesos(v.monto) : ""}</small></div></button>`;
}
function vVencimientos() {
  const V = vencimientos(), obs = E.obligaciones || [];
  pantalla("Vencimientos", V.length ? `${V.length} en los próximos 60 días` : "Nada por vencer", `
    ${tiraVencimientos(V)}
    ${ETAPAS.map(([k, titulo]) => { const xs = V.filter(v => v.etapa === k); return xs.length ? `<details class="grupo-al etapa-${k}" open><summary>${titulo} <span class="globo">${xs.length}</span></summary><div class="card">${xs.map(filaVenc).join("")}</div></details>` : ""; }).join("") || '<div class="card vacio">Nada vence en los próximos 60 días</div>'}
    <button class="btn" onclick="nuevaObligacion('')">${ic("mas")}Agregar predial, luz, agua, licencia…</button>
    <details class="grupo-al"><summary>Todos los trámites y pagos <span class="globo gris">${obs.length}</span></summary><div class="card">${obs.map(filaObligacion).join("") || '<div class="vacio">Aún no hay. Agrégalos aquí o en cada inmueble (Más › Activos).</div>'}</div></details>
    <p class="sub" style="font-weight:400">Te avisa a los 60, 30, 15 y 7 días, y cuando ya venció. Al marcar «Ya lo pagué» pide la fecha del siguiente.</p>`, "#/mas");
}
function filaObligacion(o) {
  const d = o.hecho ? 0 : diasEntre(hoyISO(), o.vence), et = o.hecho ? "" : etapaDe(d);
  const estado = o.hecho ? ["Hecho", "v"] : d < 0 ? ["Vencido", "r"] : et ? [d === 0 ? "Hoy" : `En ${d} ${d === 1 ? "día" : "días"}`, d <= 7 ? "r" : "a"] : ["Al corriente", "v"];
  return `<button type="button" class="fila cat-fila" onclick="verObligacion('${o.id}')"><span class="giro-ic" aria-hidden="true">${dib(tipoOblig(o.tipo)[1])}</span><div><b>${esc(o.nombre)}</b><small>${esc(plaza(o.plazaId).nombre)} · ${o.hecho ? "hecho " + fechaBonita(o.hecho) : (d < 0 ? "venció " : "vence ") + fechaBonita(o.vence)}${o.cada ? " · " + cadaTxt(o.cada) : ""}${o.monto ? " · " + pesos(o.monto) : ""}</small></div>${chip(estado)}</button>`;
}
function nuevaObligacion(plazaId) {
  hoja(`<p class="sub" style="font-weight:400">¿Qué quieres que te recuerde?</p>
    <div class="rap-cats">${TIPOS_OBLIG.map(([t, e]) => `<button type="button" class="rap-cat" onclick="editarObligacion('','${plazaId || ""}','${t}')"><span>${dib(e)}</span>${esc(t)}</button>`).join("")}</div>`, "Nuevo recordatorio");
}
function editarObligacion(id, plazaId, tipo) {
  E.obligaciones = E.obligaciones || [];
  const base = tipoOblig(tipo);
  const o = E.obligaciones.find(x => x.id === id) || { id: "O" + uid(), plazaId: plazaId || (E.plazas[0] || {}).id, tipo: base[0], nombre: base[0] === "Otro" ? "" : base[0], vence: "", cada: base[2], monto: "", nota: "", pagos: [], nuevo: true };
  formulario(o.nuevo ? "Nuevo: " + (o.tipo === "Otro" ? "trámite o pago" : o.tipo) : "Editar " + o.nombre, [
    ["nombre", "¿Qué es?"], ["plaza", "Inmueble", "select", E.plazas.map(p => [p.id, p.nombre])], ["vence", "Vence el", "date"],
    ["cada", "Se repite", "select", [["0", "Una sola vez"], ["1", "Cada mes"], ["2", "Cada 2 meses"], ["3", "Cada 3 meses"], ["6", "Cada 6 meses"], ["12", "Cada año"]]],
    ["monto", "Monto aproximado", "number"], ["nota", "Nota (cuenta, medidor, folio…)"]], { ...o, plaza: o.plazaId, cada: String(o.cada || 0) }, d => {
    if (!String(d.nombre || "").trim()) { alert("Escribe qué es."); return false; }
    if (!d.vence) { alert("Pon la fecha en que vence."); return false; }
    Object.assign(o, { nombre: d.nombre.trim(), plazaId: d.plaza, vence: d.vence, cada: Number(d.cada) || 0, monto: d.monto === "" ? "" : Number(d.monto) || 0, nota: d.nota || "" });
    delete o.hecho;
    if (o.nuevo) { delete o.nuevo; E.obligaciones.push(o); }
  });
}
function verObligacion(id) {
  const o = (E.obligaciones || []).find(x => x.id === id); if (!o) return;
  hoja(`<div class="dato"><span>Inmueble</span>${esc(plaza(o.plazaId).nombre)}</div>
    <div class="dato"><span>${o.hecho ? "Hecho" : "Vence"}</span>${fechaBonita(o.hecho || o.vence)}</div>
    ${o.cada ? `<div class="dato"><span>Se repite</span>${cadaTxt(o.cada)}</div>` : ""}
    ${o.monto ? `<div class="dato"><span>Monto aproximado</span>${pesos(o.monto)}</div>` : ""}
    ${o.nota ? `<div class="dato"><span>Nota</span>${esc(o.nota)}</div>` : ""}
    ${(o.pagos || []).length ? `<div class="sub">Pagos</div>${o.pagos.slice().reverse().map(a => `<div class="dato"><span>${fechaBonita(a.fecha)}</span>${pesos(a.monto)}</div>`).join("")}` : ""}
    ${o.hecho ? "" : `<button class="btn" onclick="pagarObligacion('${o.id}')">✓ Ya lo pagué</button>`}
    <div class="dos"><button class="btn sec" onclick="editarObligacion('${o.id}')">Editar</button><button class="btn sec" onclick="borrarObligacion('${o.id}')">Borrar</button></div>`, `${o.nombre} · ${plaza(o.plazaId).nombre}`);
}
// Al pagar: se anota el pago, se pide la fecha del siguiente y, si quiere, va a Gastos (y así al reporte).
function pagarObligacion(id) {
  const o = (E.obligaciones || []).find(x => x.id === id); if (!o) return;
  const sig = o.cada ? sumarMesesFecha(o.vence, o.cada) : "";
  hoja(`<form id="fpo" class="rapido">
    <input id="rmonto" class="rap-monto" name="monto" type="text" inputmode="decimal" placeholder="$0" autocomplete="off" aria-label="Cuánto pagaste" value="${o.monto ? esc(o.monto) : ""}">
    <label>Fecha de pago<input name="fecha" type="date" value="${hoyISO()}"></label>
    ${o.cada ? `<label>Siguiente vencimiento<input name="sig" type="date" value="${sig}"></label>` : ""}
    <label class="chk-l"><input type="checkbox" name="gasto" checked>Anotarlo también en Gastos (sale en el reporte)</label>
    <button class="btn">Guardar</button></form>`, `${o.nombre} · pagado`);
  $("#fpo").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target)), monto = Number(String(d.monto || "").replace(/[^\d.]/g, "")) || 0, fecha = d.fecha || hoyISO();
    if (o.cada && !d.sig) return alert("Pon la fecha del siguiente vencimiento.");
    (o.pagos = o.pagos || []).push({ fecha, monto });
    if (o.cada) o.vence = d.sig; else o.hecho = fecha;
    if (d.gasto && monto) E.gastos.push({ id: "G" + uid(), concepto: o.nombre, categoria: o.tipo === "Otro" ? o.nombre : o.tipo, plazaId: o.plazaId, monto, nota: "", vence: "", fecha, pagado: true });
    await guardar(); cerrarHoja(); render();
  };
}
async function borrarObligacion(id) {
  if (!confirm("¿Borrar este recordatorio y sus pagos? Lo que ya se anotó en Gastos se queda.")) return;
  E.obligaciones = (E.obligaciones || []).filter(x => x.id !== id);
  await guardar(); cerrarHoja(); render();
}
// Desde el aviso: «Ya lo pagué».
async function pagarVencimiento(i) {
  const x = ALERTAS_MOSTRADAS[i], v = x && x[6]; if (!v) return;
  if (v.tipo === "oblig") return pagarObligacion(v.id);
  const g = E.gastos.find(y => y.id === v.id); if (!g) return;
  if (!confirm(`¿Marcar «${g.concepto}» como pagado hoy?`)) return;
  g.pagado = true; g.fecha = hoyISO();
  await guardar(); cerrarHoja(); render();
}
function editarMunicipio(i) {
  const m = E.ajustes.municipios[i] || { nombre: "", oficina: "Dirección de Padrón y Licencias", telefono: "", pagina: "", formato: "" };
  formulario(i < 0 ? "Nuevo municipio" : m.nombre, [["nombre", "Municipio"], ["oficina", "Oficina y dirección", "textarea", 2], ["telefono", "Teléfono"],
    ["pagina", "Página para el trámite", "url"], ["formato", "Formato de pago (link)", "url"]], m, d => {
    Object.assign(m, d);
    if (i < 0) E.ajustes.municipios.push(m);
  });
}
async function fotoPropietaria() {
  const ids = (await pedirFotos()).slice(0, 2 - (E.ajustes.inePropietaria || []).length);
  if (!ids.length) return;
  E.ajustes.inePropietaria.push(...ids);
  await guardar(); render();
}
function vAjustes() {
  const a = E.ajustes;
  pantalla("Ajustes", "", `<div class="card"><b>INE de la propietaria</b><p class="sub" style="font-weight:400">Va en los documentos para la licencia de tus inquilinos.</p>
    <div class="fotos">${miniaturas(a.inePropietaria)}${botonFoto("inePropietaria", a.inePropietaria, "fotoPropietaria()", "Agregar foto de tu INE")}</div></div>
    <form id="fa" class="card">
    <label>Nombre de la arrendadora<input name="arrendador" value="${esc(a.arrendador)}"></label>
    <label>Ciudad donde se firman contratos<input name="ciudadFirma" value="${esc(a.ciudadFirma)}"></label>
    <label>Días de gracia (hábiles)<input name="gracia" type="number" inputmode="numeric" value="${esc(a.gracia)}"></label>
    <label>Responder renovación con (días antes, contrato: 30)<input name="respuestaRenovacion" type="number" inputmode="numeric" value="${esc(a.respuestaRenovacion)}"></label>
    <label>Propietarias y su domicilio (uno por renglón: Nombre | Domicilio)<textarea name="propietarias" rows="3">${esc(a.propietarias)}</textarea></label>
    <label>Avisar renovación con (días antes)<input name="avisoRenovacion" type="number" inputmode="numeric" value="${esc(a.avisoRenovacion)}"></label>
    <label>Inflación anual para aumento (%, dato de INEGI)<input name="inflacion" type="number" inputmode="decimal" step="any" value="${esc(a.inflacion)}"></label>
    <label>Duración normal del contrato (meses)<input name="mesesContrato" type="number" inputmode="numeric" value="${esc(a.mesesContrato)}"></label>
    <label>Interés moratorio en pagarés (% mensual, vacío = sin interés)<input name="interesPagare" type="number" inputmode="decimal" step="any" value="${esc(a.interesPagare)}"></label>
    <label>Mensaje de requisitos (WhatsApp)<textarea name="textoRequisitos" rows="6">${esc(a.textoRequisitos)}</textarea></label>
    <label>Contrato anterior (inquilinos de antes) <small>Campos: {ARRENDADOR} {INQUILINO} {FIADOR} {LOCAL_DESCRIPCION} {GIRO} {RENTA} {RENTA_LETRA} {IVA} {DEPOSITO} {DIA_PAGO_TEXTO} {DURACION} {INICIO} {FIN}…</small><textarea name="plantillaContrato" rows="10">${esc(a.plantillaContrato)}</textarea></label>
    <label>Pagaré modelo<textarea name="plantillaPagare" rows="8">${esc(a.plantillaPagare)}</textarea></label>
    <button class="btn">Guardar ajustes</button></form>`, "#/mas");
  $("#fa").onsubmit = async ev => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(ev.target));
    for (const k of ["gracia", "recargoPct", "respuestaRenovacion", "avisoRenovacion", "diasLuz", "inflacion", "mesesContrato"]) d[k] = Number(d[k]) || 0;
    Object.assign(E.ajustes, d); await guardar();
    alert("✅ Guardado"); location.hash = "#/mas";
  };
}

/* ================= Google Drive: respaldo automático y mismos datos en varios aparatos ================= */
// Todo queda en una carpeta del Drive de quien conecta; la app solo ve los archivos que ella misma creó.
// Carpetas que la app crea en el Drive de quien conecta. Con el permiso "drive.file" la app solo ve
// lo que ella misma creó: no puede leer, cambiar ni borrar ningún otro archivo del Drive. Nunca borra nada.
const CARPETA_DRIVE = "Rentas Sandra";
const SUB = { respaldo: "0 Respaldo de la app", locales: "1 Locales", pagos: "2 Pagos", propietaria: "3 Propietaria", otras: "9 Otras fotos" };
const drive = { token: "", vence: 0, carpetas: {}, timer: 0, ocupado: false, error: "" };
const ls = {
  get: k => { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
};
const driveListo = () => !!GOOGLE_CLIENT_ID;
const driveConectado = () => ls.get("driveOn") === "1";
const driveActivo = () => drive.token && Date.now() < drive.vence;

function cargarGoogle() {
  if (window.google && google.accounts) return Promise.resolve();
  return new Promise((ok, mal) => {
    const sc = document.createElement("script");
    sc.src = "https://accounts.google.com/gsi/client";
    sc.onload = ok; sc.onerror = () => mal(new Error("Sin internet"));
    document.head.appendChild(sc);
  });
}
// Pide permiso a Google (necesita un toque de la persona). Después sincroniza.
async function conectarDrive() {
  if (!driveListo()) return alert("Falta configurar Google Drive (se hace una sola vez).");
  try { await cargarGoogle(); } catch (e) { return alert("Necesitas internet para conectar Drive."); }
  const cliente = google.accounts.oauth2.initTokenClient({
    client_id: GOOGLE_CLIENT_ID,
    scope: "https://www.googleapis.com/auth/drive.file",
    callback: async r => {
      if (r.error) { drive.error = "Google no dio permiso"; return render(); }
      drive.token = r.access_token;
      drive.vence = Date.now() + (Number(r.expires_in) || 3600) * 1000 - 60000;
      ls.set("driveOn", "1");
      await sincronizar(true);
    },
  });
  cliente.requestAccessToken({ prompt: driveConectado() ? "" : "consent" });
}
async function driveFetch(url, opciones = {}) {
  const r = await fetch(url, { ...opciones, headers: { ...(opciones.headers || {}), Authorization: "Bearer " + drive.token } });
  if (r.status === 401) { drive.token = ""; throw new Error("La sesión de Google expiró"); }
  if (!r.ok) throw new Error("Drive respondió " + r.status);
  return r;
}
const comillas = t => String(t).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const limpiarNombre = t => String(t || "").replace(/[\/\\]/g, "-").trim() || "Sin nombre";
async function driveBuscar(nombre, padre, carpeta) {
  const q = encodeURIComponent(`name='${comillas(nombre)}' and '${padre || "root"}' in parents and trashed=false` + (carpeta ? " and mimeType='application/vnd.google-apps.folder'" : ""));
  const r = await (await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&spaces=drive`)).json();
  return r.files && r.files.length ? r.files[0].id : "";
}
// Busca o crea la carpeta "Rentas Sandra/parte1/parte2…" y regresa su id.
async function driveRuta(partes) {
  let padre = "", ruta = "";
  for (const parte of [CARPETA_DRIVE, ...partes.map(limpiarNombre)]) {
    ruta += "/" + parte;
    if (!drive.carpetas[ruta]) {
      let id = await driveBuscar(parte, padre, true);
      if (!id) {
        id = (await (await driveFetch("https://www.googleapis.com/drive/v3/files?fields=id", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: parte, mimeType: "application/vnd.google-apps.folder", ...(padre ? { parents: [padre] } : {}) }),
        })).json()).id;
      }
      drive.carpetas[ruta] = id;
    }
    padre = drive.carpetas[ruta];
  }
  return padre;
}
async function driveCrear(carpeta, nombre, blob) {
  const cuerpo = new FormData();
  cuerpo.append("metadata", new Blob([JSON.stringify({ name: nombre, parents: [carpeta] })], { type: "application/json" }));
  cuerpo.append("file", blob);
  return (await (await driveFetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", { method: "POST", body: cuerpo })).json()).id;
}
// Dónde va cada foto dentro de "Rentas Sandra", con un nombre que se entienda.
function ubicacionFoto(id) {
  const lugar = l => `${plaza(l.plazaId).nombre} ${l.numero}`;
  for (const c of E.contratos) for (const [k, d] of Object.entries(c.docs || {})) {
    const i = (d.fotos || []).indexOf(id);
    if (i >= 0) {
      const doc = (DOCS_EXPEDIENTE.find(x => x.id === k) || { nombre: k }).nombre;
      return [[SUB.locales, lugar(local(c.localId)), "Expediente " + c.inquilino.nombre], `${doc} ${i + 1}.jpg`];
    }
  }
  for (const l of E.locales) for (const [campo, tipo] of [["fotosLicencia", "Para licencia"], ["fotosEntrega", "Al entregar"], ["fotosRecepcion", "Al recibir"]]) {
    const i = (l[campo] || []).indexOf(id);
    if (i >= 0) return [[SUB.locales, lugar(l), "Fotos del local"], `${tipo} ${i + 1}.jpg`];
  }
  const p = E.pagos.find(x => x.foto === id);
  if (p) { const c = E.contratos.find(x => x.id === p.contratoId); return [[SUB.pagos, p.mes], `${c ? c.inquilino.nombre + " " + local(c.localId).numero : "Pago"} ${p.fecha}.jpg`]; }
  const i = (E.ajustes.inePropietaria || []).indexOf(id);
  if (i >= 0) return [[SUB.propietaria], `INE ${i + 1}.jpg`];
  for (const p of E.plazas) for (const [campo, tipo] of [["plano", "Plano"], ["fotos", "Foto"]]) {
    const k = (p[campo] || []).indexOf(id);
    if (k >= 0) return [[SUB.locales, p.nombre, "Activo"], `${tipo} ${k + 1}${id[0] === "D" ? ".pdf" : ".jpg"}`];
  }
  return [[SUB.otras], id + ".jpg"];
}
function programarSync() {
  if (!driveActivo()) return;
  clearTimeout(drive.timer);
  drive.timer = setTimeout(() => sincronizar(false), 4000);
}
// Junta los datos de este aparato con los de Drive. Gana el más nuevo; si los dos cambiaron, pregunta.
async function sincronizar(avisar) {
  if (!driveActivo() || drive.ocupado) return;
  drive.ocupado = true; drive.error = "";
  try {
    const carpetaRespaldo = await driveRuta([SUB.respaldo]);
    const idDatos = await driveBuscar("datos.json", carpetaRespaldo, false);
    const ultima = ls.get("ultimaSync") || "";
    let subirDatos = !idDatos;
    if (idDatos) {
      const remoto = await (await driveFetch(`https://www.googleapis.com/drive/v3/files/${idDatos}?alt=media`)).json();
      const cambioRemoto = (remoto.guardadoEn || "") > ultima, cambioLocal = (E.guardadoEn || "") > ultima;
      let usarRemoto = cambioRemoto && remoto.guardadoEn !== E.guardadoEn;
      if (usarRemoto && cambioLocal)
        usarRemoto = confirm("Hay cambios en otro aparato y también en este.\n\nAceptar: usar los de Drive (otro aparato).\nCancelar: quedarme con los de este aparato.");
      if (usarRemoto) { const mapa = { ...(E.driveFotos || {}) }; E = migrar(remoto); E.driveFotos = { ...mapa, ...E.driveFotos }; }
      else subirDatos = cambioLocal || remoto.guardadoEn !== E.guardadoEn;
    }
    // Fotos de este aparato que aún no están en Drive
    E.driveFotos = E.driveFotos || {};
    const ids = await tx("fotos", "readonly", st => st.getAllKeys());
    for (const id of ids) {
      if (E.driveFotos[id]) continue;
      const [ruta, nombre] = ubicacionFoto(id);
      E.driveFotos[id] = await driveCrear(await driveRuta(ruta), nombre, await leerFotoLocal(id));
      subirDatos = true;
    }
    E.ultimoRespaldo = hoyISO();
    if (subirDatos) {
      E.guardadoEn = new Date().toISOString();
      const blob = new Blob([JSON.stringify(E)], { type: "application/json" });
      if (idDatos) await driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${idDatos}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: blob });
      else await driveCrear(carpetaRespaldo, "datos.json", blob);
    }
    await guardarLocal();
    ls.set("ultimaSync", E.guardadoEn || "");
    ls.set("ultimaSyncHora", new Date().toISOString());
    if (avisar) setTimeout(() => alert("✅ Sincronizado con Google Drive"), 50);
  } catch (e) {
    drive.error = e.message;
  } finally {
    drive.ocupado = false;
    render();
  }
}
function vDrive() {
  const hora = ls.get("ultimaSyncHora");
  const estado = !driveListo() ? "Falta configurar (lo hace Sergio una vez)" : driveActivo() ? "Conectado" : driveConectado() ? "Toca el botón para volver a conectar" : "No conectado";
  pantalla("Google Drive", "Respaldo automático", `
    <div class="card"><p>Con Drive conectado, <b>cada cambio se guarda solo</b> en tu Google Drive, y puedes usar la app en <b>otro aparato</b> (celular o laptop) con los mismos datos: abre el link ahí y conecta la misma cuenta de Google.</p>
    <div class="dato"><span>Estado</span><b>${esc(estado)}</b></div>
    <div class="dato"><span>Última vez</span>${hora ? fechaBonita(iso(new Date(hora))) + " " + new Date(hora).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" }) : "Nunca"}</div>
    ${drive.error ? `<div class="aviso">${esc(drive.error)}</div>` : ""}</div>
    <button class="btn" onclick="${driveActivo() ? "sincronizar(true)" : "conectarDrive()"}" ${driveListo() ? "" : "disabled"}>${ic("respaldo")}${driveActivo() ? "Sincronizar ahora" : "Conectar con Google Drive"}</button>
    <div class="card"><b>Tu carpeta en Drive: «${CARPETA_DRIVE}»</b>
      <p class="sub" style="font-weight:400">${SUB.respaldo} · ${SUB.locales} (expediente y fotos de cada local) · ${SUB.pagos} (comprobantes por mes) · ${SUB.propietaria} (tu INE)</p>
      <b>Seguridad</b>
      <p class="sub" style="font-weight:400">Google te pedirá permiso para que la app use <b>solo los archivos que ella crea</b>. No puede ver, cambiar ni borrar ningún otro archivo de tu Drive, y nunca borra nada. Puedes quitarle el permiso cuando quieras en myaccount.google.com/permissions.</p></div>
    <p class="sub" style="font-weight:400">Si hay cambios sin subir, Inicio te avisa y con un toque se suben. Si no lo tocas, todo sigue guardado en tu celular.</p>
    <a class="btn sec" href="#/respaldo">Respaldo manual en archivo</a>`, "#/mas");
}

/* ================= Calendario por locales (estilo multi-calendario) ================= */
let filtroCal = "todas";
// Contrato que cubre un mes (de la primera renta a su último mes).
function contratoDeMes(l, m) {
  return E.contratos.find(c => c.localId === l.id && cubreMes(c, m));
}
// Filtro del calendario por estado: tocar «Pagó», «Debe», etc. deja solo esos; tocarlo otra vez los muestra todos.
let filtroEstadoCal = "";
function filtrarEstadoCal(k) { filtroEstadoCal = filtroEstadoCal === k ? "" : k; render(); }
function vCalendario(arg) {
  const base = /^\d{4}-\d{2}$/.test(arg || "") ? arg : sumarMeses(mesActual(), -2);
  const meses = Array.from({ length: 12 }, (_, i) => sumarMeses(base, i));
  const hoyMes = mesActual();
  const celda = (l, m) => {
    const c = contratoDeMes(l, m);
    // Celda libre: tocarla lleva a rentar el local (vacío) o a capturar al inquilino actual (rentado sin datos).
    if (!c) {
      const apaga = filtroEstadoCal && filtroEstadoCal !== (l.estado === "rentado" ? "sin" : "vac") ? " apag" : "";
      if (l.estado === "vacio" || l.estado === "venta")
        return `<td class="cal-vac${apaga}"><a class="cal-add" href="#/rentar/${l.id}" aria-label="Rentar ${esc(nombreLocal(l))}">${m === hoyMes ? "+ Rentar" : l.estado === "venta" ? "En venta" : "Vacío"}</a></td>`;
      if (l.estado === "rentado")
        return `<td class="cal-sin${apaga}"><a class="cal-add" href="#/rentar/${l.id}?existente=1" aria-label="Capturar inquilino de ${esc(nombreLocal(l))}">${m === hoyMes ? "+ Capturar" : "Capturar"}</a></td>`;
      return `<td></td>`;
    }
    const x = cargo(c, m);
    const tono = { Pagado: "ok", Atrasado: "mal", Parcial: "ojo", Pendiente: "pend" }[x.estado];
    const etiqueta = { Pagado: "Pagó", Atrasado: "Debe", Parcial: "Parcial", Pendiente: "Pendiente" }[x.estado];
    const ini = m === (c.cobrarDesde || c.inicio.slice(0, 7)) ? " ini" : "";
    const fin = m === finC(c).slice(0, 7) ? " fin" : "";
    const apagado = filtroEstadoCal && filtroEstadoCal !== tono ? " apag" : "";
    return `<td class="cal-c${apagado}"><span class="bar ${tono}${ini}${fin}" role="button" tabindex="0" onclick="detalleCargo('${c.id}','${m}')" title="${esc(c.inquilino.nombre)} · ${esc(etiqueta)}">${etiqueta}</span></td>`;
  };
  const filas = E.plazas.filter(p => filtroCal === "todas" || p.id === filtroCal).map(p => {
    const ls = E.locales.filter(l => l.plazaId === p.id);
    if (!ls.length) return "";
    const coincide = l => {
      if (!filtroEstadoCal) return true;
      const c = contratoActivo(l.id);
      if (!c) return filtroEstadoCal === (l.estado === "rentado" ? "sin" : "vac");
      const tono = { Pagado: "ok", Atrasado: "mal", Parcial: "ojo", Pendiente: "pend" };
      return meses.some(m => contratoDeMes(l, m) && tono[cargo(c, m).estado] === filtroEstadoCal);
    };
    const visibles = ls.filter(coincide);
    if (!visibles.length) return "";
    return `<tr class="grupo"><th colspan="${meses.length + 1}"><span>${esc(p.nombre)}</span></th></tr>` + visibles.map(l => {
      const c = contratoActivo(l.id);
      const sub = c ? c.inquilino.nombre : estadoLocal(l)[0];
      return `<tr><th><a href="#/local/${l.id}"><b>${l.estado === "rentado" ? giroIcono(l.giro, l) : ""}${esc(l.numero)}</b><small>${esc(sub)}</small></a></th>${meses.map(m => celda(l, m)).join("")}</tr>`;
    }).join("");
  }).join("");
  const mesNombre = m => MESES[Number(m.slice(5)) - 1].slice(0, 3) + " " + m.slice(2, 4);
  pantalla("Calendario", nombreMes(meses[0]) + " a " + nombreMes(meses[11]), `
    <div class="mesnav"><a href="#/calendario/${sumarMeses(base, -1)}" aria-label="Mes anterior"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></a><a href="#/calendario" style="width:auto;padding:0 14px;font-size:14px;font-weight:700">Hoy</a><a href="#/calendario/${sumarMeses(base, 1)}" aria-label="Mes siguiente">${ic("flecha")}</a></div>
    <label class="cal-filtro">Plaza<select onchange="filtroCal=this.value;render()">${[["todas", "Todas las plazas"], ...E.plazas.map(p => [p.id, p.nombre])].map(([k, t]) => `<option value="${esc(k)}" ${filtroCal === k ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
    <div class="cal-leyenda">${[["ok", "Pagó", "bar"], ["ojo", "Parcial", "bar"], ["pend", "Pendiente", "bar"], ["mal", "Debe", "bar"], ["vac", "Vacío", "cal-vac"], ["sin", "Sin datos", "cal-sin"]].map(([k, t, c]) => `<button class="leyenda-btn ${c === "bar" ? "bar " + k : c}${filtroEstadoCal === k ? " on" : ""}" aria-pressed="${filtroEstadoCal === k}" onclick="filtrarEstadoCal('${k}')">${t}</button>`).join("")}${filtroEstadoCal ? '<button class="leyenda-btn todos" onclick="filtrarEstadoCal(filtroEstadoCal)">Ver todos</button>' : ""}</div>
    <div class="calwrap"><table class="cal">
      <thead><tr><th>Local</th>${meses.map(m => `<th class="${m === hoyMes ? "hoy" : ""}"><a href="#/pagos/${m}" aria-label="Ver pagos de ${nombreMes(m)}">${mesNombre(m)}</a></th>`).join("")}</tr></thead>
      <tbody>${filas || '<tr><td class="vacio">Nada que mostrar</td></tr>'}</tbody>
    </table></div>
    <p class="sub" style="font-weight:400">Toca un color de arriba para ver solo esos. Toca el mes para ver sus pagos y una barra para ver o registrar ese pago. En un local vacío, «Rentar»; en uno sin datos, «Capturar».</p>`, "#/mas");
  // Abre mostrando el mes actual junto a la columna de locales
  const caja = $(".calwrap"), hoyTh = caja && caja.querySelector("th.hoy");
  if (hoyTh) caja.scrollLeft += hoyTh.getBoundingClientRect().left - caja.querySelector("th").getBoundingClientRect().right;
}

/* ================= Cierre de mes ================= */
// Cuentas de un mes: lo que entró por pagos, lo que salió y lo que se debe.
function cierreDe(mes) {
  const rentas = activos().filter(c => mesesCobro(c, mes).includes(mes)).map(c => ({ c, x: cargo(c, mes), l: local(c.localId) }));
  const esperado = rentas.reduce((s, r) => s + r.x.total, 0);
  const cobradoRentas = rentas.reduce((s, r) => s + Math.min(r.x.pagado, r.x.total), 0);
  const pagosMes = E.pagos.filter(p => (p.fecha || "").startsWith(mes) && E.contratos.some(c => c.id === p.contratoId));
  const gastosMes = E.gastos.filter(g => g.pagado && (g.fecha || "").startsWith(mes));
  const repMes = E.reparaciones.filter(r => r.quienPaga !== "Inquilino" && (r.fecha || "").startsWith(mes));
  // Meses del Excel «Cierre de Mes» (antes de la app): lo cobrado y los gastos de locales como estaban anotados.
  const hist = (E.historico || {})[mes];
  const histIngresos = hist ? hist.ingresos.reduce((s, x) => s + Number(x.monto || 0), 0) : 0;
  const histGastos = hist ? hist.gastos.reduce((s, x) => s + Number(x.monto || 0), 0) : 0;
  const ingresos = pagosMes.reduce((s, p) => s + Number(p.monto || 0), 0) + histIngresos;
  const gastos = gastosMes.reduce((s, g) => s + Number(g.monto || 0), 0) + histGastos;
  const reparaciones = repMes.reduce((s, r) => s + Number(r.costo || 0), 0);
  // «Debo rentas» (como la hoja de Sandra): lo que quedó sin pagar de la renta de este mes. No suma a ingresos hasta que paguen.
  const deben = activos().flatMap(c => mesesCobro(c).filter(m => m <= mes).map(m => ({ c, m, x: cargo(c, m) }))).filter(o => o.x.saldo > 0 && o.m === mes).map(o => ({ local: nombreLocal(local(o.c.localId)), inquilino: o.c.inquilino.nombre, mesRenta: o.m, saldo: o.x.saldo }));
  const personalesLista = (E.gastosPersonales || []).filter(g => g.mes === mes).map(g => ({ id: g.id, concepto: g.concepto, monto: Number(g.monto || 0), nota: g.nota || "" }));
  const personales = personalesLista.reduce((s, g) => s + g.monto, 0);
  return {
    mes, esperado, cobradoRentas, falta: esperado - cobradoRentas, ingresos, gastos, reparaciones, utilidad: ingresos - gastos - reparaciones,
    deben, personales, personalesLista, porEntregar: reporteDe(periodoDe(mes)).saldo, // Igual que el reporte: lo personal no se resta (Sergio, 29 nov 2026: «el cierre de mes, que quede igual que en el reporte»).
    historico: hist ? { ingresos: hist.ingresos, gastos: hist.gastos, entregado: hist.entregado, nota: hist.nota || "" } : null,
    rentas: rentas.map(r => ({ local: nombreLocal(r.l), inquilino: r.c.inquilino.nombre, renta: r.x.renta, recargo: r.x.recargo, total: r.x.total, pagado: r.x.pagado, saldo: r.x.saldo, estado: r.x.estado })),
    pagos: pagosMes.map(p => ({ fecha: p.fecha, local: nombreLocal(local(E.contratos.find(c => c.id === p.contratoId).localId)), inquilino: E.contratos.find(c => c.id === p.contratoId).inquilino.nombre, mesRenta: p.mes, monto: Number(p.monto || 0), forma: p.forma || "" })),
    gastosLista: gastosMes.map(g => ({ fecha: g.fecha, concepto: g.concepto, plaza: plaza(g.plazaId).nombre, monto: Number(g.monto || 0) })),
    reparacionesLista: repMes.map(r => ({ fecha: r.fecha, titulo: r.titulo, local: nombreLocal(local(r.localId)), costo: Number(r.costo || 0) })),
  };
}
const cierreGuardado = mes => (E.cierres || {})[mes];
// Lo que se muestra: el cierre guardado (si ya se cerró) o las cuentas al día.
const cierreVista = mes => cierreGuardado(mes) || cierreDe(mes);
async function cerrarMes(mes) {
  const d = cierreDe(mes);
  if (!confirm(`¿Cerrar ${nombreMes(mes)}?\n\nIngresos: ${pesos(d.ingresos)}\nGastos: ${pesos(d.gastos)}\nReparaciones: ${pesos(d.reparaciones)}\nUtilidad: ${pesos(d.utilidad)}\nFalta cobrar: ${pesos(d.falta)}\n\nSe guarda una copia de estas cuentas. Después se puede reabrir.`)) return;
  E.cierres[mes] = { ...d, reporte: reporteDe(periodoDe(mes)), cerradoEn: new Date().toISOString() };
  await guardar(); render();
}
async function reabrirMes(mes) {
  if (!confirm(`¿Reabrir ${nombreMes(mes)}? Se borra la copia guardada y las cuentas vuelven a calcularse.`)) return;
  delete E.cierres[mes];
  await guardar(); render();
}
// El cierre se descarga con el formato de la hoja de Sandra (Sergio, 28 nov 2026). Si el mes está cerrado, sale la copia guardada.
function exportarCierreCSV(mes) { reporteArchivo("csv", reporteVivo(periodoDe(mes))); }
function exportarCierrePDF(mes) { reporteArchivo("pdf", reporteVivo(periodoDe(mes))); }
// Gastos del Excel mal separados: se pasan de local a personal y al revés (Sergio, 29 nov 2026: «se separaron por palabra y puede haber errores, arréglalo»).
async function histAPersonal(mes, i) {
  const h = (E.historico || {})[mes]; const g = h && h.gastos[i]; if (!g) return;
  if (!confirm(`¿«${g.concepto}» (${pesos(g.monto)}) es gasto personal? Sale de los gastos de los locales.`)) return;
  h.gastos.splice(i, 1);
  E.gastosPersonales.push({ id: "P" + uid(), mes, concepto: g.concepto, monto: Number(g.monto || 0), nota: g.nota || "", delExcel: true });
  await guardar(); render();
}
async function personalALocal(id) {
  const g = E.gastosPersonales.find(x => x.id === id); const h = g && (E.historico || {})[g.mes]; if (!h) return;
  if (!confirm(`¿«${g.concepto}» (${pesos(g.monto)}) es gasto de los locales? Sale de los personales.`)) return;
  E.gastosPersonales = E.gastosPersonales.filter(x => x.id !== id);
  h.gastos.push({ concepto: g.concepto, monto: Number(g.monto || 0), nota: g.nota || "" });
  await guardar(); render();
}
function vCierre(arg) {
  const mes = /^\d{4}-\d{2}$/.test(arg || "") ? arg : sumarMeses(mesActual(), -1);
  const cerrado = cierreGuardado(mes), d = cierreVista(mes);
  const estado = cerrado ? `<span class="chip c-v">Cerrado el ${fechaBonita(cerrado.cerradoEn.slice(0, 10))}</span>` : `<span class="chip c-a">Abierto</span>`;
  // Atrasos: pagos recibidos este mes de rentas de meses anteriores (misma regla que el reporte). Van en su tabla y se suman al total de ingresos.
  const esAtraso = p => p.mesRenta && p.mesRenta < mes;
  const pagosAtraso = d.pagos.filter(esAtraso), pagosNormales = d.pagos.filter(p => !esAtraso(p));
  const sumaPagos = l => l.reduce((s, p) => s + Number(p.monto || 0), 0);
  const filaPago = p => `<div class="fila"><div><b>${esc(p.inquilino)}</b><small>${fechaBonita(p.fecha)} · ${esc(p.local)}${p.mesRenta && p.mesRenta < mes ? " · renta de " + nombreMes(p.mesRenta) : ""} · ${esc(p.forma)}</small></div><span>${pesos(p.monto)}</span></div>`;
  const filaRenta = r => `<div class="fila"><div><b>${esc(r.local)} · ${esc(r.inquilino)}</b><small>Renta ${pesos(r.total)} · pagado ${pesos(r.pagado)}</small></div><span>${r.saldo ? `<b class="rojo">${pesos(r.saldo)}</b>` : chip([r.estado, r.estado === "Pagado" ? "v" : "a"])}</span></div>`;
  pantalla("Cierre de mes", nombreMes(mes), `
    <div class="mesnav"><a href="#/cierre/${sumarMeses(mes, -1)}" aria-label="Mes anterior"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></a><b>${nombreMes(mes)}</b><a href="#/cierre/${sumarMeses(mes, 1)}" aria-label="Mes siguiente">${ic("flecha")}</a></div>
    <p style="text-align:center;margin:0 0 10px">${estado}</p>
    <div class="cifras">
      <div><span>Ingresos</span><b>${pesos(d.ingresos)}</b></div>
      <div><span>Gastos</span><b>${pesos(d.gastos)}</b></div>
      <div><span>Utilidad</span><b>${pesos(d.utilidad)}</b></div>
    </div>
    <h2>Rentas del mes</h2>
    <div class="card"><div class="dato"><span>Esperado</span><b>${pesos(d.esperado)}</b></div><div class="dato"><span>Cobrado</span><b>${pesos(d.cobradoRentas)}</b></div><div class="dato"><span>Falta</span><b class="${d.falta ? "rojo" : ""}">${pesos(d.falta)}</b></div>${d.ingresos - d.cobradoRentas > 0 ? `<div class="dato"><span>Depósitos, atrasos y pagos de más<small>No son renta de este mes, pero sí entran a Ingresos</small></span><b>${pesos(d.ingresos - d.cobradoRentas)}</b></div><div class="dato"><span>Cobrado + lo de arriba = Ingresos</span><b>${pesos(d.ingresos)}</b></div>` : ""}</div>
    <div class="card">${d.rentas.length ? d.rentas.map(filaRenta).join("") : '<div class="vacio">No hubo rentas este mes</div>'}</div>
    <h2>Pagos recibidos (${pagosNormales.length})</h2>
    <div class="card">${pagosNormales.length ? pagosNormales.map(filaPago).join("") + `<div class="dato"><span>Total de pagos del mes</span><b>${pesos(sumaPagos(pagosNormales))}</b></div>` : '<div class="vacio">Sin pagos</div>'}</div>
    <h2>Ingresos de atrasos (${pagosAtraso.length})</h2>
    <div class="card">${pagosAtraso.length ? pagosAtraso.map(filaPago).join("") + `<div class="dato"><span>Total de atrasos cobrados</span><b>${pesos(sumaPagos(pagosAtraso))}</b></div>` : '<div class="vacio">Sin atrasos cobrados</div>'}
      <div class="dato"><span>Pagos del mes + atrasos</span><b>${pesos(sumaPagos(pagosNormales) + sumaPagos(pagosAtraso))}</b></div></div>
    ${d.historico ? `<h2>Cobrado según el Excel (${d.historico.ingresos.length})</h2><div class="card">${d.historico.ingresos.map(x => `<div class="fila"><div><b>${esc(x.concepto)}</b><small>${esc(x.plaza)}${x.nota ? " · " + esc(x.nota) : ""}</small></div><span>${x.monto ? pesos(x.monto) : chip(["Sin pago", "a"])}</span></div>`).join("")}${d.historico.entregado ? `<div class="dato"><span>Entregado según el Excel</span><b>${pesos(d.historico.entregado)}</b></div>` : ""}</div>` : ""}
    <h2>Debo rentas (${(d.deben || []).length})</h2>
    <div class="card">${(d.deben || []).length ? d.deben.map(r => `<div class="fila"><div><b>${esc(r.local)} · ${esc(r.inquilino)}</b><small>Renta de ${nombreMes(r.mesRenta)}</small></div><b class="rojo">${pesos(r.saldo)}</b></div>`).join("") + `<div class="dato"><span>Total que se debe</span><b class="rojo">${pesos(d.deben.reduce((s, r) => s + r.saldo, 0))}</b></div><p class="sub" style="font-weight:400;margin:6px 0 0">No suma a ingresos hasta que paguen.</p>` : '<div class="vacio">Nadie debe rentas</div>'}</div>
    <h2>Gastos de los locales y reparaciones</h2>
    <div class="card">${[...d.gastosLista.map(g => ({ t: g.concepto, s: [g.plaza, fechaBonita(g.fecha)].filter(Boolean).join(" · "), m: g.monto })), ...d.reparacionesLista.map(r => ({ t: r.titulo, s: `${r.local} · ${fechaBonita(r.fecha)}`, m: r.costo }))].map(x => ({ m: Number(x.m || 0), h: `<div class="fila"><div><b>${esc(x.t)}</b><small>${esc(x.s)}</small></div><span>${pesos(x.m)}</span></div>` })).concat((d.historico ? d.historico.gastos : []).map((g, i) => ({ m: Number(g.monto || 0), h: `<div class="fila"><div><b>${esc(g.concepto)}</b><small>Del Excel${g.nota ? " · " + esc(g.nota) : ""}</small></div><div class="fila-der"><span>${pesos(g.monto)}</span>${cerrado ? "" : `<button type="button" class="btn sec chico mover" onclick="histAPersonal('${mes}',${i})">Es personal</button>`}</div></div>` }))).sort((x, y) => y.m - x.m).map(x => x.h).join("") || '<div class="vacio">Sin gastos</div>'}</div>
    <div class="card"><div class="dato"><span>Queda por entregar (como el reporte)</span><b>${pesos(reporteVivo(periodoDe(mes)).entregado)}</b></div></div>
    ${cerrado ? `<button class="btn sec" onclick="reabrirMes('${mes}')">${ic("ajustes")}Reabrir el mes</button>` : `<button class="btn" onclick="cerrarMes('${mes}')">${ic("pdf")}Cerrar el mes</button>`}
    <a class="btn sec" href="#/reporte/${mes}">${ic("gasto")}Ver como la hoja de Sandra</a>
    <button class="btn sec" onclick="exportarCierrePDF('${mes}')">${ic("pdf")}PDF del cierre</button>
    <button class="btn sec" onclick="exportarCierreCSV('${mes}')">${ic("gasto")}Excel (CSV) del cierre</button>
    <p class="sub" style="font-weight:400">Ingresos = pagos recibidos en el mes. Al cerrar se guarda una copia que no cambia aunque después edites pagos de ese mes.</p>`, "#/mas");
}

/* ================= Rutas ================= */
/* ===== Voz: micrófono abajo a la derecha (Sergio, 27 nov 2026) =====
   Sandra dice qué pasó y la app abre el formulario correcto ya lleno; ella revisa y toca Guardar.
   El dictado es el de Chrome (lo procesa Google). Sin dictado, se escribe o se usa el micrófono del teclado. */
let vozActual = null;
const MIC_SVG = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8"/></svg>';
const VOZ_EJEMPLOS = ["Rosa pagó 8 mil de diciembre en efectivo", "Gasto de 350 de gasolina", "Personal 500 del súper", "Le pagué 2 mil al banco del préstamo", "Abre recordatorios"];
function escuchar() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  hoja(`<div class="voz">
      <button type="button" class="voz-mic" id="vozMic" aria-label="Hablar">${MIC_SVG}</button>
      <p class="voz-estado" id="vozEstado">${SR ? "Toca el micrófono y dime qué pasó." : "Escribe aquí o usa el micrófono de tu teclado."}</p>
      <form id="fvoz"><label>Lo que dijiste<input id="vozIn" placeholder="Ej. Gasto de 350 de gasolina" autocomplete="off"></label><button class="btn">Acomodar</button></form>
      <p class="sub" style="font-weight:400">Puedes decir: ${VOZ_EJEMPLOS.map(x => "«" + x + "»").join(", ")}.</p></div>`, "Dime qué registrar");
  $("#fvoz").onsubmit = ev => { ev.preventDefault(); const t = $("#vozIn").value.trim(); if (t) aplicarVoz(t); else { $("#vozEstado").textContent = "Escribe o di qué registrar."; $("#vozIn").focus(); } };
  $("#vozMic").onclick = oir;
  if (SR) oir(); else $("#vozIn").focus();
}
function oir() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const estado = t => { const x = $("#vozEstado"); if (x) x.textContent = t; };
  if (!SR) return estado("Este navegador no tiene dictado: escribe aquí o usa el micrófono del teclado.");
  pararVoz();
  const r = new SR(); vozActual = r;
  r.lang = "es-MX"; r.interimResults = true; r.maxAlternatives = 3; r.continuous = false;
  let alts = [];
  r.onresult = ev => {
    const t = [...ev.results].map(x => x[0].transcript).join(" ").trim();
    if ($("#vozIn")) $("#vozIn").value = t;
    const ult = ev.results[ev.results.length - 1];
    if (ult.isFinal) alts = [...ult].map(a => a.transcript.trim()).filter(Boolean);
  };
  r.onerror = ev => {
    alts = [];
    estado({ "not-allowed": "Dale permiso al micrófono (en el candado de arriba) o escribe aquí.", "service-not-allowed": "Dale permiso al micrófono o escribe aquí.", "no-speech": "No te escuché. Toca el micrófono y habla.", network: "Sin internet no hay dictado: escribe aquí.", "audio-capture": "No encontré el micrófono: escribe aquí." }[ev.error] || "No pude escuchar: escribe aquí.");
  };
  r.onend = () => { const m = $("#vozMic"); if (m) m.classList.remove("on"); if (vozActual === r) vozActual = null; if (alts.length && $("#vozIn")) aplicarVoz(alts[0], alts); };
  try { r.start(); $("#vozMic").classList.add("on"); estado("Te escucho… dime qué pasó."); } catch (e) { estado("No pude abrir el micrófono: escribe aquí."); }
}
function pararVoz() { if (vozActual) { const r = vozActual; vozActual = null; try { r.abort(); } catch (e) {} } }

// ---- Entender lo que dijo ----
const MESES_VOZ = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const NUM_VOZ = { un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20, veintiun: 21, veintiuno: 21, veintiuna: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25, veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90, cien: 100, ciento: 100, doscientos: 200, doscientas: 200, trescientos: 300, trescientas: 300, cuatrocientos: 400, cuatrocientas: 400, quinientos: 500, quinientas: 500, seiscientos: 600, seiscientas: 600, setecientos: 700, setecientas: 700, ochocientos: 800, ochocientas: 800, novecientos: 900, novecientas: 900 };
const RELLENO_VOZ = new Set("de del la las el los en por para a al y que le les lo me mi su sus con este esta ese esa".split(" "));
const TIPO_VOZ = new Set("gasto gastos gaste gastamos compre compramos pague pagamos pago personal personales prestamo prestamos deuda abono abone registra registrar anota anotar apunta pesos peso varos baros".split(" "));
// Palabras que no sirven para reconocer una categoría (también son tipo o forma de pago).
const GENERICO_VOZ = new Set([...TIPO_VOZ, "renta", "rentas", "efectivo", "transferencia", "deposito", "cobro", "mes"]);
const palabrasVoz = (s, min = 3) => sinAcento(String(s || "").toLowerCase()).split(/[^a-z0-9]+/).filter(w => w.length >= min && !RELLENO_VOZ.has(w));
// Números dichos con palabras a cifras: «ocho mil trescientos» → 8300, «8 mil 300» → 8300, «2846 2» se queda separado.
function cifrasVoz(s) {
  const tk = s.split(" "), out = [];
  let total = 0, grupo = 0, hay = false, dig = false;
  const suelta = () => { if (hay) out.push(String(total + grupo)); total = 0; grupo = 0; hay = false; dig = false; };
  for (let i = 0; i < tk.length; i++) {
    const w = tk[i], sig = tk[i + 1] || "";
    if (/^\d+(\.\d+)?$/.test(w)) { if (hay && (dig || grupo)) suelta(); grupo += Number(w); hay = true; dig = true; continue; }
    if (w === "mil") { total += (grupo || 1) * 1000; grupo = 0; hay = true; dig = false; continue; }
    if (w === "millon" || w === "millones") { total = (total + (grupo || 1)) * 1e6; grupo = 0; hay = true; dig = false; continue; }
    if (w in NUM_VOZ && !(/^(un|una|uno)$/.test(w) && !hay && !/^(mil|millon|millones)$/.test(sig))) {
      if (hay && dig) suelta();
      grupo += NUM_VOZ[w]; hay = true; dig = false; continue;
    }
    if (w === "y" && hay && !dig && grupo % 10 === 0 && grupo % 100 >= 30 && NUM_VOZ[sig] > 0 && NUM_VOZ[sig] < 10) continue; // «cuarenta y seis»
    suelta(); out.push(w);
  }
  suelta();
  return out.join(" ");
}
function normVoz(t) {
  let s = sinAcento(String(t || "").toLowerCase());
  s = s.replace(/\$\s*(\d[\d.,]*)/g, " $1 pesos ");
  for (let i = 0; i < 3; i++) s = s.replace(/(\d)[,.](\d{3})(?!\d)/g, "$1$2");
  s = s.replace(/\bguion\b/g, " - ").replace(/[¿?¡!,;:"“”«»()]/g, " ").replace(/\.(?!\d)/g, " ").replace(/\s+/g, " ").trim();
  return cifrasVoz(s).replace(/(\d) ?- ?([a-z0-9]+)\b/g, "$1-$2");
}
const enVoz = (t, w) => t.includes(" " + w + " ");
// Palabra igual o casi igual (el dictado a veces cambia una letra en los nombres).
function casiVoz(t, w) {
  if (enVoz(t, w)) return true;
  if (w.length < 5) return false;
  const tope = w.length >= 8 ? 2 : 1;
  return t.split(" ").some(x => Math.abs(x.length - w.length) <= tope && x.length >= 4 && !GENERICO_VOZ.has(x) && !MESES_VOZ.includes(x) && levVoz(x, w) <= tope);
}
function levVoz(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const GIRO_COMUN_VOZ = new Set("venta ventas alimentos comida cocina tienda servicio servicios digital privada eventos nivel agencia".split(" "));
const parecidoVoz = (t, w) => enVoz(t, w) || (w.length >= 4 && t.split(" ").some(x => x.length >= 4 && (x.startsWith(w) || w.startsWith(x))));
function mejorCatVoz(t, tipo) {
  let mejor = { n: "", s: 0, todo: false, ws: [] };
  for (const [n] of categorias(tipo)) {
    const ws = palabrasVoz(n).filter(w => !GENERICO_VOZ.has(w)); if (!ws.length) continue;
    // igual cuenta 1; parecido (súper → supercito) cuenta poquito menos, para que gane la exacta
    const k = ws.filter(w => parecidoVoz(t, w)).length, s = ws.reduce((a, w) => a + (enVoz(t, w) ? 1 : parecidoVoz(t, w) ? 0.9 : 0), 0) / ws.length;
    if (k && s > mejor.s) mejor = { n, s, todo: k === ws.length, ws };
  }
  return mejor;
}
function notaVoz(texto, quitar) {
  const tk = String(texto).replace(/\$\s*/g, " ").split(/\s+/).filter(Boolean).filter(w => {
    const n = sinAcento(w.toLowerCase()).replace(/[^a-z0-9-]/g, ""), cifra = /^\d[\d.,]*$/.test(w.replace(/^\$+|[.,;:]+$/g, ""));
    const quita = quitar.has(n) || [...quitar].some(q => n.length >= 4 && q.length >= 4 && (n.startsWith(q) || q.startsWith(n)));
    return n && !cifra && !(n in NUM_VOZ) && !/^(mil|millon|millones)$/.test(n) && !TIPO_VOZ.has(n) && !quita;
  });
  while (tk.length && RELLENO_VOZ.has(sinAcento(tk[0].toLowerCase()).replace(/[^a-z]/g, ""))) tk.shift();
  while (tk.length && RELLENO_VOZ.has(sinAcento(tk[tk.length - 1].toLowerCase()).replace(/[^a-z]/g, ""))) tk.pop();
  const s = tk.join(" ").replace(/[.,;:]+$/, "");
  return s ? s[0].toUpperCase() + s.slice(1) : "";
}
const RUTAS_VOZ = [
  [/calificacion|moroso|puntual/, () => "#/calificacion"], [/vencimiento|cumplimiento/, () => "#/vencimientos"], [/activo|inmueble/, () => "#/activos"],
  [/recordatorio|recuerdale|recordar/, () => "#/recordatorios"], [/calendario/, () => "#/calendario"], [/cierre/, () => "#/cierre/" + mesActual()],
  [/gastos? personal/, () => "#/personales/" + mesActual()], [/prestamo|deuda/, () => "#/prestamos"], [/categoria/, () => "#/categorias/gasto"],
  [/gasto/, () => "#/gastos"], [/aviso|pendiente|campana/, () => "#/avisos"], [/vacio|disponible/, () => "#/vacios"],
  [/inquilino|locales|\blocal\b/, () => "#/locales"], [/pagos|cobro|cobranza/, () => "#/pagos/" + mesActual()], [/respaldo/, () => "#/respaldo"],
  [/ajuste/, () => "#/ajustes"], [/reporte|contador/, () => "#/reporte"], [/banco/, () => "#/banco"], [/inicio|principal/, () => "#/inicio"],
];
function interpretarVoz(texto) {
  const t = " " + normVoz(texto) + " ";
  const r = { texto: String(texto || "").trim(), tipo: "", monto: 0, contratos: [], mes: "", cat: "", plazaId: "", forma: "", nota: "", ruta: "", abono: false };
  // Plaza y local
  const plazasV = E.plazas.filter(p => { const ws = palabrasVoz(p.nombre, 4).filter(w => !["plaza", "comercial", "local", "locales"].includes(w)); return ws.length && ws.every(w => enVoz(t, w)); });
  let resto = t; const locs = [];
  const numLocal = l => sinAcento(String(l.numero || "").toLowerCase()).trim();
  for (const l of E.locales.slice().sort((a, b) => numLocal(b).length - numLocal(a).length)) { // los más largos primero: «2846-2» antes que «2846»
    if (plazasV.length && !plazasV.some(p => p.id === l.plazaId)) continue;
    const nn = numLocal(l);
    if (!/\d/.test(nn)) continue;
    const pat = nn.split(/[-\s]+/).map(x => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[- ]?");
    const re = new RegExp(`( )(local |numero |el |la )?(${pat})(?= )`);
    const m = resto.match(re);
    if (!m || (!/[-\s]/.test(nn) && !plazasV.length && !/local|numero/.test(m[2] || ""))) continue; // un número solo puede ser el monto
    locs.push(l); resto = resto.replace(re, " ");
  }
  // Inquilino: por local, o por nombre o giro
  if (locs.length) r.contratos = activos().filter(c => locs.some(l => l.id === c.localId));
  if (!r.contratos.length) {
    const cs = activos().map(c => {
      const l = local(c.localId) || {}, giro = palabrasVoz((c.giro || "") + " " + (l.giro || ""), 5).filter(w => !GIRO_COMUN_VOZ.has(w));
      return { c, s: palabrasVoz(c.inquilino && c.inquilino.nombre).filter(w => casiVoz(t, w)).length + (giro.some(w => casiVoz(t, w)) ? 1 : 0) };
    });
    const max = Math.max(0, ...cs.map(x => x.s));
    if (max) r.contratos = cs.filter(x => x.s === max).map(x => x.c);
  }
  // Monto: el que dice «pesos» o el más grande (sin años ni días)
  const nums = [...resto.matchAll(/ (\d+(?:\.\d+)?)(?= )/g)].map(m => ({ n: Number(m[1]), i: m.index + 1 })).filter(({ n, i }) => {
    const antes = resto.slice(0, i), despues = resto.slice(i);
    if (n >= 2020 && n <= 2035 && new RegExp(`(${MESES_VOZ.join("|")})( de| del)? $`).test(antes)) return false;
    if (new RegExp(`^${n} (de |del )?(${MESES_VOZ.join("|")}) `).test(despues) && n <= 31) return false;
    if (/ dia $/.test(antes)) return false;
    return n > 0;
  });
  const conPesos = nums.find(({ n, i }) => new RegExp(`^${n} (pesos|peso|varos|baros) `).test(resto.slice(i)));
  r.monto = conPesos ? conPesos.n : nums.length ? Math.max(...nums.map(x => x.n)) : 0;
  // Mes
  const mm = t.match(new RegExp(` (${MESES_VOZ.join("|")})(?: de| del)?(?: (20\\d\\d))? `));
  if (mm) {
    const m = MESES_VOZ.indexOf(mm[1]) + 1, [ya, ma] = mesActual().split("-").map(Number);
    const y = mm[2] ? Number(mm[2]) : [ya - 1, ya, ya + 1].map(yy => ({ yy, d: (yy - ya) * 12 + (m - ma) })).sort((a, b) => Math.abs(a.d) - Math.abs(b.d) || a.d - b.d)[0].yy;
    r.mes = `${y}-${String(m).padStart(2, "0")}`;
  } else if (/ este mes /.test(t)) r.mes = mesActual();
  else if (/ mes (pasado|anterior) /.test(t)) r.mes = sumarMeses(mesActual(), -1);
  else if (/ (proximo|siguiente) mes | mes que viene /.test(t)) r.mes = sumarMeses(mesActual(), 1);
  r.forma = / efectivo /.test(t) ? "Efectivo" : / (transferencia|transfirio|transfirieron|transferi) /.test(t) ? "Transferencia" : / (deposito|depositaron|deposite) /.test(t) ? "Depósito" : / cheque /.test(t) ? "Cheque" : "";
  r.abono = / (abono|abonaron|abonar|abone) /.test(t);
  // Ir a una pantalla: «abre recordatorios», «calendario»
  const corta = t.trim().split(" ").length <= 3;
  if (!r.monto && (/ (abre|abrir|abreme|ir a|ve a|vete a|ver|ensename|muestrame|llevame|entra a|entrar a|quiero ver|manda|mandar|envia|enviar|mandale) /.test(t) || corta)) {
    if (locs.length === 1 && / local /.test(t)) return { ...r, tipo: "ir", ruta: "#/local/" + locs[0].id };
    const x = RUTAS_VOZ.find(([re]) => re.test(t));
    if (x) return { ...r, tipo: "ir", ruta: x[1]() };
  }
  // Qué es
  const deudas = (E.prestamos || []).filter(x => saldoPrestamo(x) > 0);
  const deuda = deudas.map(x => ({ x, s: palabrasVoz(x.persona).filter(w => casiVoz(t, w)).length })).sort((a, b) => b.s - a.s).find(d => d.s > 0);
  const gastoV = / (gaste|gastamos|gaste|compre|compramos|pague|pagamos|gasto|gastos) /.test(t), recibio = / (me pago|me pagaron|pagaron|abono|abonaron|deposito|depositaron|transfirio|transfirieron) /.test(t);
  const cg = mejorCatVoz(t, "gasto"), cp = mejorCatVoz(t, "personal");
  const quitar = new Set();
  if (/ (prestamo|prestamos|deuda|deudas|le debo|debo) /.test(t) || (deuda && !r.contratos.length && / (pague|abone|le di|pago|abono) /.test(t))) {
    r.tipo = "prestamo"; if (deuda) { r.cat = deuda.x.persona; palabrasVoz(deuda.x.persona).forEach(w => quitar.add(w)); }
  } else if (/ personal(es)? /.test(t)) {
    r.tipo = "personal"; if (cp.s) { r.cat = cp.n; cp.ws.forEach(w => quitar.add(w)); }
  } else if (r.contratos.length) {
    if (gastoV && !recibio) { r.tipo = "gasto"; r.plazaId = (locs[0] || local(r.contratos[0].localId)).plazaId; if (cg.s) { r.cat = cg.n; cg.ws.forEach(w => quitar.add(w)); } }
    else r.tipo = "pago";
  } else if (/ (gasto|gastos) /.test(t)) { r.tipo = "gasto"; if (cg.s) { r.cat = cg.n; cg.ws.forEach(w => quitar.add(w)); } } // Sandra, 27 nov 2026: «cuando le digo gasto, me lo manda en personal»
  else if (cp.todo && !cg.todo) { r.tipo = "personal"; r.cat = cp.n; cp.ws.forEach(w => quitar.add(w)); }
  else if (cg.s || gastoV) { r.tipo = "gasto"; if (cg.s) { r.cat = cg.n; cg.ws.forEach(w => quitar.add(w)); } }
  else if (cp.s) { r.tipo = "personal"; r.cat = cp.n; cp.ws.forEach(w => quitar.add(w)); }
  else if (/ (pago|pagaron|cobre|cobramos|renta|rentas|abono|abonaron|deposito|depositaron|transfirio) /.test(t)) r.tipo = "pago";
  if (r.tipo === "gasto" && !r.plazaId && plazasV.length) r.plazaId = plazasV[0].id;
  if (["gasto", "personal", "prestamo"].includes(r.tipo)) {
    if (r.plazaId) plazasV.forEach(p => palabrasVoz(p.nombre, 4).forEach(w => quitar.add(w)));
    r.nota = notaVoz(r.texto, quitar);
  }
  return r;
}

// ---- Acomodar: abre el formulario que toca, ya lleno ----
function aplicarVoz(texto, alternativas) {
  pararVoz();
  const cands = (alternativas && alternativas.length ? alternativas : [texto]).map(interpretarVoz);
  acomodarVoz(cands.find(x => x.tipo && (x.monto || x.tipo === "ir")) || cands.find(x => x.tipo) || cands[0]);
}
const oidoVoz = r => `<p class="voz-oido">🎤 Te escuché: «${esc(r.texto)}». Revisa y toca Guardar.</p>`;
function acomodarVoz(r) {
  if (r.tipo === "ir") { cerrarHoja(); if (location.hash === r.ruta) render(); else location.hash = r.ruta; return; }
  if (r.tipo === "pago") return r.contratos.length === 1 ? pagoVoz(r.contratos[0].id, r) : elegirInquilinoVoz(r);
  if (["gasto", "personal", "prestamo"].includes(r.tipo)) {
    movimiento(r.tipo, r.cat, r.tipo === "gasto" && r.plazaId ? { plazaId: r.plazaId } : {});
    if (r.monto) { $("#rmonto").value = r.monto; $("#rmonto").dispatchEvent(new Event("input")); }
    if (r.nota) $("#fr2 [name=nota]").value = r.nota;
    $("#hoja-cuerpo").insertAdjacentHTML("afterbegin", oidoVoz(r));
    return;
  }
  hoja(`<p class="voz-oido">🎤 Te escuché: «${esc(r.texto)}»</p><p class="sub">No supe dónde va. ¿Qué es?</p>
    <div class="dos"><button class="btn" data-t="pago">Pago de renta</button><button class="btn sec" data-t="gasto">Gasto</button></div>
    <div class="dos"><button class="btn sec" data-t="personal">Personal</button><button class="btn sec" data-t="prestamo">Préstamo</button></div>
    <button class="btn sec" onclick="escuchar()">${MIC_SVG}Decirlo otra vez</button>`, "¿Dónde lo pongo?");
  document.querySelectorAll("#hoja-cuerpo [data-t]").forEach(b => (b.onclick = () => acomodarVoz({ ...r, tipo: b.dataset.t })));
}
function pagoVoz(cid, r) {
  const c = E.contratos.find(x => x.id === cid);
  let mes = r.mes;
  // Sin mes dicho: el más viejo que debe; si ya pagó todo, el siguiente.
  if (!mes) { const deuda = mesesCobro(c, sumarMeses(mesActual(), 1)).map(m => cargo(c, m)).find(x => x.saldo > 0); mes = deuda ? deuda.mes : mesActual(); }
  if (r.abono) abonar(cid, mes); else registrarPago(cid, mes);
  const f = $("#f"); if (!f || !f.querySelector("[name=monto]")) return;
  if (r.monto) { f.querySelector("[name=monto]").value = r.monto; f.querySelector("[name=monto]").dispatchEvent(new Event("input")); }
  const fp = f.querySelector("[name=forma]"); if (r.forma && fp) fp.value = r.forma;
  $("#hoja-cuerpo").insertAdjacentHTML("afterbegin", oidoVoz(r));
}
function elegirInquilinoVoz(r) {
  const lista = r.contratos.length ? r.contratos : activos().slice().sort((a, b) => a.inquilino.nombre.localeCompare(b.inquilino.nombre));
  hoja(`<p class="voz-oido">🎤 Te escuché: «${esc(r.texto)}»</p><p class="sub">¿Quién pagó${r.monto ? " " + pesos(r.monto) : ""}?</p>
    <div class="card">${lista.map(c => { const l = local(c.localId); return `<button type="button" class="fila cat-fila" data-c="${c.id}">${giroIcono(c.giro || l.giro, l)}<div><b>${esc(c.inquilino.nombre)}</b><small>${esc(nombreLocal(l))}</small></div></button>`; }).join("") || '<div class="vacio">No hay inquilinos</div>'}</div>`, "¿Quién pagó?");
  document.querySelectorAll("#hoja-cuerpo [data-c]").forEach(b => (b.onclick = () => pagoVoz(b.dataset.c, r)));
}

function render() {
  const [ruta, arg] = location.hash.replace(/^#\/?/, "").split("?")[0].split("/");
  const q = new URLSearchParams(location.hash.split("?")[1] || "");
  const vistas = {
    inicio: () => vInicio(arg), locales: () => vLocales(false), vacios: () => vLocales(true), local: () => vLocal(arg),
    pagos: () => vPagos(arg), rentar: () => vRentar(arg, q.has("existente")), gastos: vGastos, reporte: () => vReporte(arg),
    banco: vBanco, respaldo: vRespaldo, drive: vDrive, calendario: () => vCalendario(arg), cierre: () => vCierre(arg), mas: vMas, ajustes: vAjustes, plazas: vActivos,
    activos: vActivos, activo: () => vActivo(arg), vencimientos: vVencimientos, calificacion: vCalificacion,
    avisos: vAvisos, personales: () => vPersonales(arg), prestamos: vPrestamos, categorias: () => vCategorias(arg), recordatorios: () => vRecordatorios(arg),
  };
  document.body.dataset.ruta = vistas[ruta] ? ruta : "inicio";
  (vistas[ruta] || vInicio)();
  const tab = { local: "locales", vacios: "inicio", rentar: "locales", gastos: "mas", reporte: "mas", banco: "mas", respaldo: "mas", drive: "mas", calendario: "pagos", cierre: "mas", ajustes: "mas", plazas: "mas", avisos: "inicio", personales: "mas", prestamos: "mas", categorias: "mas", recordatorios: "pagos", activos: "mas", activo: "mas", vencimientos: "mas", calificacion: "mas" }[ruta] || ruta || "inicio";
  const mic = document.getElementById("mic"); if (mic) mic.style.display = ""; // En todas las pantallas, siempre en el mismo lugar (Sergio, 29 nov 2026: «El micrófono se queda en todas las pantallas en el mismo lugar»).
  pintarCampana();
  document.querySelectorAll("nav a").forEach(a => a.classList.toggle("on", a.dataset.t === tab));
}
let rutaAnterior = "";
window.addEventListener("hashchange", () => {
  const ruta = location.hash.split("/")[1];
  if (ruta !== "rentar") borrador = null;
  cerrarHoja(); render();
  if (rutaAnterior !== location.hash.split("?")[0]) window.scrollTo(0, 0);
  rutaAnterior = location.hash.split("?")[0];
});

(async () => {
  db = await abrirDB();
  E = await tx("estado", "readonly", s => s.get("principal"));
  // Sin fecha de cambio: un aparato nuevo toma los datos de Drive sin preguntar.
  if (!E) { E = estadoInicial(); await guardarLocal(); } else migrar(E);
  try { if (vaciarPapelera()) await guardarLocal(); } catch (e) { /* la papelera se vacía en la siguiente apertura */ }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  render();
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) activarActualizador();
  // Imagen de la cabecera de los reportes en PDF (se guarda en memoria para poder imprimir sin esperar).
  fetch("fondos/cabecera-cierre.png").then(r => r.blob()).then(b => new Promise(ok => { const f = new FileReader(); f.onload = () => ok(f.result); f.readAsDataURL(b); })).then(d => { window.CABECERA_PNG = d; }).catch(() => {});
})();
// Versión nueva: la app la busca sola y avisa abajo; un toque y se actualiza (sin cerrar y abrir).
function activarActualizador() {
  const sw = navigator.serviceWorker;
  const habia = !!sw.controller;
  caches.keys().then(ks => { window.verCargada = ks.map(k => (k.match(/rentas-v(\d+)/) || [])[1]).filter(Boolean).sort((a, b) => b - a)[0]; });
  let avisado = false;
  sw.addEventListener("controllerchange", () => {
    if (!habia || avisado) return;
    avisado = true;
    const b = document.createElement("button");
    b.id = "nueva-version"; b.type = "button";
    b.textContent = "Versión nueva · Toca para actualizar";
    b.onclick = () => location.reload();
    document.body.appendChild(b);
  });
  sw.register("sw.js").then(reg => {
    const buscar = () => { try { reg.update(); } catch (e) { /* sin internet */ } };
    document.addEventListener("visibilitychange", () => { if (!document.hidden) buscar(); });
    setInterval(buscar, 30 * 60 * 1000);
  }).catch(() => {});
}

// Doble toque en Guardar: solo cuenta el primero (evita datos repetidos).
document.addEventListener("submit", e => {
  if (e.target.dataset.va) { e.preventDefault(); e.stopImmediatePropagation(); return; }
  e.target.dataset.va = "1"; setTimeout(() => { delete e.target.dataset.va; }, 900);
}, true);
// Jalar hacia abajo desde arriba = buscar versión nueva y recargar. Sergio, 30 nov 2026.
(function jalarParaActualizar() {
  let y0 = null, dy = 0, ocupado = false;
  const libre = () => !ocupado && !document.querySelector("#main form") /* no perder lo que se está capturando */ && !document.documentElement.classList.contains("con-hoja") && window.scrollY <= 0 && !/INPUT|TEXTAREA|SELECT/.test((document.activeElement || {}).tagName || "");
  document.addEventListener("touchstart", e => { y0 = e.touches.length === 1 && libre() ? e.touches[0].clientY : null; dy = 0; }, { passive: true });
  document.addEventListener("touchmove", e => { if (y0 !== null) dy = e.touches[0].clientY - y0; }, { passive: true });
  document.addEventListener("touchend", async () => {
    if (y0 === null) return;
    const ok = dy > 90; y0 = null;
    if (!ok) return;
    ocupado = true;
    try { const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration(); if (reg) await Promise.race([reg.update(), new Promise(r => setTimeout(r, 4000))]); } catch (e) { /* sin internet: se recarga lo guardado */ }
    setTimeout(() => location.reload(), 400);
  }, { passive: true });
})();
