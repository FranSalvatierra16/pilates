import 'dotenv/config';
process.env.TZ = process.env.TZ || 'America/Argentina/Buenos_Aires';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import webpush from 'web-push';
import nodemailer from 'nodemailer';
import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import chatbotRouter from './chatbot/index.js';  
import { getPool } from "./db/index.js";
import { assertCuotaAlDiaParaRecuperar, normalizarDni, resolverConflictoDniAlumno } from './services/alumnos.js';
import {
  getSemanaActual,
  getSemanaFromDate as getSemanaPortalDesdeDateCanon,
  canonicalizarSemana,
  semanasEquivalentes,
  compararSemanas,
  semanaDesdeAplica,
  semanaPortalAnterior,
  semanaPortalSiguiente,
  canonicalizarSemanasEnDb,
} from './week.js';
import { withCupoSlotLock, cupoQuedoExcedido } from './cupoLock.js';


const JWT_SECRET = process.env.JWT_SECRET || 'savia-pilates-secret-cambiar-en-produccion';

// Para notificaciones push al celular: generar claves con `npx web-push generate-vapid-keys`
// y configurar VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY en Railway (o .env).
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = (() => {
  const explicit = (process.env.VAPID_SUBJECT || '').toString().trim();
  if (explicit) return explicit;
  const host = (process.env.RAILWAY_PUBLIC_DOMAIN || process.env.RAILWAY_STATIC_URL || '').toString().trim();
  if (host) return `https://${host.replace(/^https?:\/\//, '')}`;
  return 'https://fitgest.app';
})();
const PUSH_AUDIENCE_ESTUDIO = 'estudio';
const PUSH_AUDIENCE_ALUMNO = 'alumno';
if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const DIAS_SEMANA_ES = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
console.log('PORT desde env:', process.env.PORT, '-> escuchando en', PORT);

const app = express();

app.use(cors());
app.use(express.json({ limit: '5mb' }));

// Evitar que el navegador cachee respuestas de la API (mismo dato en todos los dispositivos)
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  next();
});

// Asegurar tablas en background al arrancar (no bloquear cada request de la API)
app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  if (req.path === '/auth/login' && req.method === 'POST') return next();
  if (getDatabaseUrl()) {
    void ensureSchemaReady().catch((err) => console.error('[schema] background:', err?.message || err));
  }
  next();
});

// Auth: exigir JWT en todas las rutas excepto login, health, manifest PWA, registro público y portal alumno
const authSkip = [
  '/health',
  '/auth/login',
  '/manifest.webmanifest',
  '/chatbot'
];

const isAuthSkip = (path) =>
  authSkip.some((p) => path === p || path.startsWith(p + '/') || path.startsWith(p + '?'));

app.use('/api', (req, res, next) => {
  // Manifest PWA: siempre público (path puede venir con query en algunos proxies)
  if (req.path === '/manifest.webmanifest' || req.path.startsWith('/manifest.webmanifest')) {
    return next();
  }
  if (isAuthSkip(req.path)) return next();
  if (req.path.startsWith('/public/')) return next();
  if (req.path.startsWith('/alumno-portal')) return next();
  if (req.path === '/registro-link' && req.method === 'POST' && !req.path.includes('/agregar')) return next();
  if (req.path === '/actividades' && req.method === 'GET' && !req.headers.authorization) return next();

  authMiddleware(req, res, () => {
    if (req.path.startsWith('/admin')) return requireAdmin(req, res, next);
    requireSucursal(req, res, next);
  });
});

/** Promesa única de initSchema; si falla se limpia para poder reintentar en el próximo request */
let schemaInitPromise = null;

function getDatabaseUrl() {
  return (
    process.env.DATABASE_URL ||
    process.env.DATABASE_PUBLIC_URL ||
    process.env.POSTGRES_URL ||
    process.env.POSTGRES_CONNECTION_STRING
  );
}

function isDbConnectionError(err) {
  const code = err?.code || '';
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === '57P01' ||
    code === '53300' ||
    msg.includes('connection terminated') ||
    msg.includes('econnreset') ||
    msg.includes('socket hang up')
  );
}


/** Reintenta consultas cuando la conexión a Postgres se corta (común en Railway / red móvil). */
async function queryWithRetry(_db, text, params, opts = {}) {
  const retries = opts.retries ?? 2;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const activeDb = await getPool();
    if (!activeDb) throw new Error('Base de datos no configurada');
    try {
      let timer;
      const queryPromise = activeDb.query(text, params);
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error('Timeout conectando con la base de datos'), { code: 'ETIMEDOUT' })),
          timeoutMs
        );
      });
      try {
        return await Promise.race([queryPromise, timeoutPromise]);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      lastErr = err;
      if (attempt < retries && isDbConnectionError(err)) {
        console.warn(`[DB] Reintento ${attempt + 1}/${retries} tras`, err?.code || err?.message);
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function mapDbErrorForClient(err) {
  const msg = String(err?.message || err || '');
  if (/pool after calling end/i.test(msg)) {
    return 'La conexión con la base de datos se interrumpió. Intentá de nuevo en unos segundos.';
  }
  if (isDbConnectionError(err)) {
    return 'No se pudo conectar con la base de datos. Revisá tu internet e intentá de nuevo en unos segundos.';
  }
  if (/ECONNRESET|ETIMEDOUT|socket hang up|timeout conectando/i.test(msg)) {
    return 'La conexión con el servidor se interrumpió. Intentá de nuevo.';
  }
  return msg || 'Error del servidor';
}

function ensureSchemaReady() {
  if (!schemaInitPromise) {
    schemaInitPromise = initSchema().catch((err) => {
      schemaInitPromise = null;
      throw err;
    });
  }
  return schemaInitPromise;
}

async function migrateAlumnosDniPorSucursal(db) {
  try {
    await db.query('ALTER TABLE alumnos DROP CONSTRAINT IF EXISTS alumnos_dni_key');
    await db.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_alumnos_sucursal_dni_unique
      ON alumnos(sucursal_id, dni)
      WHERE sucursal_id IS NOT NULL
    `);
  } catch (e) {
    console.warn('Migración DNI por sucursal:', e.message);
  }
}

async function migrateNotificacionesTipoRestauro(db) {
  try {
    await db.query('ALTER TABLE notificaciones DROP CONSTRAINT IF EXISTS notificaciones_tipo_check');
    await db.query(
      `ALTER TABLE notificaciones ADD CONSTRAINT notificaciones_tipo_check CHECK (tipo IN ('inscribio', 'liberar', 'restauro', 'cumple', 'ficha'))`
    );
    await db.query('ALTER TABLE notificaciones ALTER COLUMN turno_id DROP NOT NULL');
  } catch (e) {
    console.warn('Migración notificaciones tipos/turno:', e.message);
  }
}

async function migrateAlumnosFechaNacimiento(db) {
  try {
    await db.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS fecha_nacimiento DATE');
    await db.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS ficha_salud JSONB');
    await db.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS ficha_salud_en TIMESTAMPTZ');
  } catch (e) {
    console.warn('Migración fecha_nacimiento:', e.message);
  }
}

const FICHA_ANTECEDENTES = new Set([
  'hipertension',
  'hipotension_ortostatica',
  'cardiacos_respiratorios',
  'diabetes',
  'osteoporosis',
  'columna',
  'lesiones',
  'vertigo',
  'embarazo',
  'otra',
  'ninguna',
]);
const FICHA_OBJETIVOS = new Set(['movilidad', 'fuerza', 'postura', 'core', 'flexibilidad', 'bienestar']);

function textoFicha(v, max = 800) {
  return String(v ?? '').trim().slice(0, max);
}

function siNoFicha(v) {
  return v === 'si' || v === 'no' ? v : '';
}

function normalizarFichaSalud(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let antecedentes = Array.isArray(raw.antecedentes)
    ? [...new Set(raw.antecedentes.map((id) => String(id)).filter((id) => FICHA_ANTECEDENTES.has(id)))]
    : [];
  if (antecedentes.includes('ninguna')) antecedentes = ['ninguna'];
  const objetivos = Array.isArray(raw.objetivos)
    ? [...new Set(raw.objetivos.map((id) => String(id)).filter((id) => FICHA_OBJETIVOS.has(id)))]
    : [];
  const fecha = textoFicha(raw.fecha, 10);
  const contactoViejo = textoFicha(raw.contactoEmergencia, 200);
  return {
    fecha: /^\d{4}-\d{2}-\d{2}$/.test(fecha) ? fecha : '',
    contactoNombre: textoFicha(raw.contactoNombre, 120) || contactoViejo,
    contactoTelefono: textoFicha(raw.contactoTelefono, 40),
    antecedentes,
    antecedentesDetalle: textoFicha(raw.antecedentesDetalle),
    dolorActual: siNoFicha(raw.dolorActual),
    dolorDetalle: textoFicha(raw.dolorDetalle),
    indicacionMedica: siNoFicha(raw.indicacionMedica),
    indicacionDetalle: textoFicha(raw.indicacionDetalle),
    medicacion: siNoFicha(raw.medicacion),
    medicacionDetalle: textoFicha(raw.medicacionDetalle),
    otraActividad: siNoFicha(raw.otraActividad),
    otraActividadDetalle: textoFicha(raw.otraActividadDetalle),
    objetivos,
    otraInformacion: textoFicha(raw.otraInformacion, 1200),
    aceptaDeclaracion: raw.aceptaDeclaracion === true,
  };
}

function faltantesFichaSalud(f) {
  if (!f) return ['La ficha está vacía.'];
  const faltan = [];
  if (!f.contactoNombre) faltan.push('Completá el nombre del contacto de emergencia.');
  if (!f.contactoTelefono) faltan.push('Completá el teléfono del contacto de emergencia.');
  if (!f.antecedentes.length) faltan.push('Marcá al menos un antecedente, o "Ninguna".');
  if (f.antecedentes.includes('otra') && !f.antecedentesDetalle) faltan.push('Si marcaste "Otra condición", contá cuál es.');
  if (!f.dolorActual) faltan.push('Respondé si tenés dolor o molestias.');
  if (f.dolorActual === 'si' && !f.dolorDetalle) faltan.push('Contá en qué zona y con qué movimientos te molesta.');
  if (!f.indicacionMedica) faltan.push('Respondé si tenés indicación médica de evitar o adaptar algún ejercicio.');
  if (f.indicacionMedica === 'si' && !f.indicacionDetalle) faltan.push('Contá cuál es la indicación médica.');
  if (!f.medicacion) faltan.push('Respondé si tomás medicación relevante para la actividad física.');
  if (f.medicacion === 'si' && !f.medicacionDetalle) faltan.push('Contá cuál es la medicación.');
  if (!f.otraActividad) faltan.push('Respondé si realizás otra actividad física.');
  if (f.otraActividad === 'si' && !f.otraActividadDetalle) faltan.push('Contá cuál es la otra actividad.');
  if (!f.aceptaDeclaracion) faltan.push('Tenés que aceptar la declaración para guardar la ficha.');
  return faltan;
}

const ANTECEDENTE_CORTO = {
  hipertension: 'Hipertensión',
  hipotension_ortostatica: 'Hipotensión o mareos',
  cardiacos_respiratorios: 'Problema cardíaco o respiratorio',
  diabetes: 'Diabetes',
  osteoporosis: 'Osteoporosis',
  columna: 'Columna o hernia',
  lesiones: 'Lesión o cirugía',
  vertigo: 'Vértigo',
  embarazo: 'Embarazo o posparto',
  otra: 'Otra condición',
};

function textosAvisosFicha(f) {
  if (!f?.aceptaDeclaracion) return [];
  const out = [];
  for (const id of f.antecedentes || []) {
    if (id === 'ninguna') continue;
    const base = ANTECEDENTE_CORTO[id] || id;
    const extra = id === 'otra' && f.antecedentesDetalle ? `: ${f.antecedentesDetalle}` : '';
    out.push(`${base}${extra}`);
  }
  if (f.antecedentesDetalle && !f.antecedentes.includes('otra') && !f.antecedentes.includes('ninguna')) {
    out.push(f.antecedentesDetalle);
  }
  if (f.dolorActual === 'si') out.push(f.dolorDetalle ? `Dolor: ${f.dolorDetalle}` : 'Dolor o molestias');
  if (f.indicacionMedica === 'si') out.push(f.indicacionDetalle ? `Indicación médica: ${f.indicacionDetalle}` : 'Indicación médica');
  if (f.medicacion === 'si') out.push(f.medicacionDetalle ? `Medicación: ${f.medicacionDetalle}` : 'Toma medicación');
  if (f.otraInformacion) out.push(f.otraInformacion);
  return out;
}

function fichaSaludDesdeFila(r) {
  let raw = r?.ficha_salud;
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  const ficha = normalizarFichaSalud(raw);
  if (!ficha) return null;
  const en = r.ficha_salud_en;
  return { ...ficha, actualizadaEn: en?.toISOString?.() ?? (en ? String(en) : null) };
}

async function migrateTurnosBloquearRecuperar(db) {
  try {
    await db.query('ALTER TABLE turnos ADD COLUMN IF NOT EXISTS bloquear_recuperar BOOLEAN DEFAULT false');
  } catch (e) {
    console.warn('Migración bloquear_recuperar:', e.message);
  }
}

async function migrateHorasProfes(db) {
  try {
    await db.query("ALTER TABLE profesores ADD COLUMN IF NOT EXISTS tipo TEXT DEFAULT 'duena'");
    await db.query('ALTER TABLE profesores ADD COLUMN IF NOT EXISTS precio_hora NUMERIC(12,2) DEFAULT 0');
    await db.query(`
      CREATE TABLE IF NOT EXISTS profesor_clase_fecha (
        id TEXT PRIMARY KEY,
        sucursal_id TEXT NOT NULL REFERENCES sucursales(id) ON DELETE CASCADE,
        fecha DATE NOT NULL,
        hora TEXT NOT NULL,
        profesor_id TEXT REFERENCES profesores(id) ON DELETE CASCADE,
        sin_clase BOOLEAN DEFAULT false,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE (sucursal_id, fecha, hora)
      )
    `);
    await db.query('ALTER TABLE profesor_clase_fecha ADD COLUMN IF NOT EXISTS reemplaza_profesor_id TEXT REFERENCES profesores(id) ON DELETE SET NULL');
    await db.query('ALTER TABLE profesor_clase_fecha ADD COLUMN IF NOT EXISTS motivo TEXT');
    await db.query('ALTER TABLE profesor_clase_fecha ADD COLUMN IF NOT EXISTS planificado BOOLEAN DEFAULT false');
    await db.query(`
      CREATE TABLE IF NOT EXISTS profesor_pago_dia (
        id TEXT PRIMARY KEY,
        sucursal_id TEXT NOT NULL REFERENCES sucursales(id) ON DELETE CASCADE,
        profesor_id TEXT NOT NULL REFERENCES profesores(id) ON DELETE CASCADE,
        fecha DATE NOT NULL,
        pagado BOOLEAN DEFAULT true,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE (sucursal_id, profesor_id, fecha)
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS reparto_duenas_mes (
        sucursal_id TEXT NOT NULL REFERENCES sucursales(id) ON DELETE CASCADE,
        mes TEXT NOT NULL,
        total NUMERIC(14,2) DEFAULT 0,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        PRIMARY KEY (sucursal_id, mes)
      )
    `);
  } catch (e) {
    console.warn('Migración horas profes:', e.message);
  }
}

async function seedAdminAndSucursal(db) {
  const adminUser = (process.env.ADMIN_USER || 'adminF').trim();
  const adminPassword = process.env.ADMIN_PASSWORD || '2401';
  const { rows: adminRows } = await db.query('SELECT id FROM admin WHERE usuario = $1', [adminUser]);
  if (adminRows.length === 0) {
    const hash = await bcrypt.hash(adminPassword, 10);
    await db.query('INSERT INTO admin (id, usuario, clave_hash) VALUES ($1, $2, $3)', [crypto.randomUUID(), adminUser, hash]);
    console.log('Cuenta admin creada (usuario: ' + adminUser + ').');
  } else if (process.env.ADMIN_PASSWORD !== undefined && process.env.ADMIN_PASSWORD !== '') {
    const hash = await bcrypt.hash(adminPassword, 10);
    await db.query('UPDATE admin SET clave_hash = $1 WHERE usuario = $2', [hash, adminUser]);
    console.log('Contraseña admin actualizada (usuario: ' + adminUser + ').');
  }
  const { rows: sucRows } = await db.query('SELECT id FROM sucursales WHERE usuario = $1', ['Savia']);
  let saviaId = sucRows.length > 0 ? sucRows[0].id : null;
  if (sucRows.length === 0) {
    saviaId = crypto.randomUUID();
    const hash = await bcrypt.hash('2286', 10);
    await db.query(
      'INSERT INTO sucursales (id, nombre_lugar, usuario, clave_hash) VALUES ($1, $2, $3, $4)',
      [saviaId, 'Savia', 'Savia', hash]
    );
    console.log('Sucursal Savia creada (usuario: Savia, clave: 2286).');
  }
  if (saviaId) {
    for (const table of ['alumnos', 'actividades', 'gastos', 'profesores', 'turnos', 'registros_link']) {
      try {
        const r = await db.query(`UPDATE ${table} SET sucursal_id = $1 WHERE sucursal_id IS NULL`, [saviaId]);
        if (r.rowCount > 0) console.log(`Migrados ${r.rowCount} registros de ${table} a Savia.`);
      } catch (e) { /* columna puede no existir aún */ }
    }
  }
  // Alumnos inactivos no deben quedar en turnos (libera cupo; al reactivar se anotan de nuevo).
  try {
    const { rows: inactivos } = await db.query(
      `SELECT id, sucursal_id FROM alumnos WHERE activo = false`
    );
    for (const a of inactivos) {
      await db.query(
        `UPDATE turnos
            SET alumno_ids = array_remove(alumno_ids, $1)
          WHERE sucursal_id = $2
            AND $1 = ANY(alumno_ids)`,
        [a.id, a.sucursal_id]
      );
      await db.query(
        `DELETE FROM inscripciones_turno i
          USING turnos t
          WHERE i.turno_id = t.id
            AND t.sucursal_id = $2
            AND i.alumno_id = $1`,
        [a.id, a.sucursal_id]
      );
    }
  } catch (e) {
    console.warn('Limpieza de inactivos en turnos:', e.message);
  }
  await migrateAlumnosDniPorSucursal(db);
  await migrateNotificacionesTipoRestauro(db);
  await migrateAlumnosFechaNacimiento(db);
  await migrateTurnosBloquearRecuperar(db);
  await migrateHorasProfes(db);
  await migrateEventoCierre(db);
}

async function migrateEventoCierre(db) {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS evento_inscripciones (
        id TEXT PRIMARY KEY,
        sucursal_id TEXT NOT NULL REFERENCES sucursales(id) ON DELETE CASCADE,
        evento_id TEXT NOT NULL,
        alumno_id TEXT NOT NULL REFERENCES alumnos(id) ON DELETE CASCADE,
        sena_pagada BOOLEAN NOT NULL DEFAULT false,
        anotado_por TEXT NOT NULL DEFAULT 'alumno',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (sucursal_id, evento_id, alumno_id)
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS evento_ajustes (
        sucursal_id TEXT NOT NULL REFERENCES sucursales(id) ON DELETE CASCADE,
        evento_id TEXT NOT NULL,
        sena_link TEXT,
        PRIMARY KEY (sucursal_id, evento_id)
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS evento_invitados (
        id TEXT PRIMARY KEY,
        sucursal_id TEXT NOT NULL REFERENCES sucursales(id) ON DELETE CASCADE,
        evento_id TEXT NOT NULL,
        nombre TEXT NOT NULL,
        apellido TEXT NOT NULL,
        dni TEXT NOT NULL,
        sena_pagada BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (sucursal_id, evento_id, dni)
      )
    `);
    await db.query(
      'CREATE INDEX IF NOT EXISTS idx_evento_inscripciones_sucursal_evento ON evento_inscripciones(sucursal_id, evento_id)'
    );
    await db.query(
      'CREATE INDEX IF NOT EXISTS idx_evento_invitados_sucursal_evento ON evento_invitados(sucursal_id, evento_id)'
    );
    // Sin link de Mercado Pago: se paga por transferencia (alias).
    await db.query(
      `UPDATE evento_ajustes SET sena_link = NULL WHERE evento_id = $1`,
      ['savia-cierre-2026']
    );
  } catch (e) {
    console.warn('Migración evento cierre:', e.message);
  }
}

/** Evento Savia — clase de cierre en la playa. visibleSoloDnis vacío = todos los alumnos. */
const EVENTO_CIERRE = {
  id: 'savia-cierre-2026',
  titulo: 'Clase de cierre de fin de año',
  subtitulo: 'en la playa',
  descripcion: 'Clase de Pilates Mat para cerrar el año todos juntos + Desayuno compartido',
  eslogan: '¡Cerramos el año en movimiento y en buena compañía!',
  fecha: '2026-12-12',
  fechaLabel: 'Sábado 12/12',
  hora: '08:00',
  lugar: 'Playa Varese',
  senaMonto: 6000,
  imagenUrl: '/evento-cierre-2026.jpg',
  /** Transferencia (sin comisión de link de pago). */
  pagoAlias: 'savia.evento',
  pagoCvu: '0000003100087405537283',
  pagoNombre: 'Lucila Ailen Spada',
  /** Cierre de inscripciones (hora Argentina). */
  cierreInscripcionesAt: '2026-12-11T17:00:00-03:00',
  cierreInscripcionesLabel: 'Viernes 11/12 a las 17:00',
  /** Vacío = visible para todos los alumnos de Savia. */
  visibleSoloDnis: [],
};

function normalizarDniEvento(dni) {
  return String(dni || '').replace(/\D/g, '');
}

function alumnoVeEventoCierre(dni) {
  const solo = EVENTO_CIERRE.visibleSoloDnis || [];
  if (!solo.length) return true;
  return solo.includes(normalizarDniEvento(dni));
}

function eventoInscripcionesAbiertas() {
  const cierre = new Date(EVENTO_CIERRE.cierreInscripcionesAt).getTime();
  if (!Number.isFinite(cierre)) return true;
  return Date.now() < cierre;
}

function mensajeEventoInscripcionesCerradas() {
  return `Las anotaciones cerraron el ${EVENTO_CIERRE.cierreInscripcionesLabel}.`;
}

async function esSucursalSavia(db, sucursalId) {
  const { rows } = await db.query('SELECT nombre_lugar FROM sucursales WHERE id = $1', [sucursalId]);
  return /savia/i.test(rows[0]?.nombre_lugar || '');
}

async function senaLinkEvento(_db, _sucursalId) {
  // Ya no usamos link de Mercado Pago (comisión). Queda por transferencia.
  return '';
}

function payloadEventoPublico(_senaLink, inscripcion) {
  const abiertas = eventoInscripcionesAbiertas();
  return {
    id: EVENTO_CIERRE.id,
    titulo: EVENTO_CIERRE.titulo,
    subtitulo: EVENTO_CIERRE.subtitulo,
    descripcion: EVENTO_CIERRE.descripcion,
    eslogan: EVENTO_CIERRE.eslogan,
    fecha: EVENTO_CIERRE.fecha,
    fechaLabel: EVENTO_CIERRE.fechaLabel,
    hora: EVENTO_CIERRE.hora,
    lugar: EVENTO_CIERRE.lugar,
    senaMonto: EVENTO_CIERRE.senaMonto,
    senaLink: '',
    pagoAlias: EVENTO_CIERRE.pagoAlias,
    pagoCvu: EVENTO_CIERRE.pagoCvu,
    pagoNombre: EVENTO_CIERRE.pagoNombre,
    imagenUrl: EVENTO_CIERRE.imagenUrl,
    cierreInscripcionesAt: EVENTO_CIERRE.cierreInscripcionesAt,
    cierreInscripcionesLabel: EVENTO_CIERRE.cierreInscripcionesLabel,
    inscripcionesAbiertas: abiertas,
    anotado: !!inscripcion,
    senaPagada: !!inscripcion?.sena_pagada,
    inscripcionId: inscripcion?.id || null,
  };
}

async function initSchema() {
  const db = await getPool();
  if (!db) return;
  try {
    const { rows } = await queryWithRetry(
      db,
      "SELECT to_regclass('public.sucursales') AS reg",
      [],
      { retries: 1, timeoutMs: 8000 }
    );
    if (rows[0]?.reg) {
      console.log('Esquema ya existente; se omite schema.sql completo.');
      await seedAdminAndSucursal(db);
      await canonicalizarSemanasEnDb(db).catch((e) => console.warn('Canonicalizar semanas:', e.message));
      return;
    }
    const schemaPath = join(__dirname, 'schema.sql');
    const schema = readFileSync(schemaPath, 'utf8');
    await queryWithRetry(db, schema, [], { retries: 0, timeoutMs: 120_000 });
    await seedAdminAndSucursal(db);
    await canonicalizarSemanasEnDb(db).catch((e) => console.warn('Canonicalizar semanas:', e.message));
    console.log('Esquema de base de datos listo.');
  } catch (err) {
    console.error('Error al inicializar esquema:', err.message);
    throw err;
  }
}

function normalizarHora(hora) {
  if (!hora || !String(hora).trim()) return '12:00';
  const m = String(hora).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return '12:00';
  const h = Math.min(23, Math.max(0, parseInt(m[1], 10)));
  const min = Math.min(59, Math.max(0, parseInt(m[2], 10)));
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function formatDateOnly(value) {
  if (!value) return '';
  return value?.toISOString?.()?.slice(0, 10) ?? String(value).slice(0, 10);
}

const ARGENTINA_UTC_OFFSET_HOURS = 3;

function combinarFechaHoraISO(fecha, hora) {
  const fd = String(fecha).slice(0, 10);
  const hhmm = normalizarHora(hora);
  return new Date(`${fd}T${hhmm}:00-03:00`).toISOString();
}

function instanteDesdeFechaHora(fecha, hora) {
  const fd = String(fecha).slice(0, 10);
  const hhmm = normalizarHora(hora);
  return new Date(`${fd}T${hhmm}:00-03:00`).getTime();
}

function fechaLocalYMD(date) {
  const shifted = new Date(new Date(date).getTime() - ARGENTINA_UTC_OFFSET_HOURS * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

function instanteMovimientoParaPeriodoCaja(mov) {
  const base = instanteDesdeFechaHora(mov.fecha, mov.hora);
  if (normalizarHora(mov.hora) !== '12:00') return base;
  const created = new Date(mov.createdAt);
  if (!Number.isFinite(created.getTime())) return base;
  if (String(mov.fecha).slice(0, 10) !== fechaLocalYMD(created)) return base;
  return Math.max(base, created.getTime());
}

function instanteCierre(cierre) {
  if (cierre.cerradoEn) return new Date(cierre.cerradoEn).getTime();
  return instanteDesdeFechaHora(cierre.fechaCierre, '12:00');
}

function normalizarDescripcionPago(descripcion) {
  const raw = String(descripcion || '').trim();
  if (!raw) return undefined;

  const dashIdx = raw.indexOf(' - [');
  if (dashIdx <= 0) return raw;

  const prefix = raw.slice(0, dashIdx).trim();
  const jsonPart = raw.slice(dashIdx + 3).trim();
  if (!jsonPart.startsWith('[')) return raw;

  try {
    const items = JSON.parse(jsonPart);
    if (!Array.isArray(items) || items.length === 0) return prefix || raw;
    const detalle = items
      .map((it) => {
        if (!it || typeof it !== 'object') return null;
        const nombreBase = String(it.nombre || '').trim();
        const nombre = nombreBase
          ? nombreBase
              .replace(/alquiler\s*\/\s*locaci[oó]n/gi, 'Alquiler x día')
              .replace(/\s+/g, ' ')
          : 'Concepto';
        const fecha = String(it.fecha || '').trim();
        return fecha ? `${nombre} (${fecha})` : nombre;
      })
      .filter(Boolean);
    if (!detalle.length) return prefix || raw;
    return prefix ? `${prefix} - ${detalle.join(' | ')}` : detalle.join(' | ');
  } catch {
    return raw;
  }
}

function mapPagoRow(r) {
  return {
    id: r.id,
    alumnoId: r.alumno_id ?? null,
    monto: Number(r.monto),
    metodoPago: r.metodo_pago,
    fecha: formatDateOnly(r.fecha),
    hora: r.hora || undefined,
    createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    descripcion: normalizarDescripcionPago(r.descripcion),
  };
}

function mapGastoRow(r) {
  return {
    id: r.id,
    descripcion: r.descripcion,
    monto: Number(r.monto),
    metodoPago: r.metodo_pago,
    fecha: formatDateOnly(r.fecha),
    hora: r.hora || undefined,
    createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    ...(r.profesor_id ? { profesorId: r.profesor_id } : {}),
    ...(r.contabilizar_en_fecha ? { contabilizarEnFecha: formatDateOnly(r.contabilizar_en_fecha) } : {}),
  };
}

function mapCierreCajaRow(r) {
  return {
    id: r.id,
    descripcion: r.descripcion,
    fechaCierre: formatDateOnly(r.fecha_cierre),
    cerradoEn: r.cerrado_en?.toISOString?.() ?? r.cerrado_en ?? undefined,
    montoRetirado: Number(r.monto_retirado ?? 0),
    saldoAntesRetiro: r.saldo_antes_retiro != null ? Number(r.saldo_antes_retiro) : undefined,
    saldoDespuesRetiro: r.saldo_despues_retiro != null ? Number(r.saldo_despues_retiro) : undefined,
    fechaDesde: r.fecha_desde ? formatDateOnly(r.fecha_desde) : undefined,
    fechaHasta: r.fecha_hasta ? formatDateOnly(r.fecha_hasta) : undefined,
    ingresosEfectivo: r.ingresos_efectivo != null ? Number(r.ingresos_efectivo) : undefined,
    ingresosTransferencia: r.ingresos_transferencia != null ? Number(r.ingresos_transferencia) : undefined,
    gastosEfectivo: r.gastos_efectivo != null ? Number(r.gastos_efectivo) : undefined,
    gastosTransferencia: r.gastos_transferencia != null ? Number(r.gastos_transferencia) : undefined,
    totalIngresos: r.total_ingresos != null ? Number(r.total_ingresos) : undefined,
    totalGastos: r.total_gastos != null ? Number(r.total_gastos) : undefined,
    neto: r.neto != null ? Number(r.neto) : undefined,
    movimientosCount: r.movimientos_count != null ? Number(r.movimientos_count) : undefined,
    createdAt: r.created_at?.toISOString?.() ?? r.created_at,
  };
}

function buildCierreCajaServer({ descripcion, fechaCierre, horaCierre, montoRetirado, pagos, gastos, cierresExistentes }) {
  const cerradoEn = combinarFechaHoraISO(fechaCierre, horaCierre);
  const cerradoMs = new Date(cerradoEn).getTime();

  const totalIngresosHistorico = pagos.reduce((s, p) => s + p.monto, 0);
  const totalGastosHistorico = gastos.reduce((s, g) => s + g.monto, 0);
  const totalRetirosPrevios = cierresExistentes.reduce((s, c) => s + (c.montoRetirado ?? 0), 0);
  const saldoAntesRetiro = totalIngresosHistorico - totalGastosHistorico - totalRetirosPrevios;
  const saldoDespuesRetiro = saldoAntesRetiro - montoRetirado;

  const ultimoCierre = [...cierresExistentes].sort((a, b) => instanteCierre(b) - instanteCierre(a))[0] || null;
  const prevInstant = ultimoCierre ? instanteCierre(ultimoCierre) : null;

  const pagosSesion = pagos.filter((p) => {
    const t = instanteMovimientoParaPeriodoCaja(p);
    if (prevInstant != null && t <= prevInstant) return false;
    return t <= cerradoMs;
  });
  const gastosSesion = gastos.filter((g) => {
    if (g.profesorId) return false;
    const t = instanteMovimientoParaPeriodoCaja(g);
    if (prevInstant != null && t <= prevInstant) return false;
    return t <= cerradoMs;
  });

  let ingresosEfectivo = 0;
  let ingresosTransferencia = 0;
  let gastosEfectivo = 0;
  let gastosTransferencia = 0;

  for (const pago of pagosSesion) {
    if (pago.metodoPago === 'efectivo') ingresosEfectivo += pago.monto;
    else ingresosTransferencia += pago.monto;
  }
  for (const gasto of gastosSesion) {
    if (gasto.metodoPago === 'efectivo') gastosEfectivo += gasto.monto;
    else gastosTransferencia += gasto.monto;
  }

  const totalIngresos = ingresosEfectivo + ingresosTransferencia;
  const totalGastos = gastosEfectivo + gastosTransferencia;

  return {
    id: crypto.randomUUID(),
    descripcion: descripcion.trim(),
    fechaCierre,
    cerradoEn,
    montoRetirado,
    saldoAntesRetiro,
    saldoDespuesRetiro,
    fechaDesde: fechaCierre,
    fechaHasta: fechaCierre,
    ingresosEfectivo,
    ingresosTransferencia,
    gastosEfectivo,
    gastosTransferencia,
    totalIngresos,
    totalGastos,
    neto: totalIngresos - totalGastos,
    movimientosCount: pagosSesion.length + gastosSesion.length,
    createdAt: new Date().toISOString(),
  };
}

function authMiddleware(req, res, next) {
  const auth = req.headers.authorization;

  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  try {
    const token = auth.slice(7);
    const payload = jwt.verify(token, JWT_SECRET);

    req.user = payload;

    next();
  } catch {
    return res.status(401).json({ error: 'Sesión inválida' });
  }
}

function requireSucursal(req, res, next) {
  if (req.user?.role !== 'sucursal' || !req.user?.sucursalId) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
  next();
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Acceso admin requerido' });
  next();
}

const FINANZAS_JWT_TYPE = 'finanzas';

function finanzasTokenFromRequest(req) {
  const raw = req.headers['x-finanzas-token'];
  if (raw == null) return null;
  const s = String(raw).trim();
  return s || null;
}

function parseFinanzasSucursalToken(req, sucursalId) {
  const tok = finanzasTokenFromRequest(req);
  if (!tok) return null;
  try {
    const p = jwt.verify(tok, JWT_SECRET);
    if (p.type !== FINANZAS_JWT_TYPE || p.sucursalId !== sucursalId) return null;
    return p;
  } catch {
    return null;
  }
}

function finanzasDesbloqueada(req, sucursalId, pinHash) {
  if (!pinHash) return true;
  return !!parseFinanzasSucursalToken(req, sucursalId);
}

async function sucursalFinanzasRow(db, sucursalId) {
  const { rows } = await db.query(
    'SELECT finanzas_pin_hash, finanzas_auto_bloqueo_minutos FROM sucursales WHERE id = $1',
    [sucursalId]
  );
  if (rows.length === 0) return { pinHash: null, autoMin: 15 };
  const r = rows[0];
  const autoRaw = r.finanzas_auto_bloqueo_minutos;
  const autoMin = Math.max(1, Math.min(480, Number(autoRaw == null ? 15 : autoRaw) || 15));
  return { pinHash: r.finanzas_pin_hash || null, autoMin };
}

function clampFinanzasAutoMinutos(n) {
  return Math.max(1, Math.min(480, Number(n) || 15));
}

// --- Alumnos (por sucursal) ---
// "clases este mes" = cantidad de asistencias con estado 'asistio' en el mes actual (desde el calendario)
app.get('/api/alumnos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const includeInactive = ['1', 'true', 'yes'].includes(String(req.query.includeInactive || '').toLowerCase());
    const { rows } = await db.query(
      `SELECT a.*,
        COALESCE((
          SELECT COUNT(*)::int FROM (
            SELECT 1 FROM asistencias asi
            JOIN turnos t ON asi.turno_id = t.id AND t.sucursal_id = a.sucursal_id
            WHERE asi.alumno_id = a.id AND asi.estado = 'asistio'
              AND asi.created_at >= date_trunc('month', CURRENT_DATE)
              AND asi.created_at < date_trunc('month', CURRENT_DATE) + interval '1 month'
            GROUP BY asi.turno_id, asi.semana
          ) u
        ), 0) AS clases_este_mes,
        EXISTS (SELECT 1 FROM pagos p WHERE p.alumno_id = a.id) AS tiene_pago_registrado
       FROM alumnos a
       WHERE a.sucursal_id = $1
         AND ($2::boolean OR a.activo IS DISTINCT FROM false)
       ORDER BY a.created_at DESC`,
      [sid, includeInactive]
    );
    const data = rows.map((r) => ({
      id: r.id,
      nombre: r.nombre,
      apellido: r.apellido,
      dni: r.dni,
      telefono: r.telefono,
      email: r.email,
      fechaVencimientoCuota: r.fecha_vencimiento_cuota ? r.fecha_vencimiento_cuota.toISOString().slice(0, 10) : '',
      fechaNacimiento: r.fecha_nacimiento ? r.fecha_nacimiento.toISOString().slice(0, 10) : '',
      actividadId: r.actividad_id,
      clasesAsistidas: r.clases_este_mes ?? 0,
      clasesParaRecuperar: Number(r.clases_para_recuperar ?? 0),
      actividadArrastreSaldo: Math.max(0, Number(r.actividad_arrastre_saldo ?? 0)),
      descripcion: r.descripcion ?? '',
      linkToken: r.link_token ?? '',
      activo: r.activo !== false,
      aPrueba: r.a_prueba === true,
      tienePagosHistorial: r.tiene_pago_registrado === true,
      fichaSalud: fichaSaludDesdeFila(r),
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    }));
    res.json(data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/alumnos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const b = req.body;
    const dniNorm = normalizarDni(b.dni);
    if (!dniNorm || dniNorm.length < 6) {
      return res.status(400).json({ error: 'El DNI debe tener al menos 6 dígitos.' });
    }
    const conflicto = await resolverConflictoDniAlumno(db, { sucursalId: sid, dniNorm, excludeId: null });
    if (conflicto) {
      const quien = `${conflicto.nombre || ''} ${conflicto.apellido || ''}`.trim();
      return res.status(409).json({
        error: quien
          ? `Ya existe un alumno activo con este DNI en esta sucursal: ${quien}.`
          : 'Ya existe un alumno con este DNI en esta sucursal.',
      });
    }
    await db.query(
      `INSERT INTO alumnos (id, sucursal_id, nombre, apellido, dni, telefono, email, fecha_vencimiento_cuota, fecha_nacimiento, actividad_id, a_prueba, clases_asistidas, clases_para_recuperar, descripcion, activo, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        b.id,
        sid,
        b.nombre,
        b.apellido,
        dniNorm,
        b.telefono,
        b.email,
        b.fechaVencimientoCuota || null,
        b.fechaNacimiento || null,
        b.actividadId || null,
        b.aPrueba === true,
        b.clasesAsistidas ?? 0,
        b.clasesParaRecuperar ?? 0,
        b.descripcion ?? null,
        b.activo !== false,
        b.createdAt || new Date().toISOString(),
      ]
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    if (e.code === '23505' && (e.constraint === 'alumnos_dni_key' || e.constraint === 'alumnos_sucursal_id_dni_key')) {
      return res.status(409).json({ error: 'Ya existe un alumno con este DNI en esta sucursal.' });
    }
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/alumnos/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const alumnoId = req.params.id;
    const b = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    if (b.nombre !== undefined) { updates.push(`nombre = $${i++}`); values.push(b.nombre); }
    if (b.apellido !== undefined) { updates.push(`apellido = $${i++}`); values.push(b.apellido); }
    if (b.dni !== undefined) {
      const dniNorm = normalizarDni(b.dni);
      if (!dniNorm || dniNorm.length < 6) {
        return res.status(400).json({ error: 'El DNI debe tener al menos 6 dígitos.' });
      }
      const { rows: actuales } = await db.query(
        'SELECT dni FROM alumnos WHERE id = $1 AND sucursal_id = $2 LIMIT 1',
        [alumnoId, sid]
      );
      const dniActualNorm = normalizarDni(actuales[0]?.dni);
      const esCorreccionFormato = dniActualNorm === dniNorm;
      const conflicto = await resolverConflictoDniAlumno(db, {
        sucursalId: sid,
        dniNorm,
        excludeId: alumnoId,
        soloDniCanonico: esCorreccionFormato,
      });
      if (conflicto) {
        const quien = `${conflicto.nombre || ''} ${conflicto.apellido || ''}`.trim();
        return res.status(409).json({
          error: quien
            ? `Ya existe un alumno activo con este DNI en esta sucursal: ${quien}.`
            : 'Ya existe un alumno con este DNI en esta sucursal.',
        });
      }
      updates.push(`dni = $${i++}`);
      values.push(dniNorm);
    }
    if (b.telefono !== undefined) { updates.push(`telefono = $${i++}`); values.push(b.telefono); }
    if (b.email !== undefined) { updates.push(`email = $${i++}`); values.push(b.email); }
    if (b.fechaVencimientoCuota !== undefined) { updates.push(`fecha_vencimiento_cuota = $${i++}`); values.push(b.fechaVencimientoCuota || null); }
    if (b.fechaNacimiento !== undefined) { updates.push(`fecha_nacimiento = $${i++}`); values.push(b.fechaNacimiento || null); }
    if (b.actividadId !== undefined) { updates.push(`actividad_id = $${i++}`); values.push(b.actividadId || null); }
    if (b.aPrueba !== undefined) { updates.push(`a_prueba = $${i++}`); values.push(!!b.aPrueba); }
    if (b.clasesAsistidas !== undefined) { updates.push(`clases_asistidas = $${i++}`); values.push(b.clasesAsistidas); }
    if (b.clasesParaRecuperar !== undefined) { updates.push(`clases_para_recuperar = $${i++}`); values.push(Math.max(0, Number(b.clasesParaRecuperar) || 0)); }
    if (b.descripcion !== undefined) { updates.push(`descripcion = $${i++}`); values.push(b.descripcion || null); }
    if (b.fichaSalud !== undefined) {
      const normalizada = normalizarFichaSalud(b.fichaSalud);
      const faltan = faltantesFichaSalud(normalizada);
      if (faltan.length > 0) return res.status(400).json({ error: faltan[0] });
      updates.push(`ficha_salud = $${i++}::jsonb`);
      values.push(JSON.stringify(normalizada));
      updates.push('ficha_salud_en = NOW()');
    }
    if (b.linkToken !== undefined) { updates.push(`link_token = $${i++}`); values.push(b.linkToken || null); }
    if (b.activo !== undefined) { updates.push(`activo = $${i++}`); values.push(!!b.activo); }
    if (updates.length === 0) return res.status(400).json({ error: 'Nada que actualizar' });
    values.push(alumnoId, sid);
    const { rowCount } = await db.query(
      `UPDATE alumnos SET ${updates.join(', ')} WHERE id = $${i} AND sucursal_id = $${i + 1}`,
      values
    );
    if (!rowCount) return res.status(404).json({ error: 'Alumno no encontrado' });
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23505' && (e.constraint === 'alumnos_dni_key' || e.constraint === 'alumnos_sucursal_id_dni_key')) {
      return res.status(409).json({ error: 'Ya existe un alumno con este DNI en esta sucursal.' });
    }
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/alumnos/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const alumnoId = req.params.id;
    const { rows: alumnoRows } = await db.query(
      'SELECT id FROM alumnos WHERE id = $1 AND sucursal_id = $2 LIMIT 1',
      [alumnoId, sid]
    );
    if (alumnoRows.length === 0) return res.status(404).json({ error: 'Alumno no encontrado' });

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // Soft-delete + liberar cupos: al reactivar hay que anotarlo de nuevo.
      await client.query('UPDATE alumnos SET activo = false WHERE id = $1 AND sucursal_id = $2', [alumnoId, sid]);
      await client.query(
        `UPDATE turnos
            SET alumno_ids = array_remove(alumno_ids, $1)
          WHERE sucursal_id = $2
            AND $1 = ANY(alumno_ids)`,
        [alumnoId, sid]
      );
      await client.query(
        `DELETE FROM inscripciones_turno i
          USING turnos t
          WHERE i.turno_id = t.id
            AND t.sucursal_id = $2
            AND i.alumno_id = $1`,
        [alumnoId, sid]
      );
      await client.query(
        `DELETE FROM liberaciones_semana l
          USING turnos t
          WHERE l.turno_id = t.id
            AND t.sucursal_id = $2
            AND l.alumno_id = $1`,
        [alumnoId, sid]
      );
      await client.query(
        `DELETE FROM recuperaciones r
          USING turnos t
          WHERE r.turno_id = t.id
            AND t.sucursal_id = $2
            AND r.alumno_id = $1`,
        [alumnoId, sid]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Historial de asistencias de un alumno (solo las marcadas como "asistió")
app.get('/api/alumnos/:id/asistencias', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const alumnoId = req.params.id;
    const { rows: alumnoRows } = await db.query('SELECT id FROM alumnos WHERE id = $1 AND sucursal_id = $2', [alumnoId, sid]);
    if (alumnoRows.length === 0) return res.status(404).json({ error: 'Alumno no encontrado' });
    const { rows } = await db.query(
      `SELECT asi.id, asi.turno_id, asi.semana, asi.estado, asi.created_at,
        t.dia_semana, t.hora, t.titulo
       FROM asistencias asi
       JOIN turnos t ON asi.turno_id = t.id AND t.sucursal_id = $1
       WHERE asi.alumno_id = $2 AND asi.estado IN ('asistio', 'no_asistio')
       ORDER BY asi.created_at DESC
       LIMIT 200`,
      [sid, alumnoId]
    );
    res.json(rows.map((r) => {
      const fecha = getFechaFromSemanaYDia(r.semana, r.dia_semana);
      return {
        id: r.id,
        turnoId: r.turno_id,
        semana: r.semana,
        diaSemana: r.dia_semana,
        hora: r.hora,
        titulo: r.titulo || 'Clase',
        fecha,
        estado: r.estado,
        createdAt: r.created_at?.toISOString?.() ?? r.created_at,
      };
    }));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/alumnos/findByDni', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { rows } = await db.query(
      `SELECT a.*,
        COALESCE((
          SELECT COUNT(*)::int FROM (
            SELECT 1 FROM asistencias asi
            JOIN turnos t ON asi.turno_id = t.id AND t.sucursal_id = a.sucursal_id
            WHERE asi.alumno_id = a.id AND asi.estado = 'asistio'
              AND asi.created_at >= date_trunc('month', CURRENT_DATE)
              AND asi.created_at < date_trunc('month', CURRENT_DATE) + interval '1 month'
            GROUP BY asi.turno_id, asi.semana
          ) u
        ), 0) AS clases_este_mes
       FROM alumnos a WHERE a.dni = $1 AND a.sucursal_id = $2 AND a.activo IS DISTINCT FROM false`,
      [req.query.dni, sid]
    );
    if (rows.length === 0) return res.json(null);
    const r = rows[0];
    res.json({
      id: r.id,
      nombre: r.nombre,
      apellido: r.apellido,
      dni: r.dni,
      telefono: r.telefono,
      email: r.email,
      fechaVencimientoCuota: r.fecha_vencimiento_cuota ? r.fecha_vencimiento_cuota.toISOString().slice(0, 10) : '',
      fechaNacimiento: r.fecha_nacimiento ? r.fecha_nacimiento.toISOString().slice(0, 10) : '',
      actividadId: r.actividad_id,
      clasesAsistidas: r.clases_este_mes ?? 0,
      descripcion: r.descripcion ?? '',
      activo: r.activo !== false,
      aPrueba: r.a_prueba === true,
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Registros por link público (formulario IG, sin login) ---
app.post('/api/registro-link', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body;
    const id = crypto.randomUUID();
    const sucursalId = req.user?.sucursalId || b.sucursalId || null;
    await db.query(
      `INSERT INTO registros_link (id, sucursal_id, nombre, apellido, dni, telefono, email, actividad_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        sucursalId,
        (b.nombre || '').trim(),
        (b.apellido || '').trim(),
        (b.dni || '').trim(),
        (b.telefono || '').trim(),
        (b.email || '').trim(),
        b.actividadId || null,
      ]
    );
    res.status(201).json({ ok: true, id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/registro-link', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { rows } = await db.query('SELECT * FROM registros_link WHERE sucursal_id = $1 ORDER BY created_at DESC', [req.user.sucursalId]);
    res.json(rows.map((r) => ({
      id: r.id,
      nombre: r.nombre,
      apellido: r.apellido,
      dni: r.dni,
      telefono: r.telefono,
      email: r.email,
      actividadId: r.actividad_id ?? '',
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/registro-link/:id/agregar', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { id } = req.params;
    const { rows } = await db.query('SELECT * FROM registros_link WHERE id = $1 AND sucursal_id = $2', [id, req.user.sucursalId]);
    if (rows.length === 0) return res.status(404).json({ error: 'Registro no encontrado' });
    const r = rows[0];
    const alumnoId = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.query(
      `INSERT INTO alumnos (id, nombre, apellido, dni, telefono, email, fecha_vencimiento_cuota, actividad_id, clases_asistidas, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, 0, $8)`,
      [alumnoId, r.nombre, r.apellido, r.dni, r.telefono, r.email, r.actividad_id, now]
    );
    await db.query('DELETE FROM registros_link WHERE id = $1', [id]);
    res.json({ ok: true, alumnoId });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/registro-link/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    await db.query('DELETE FROM registros_link WHERE id = $1 AND sucursal_id = $2', [req.params.id, req.user.sucursalId]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Actividades (por sucursal; GET puede ser público con ?sucursalId= para el formulario de registro) ---
app.get('/api/actividades', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId || req.query.sucursalId || null;
    if (!sid) return res.json([]);
    const { rows } = await db.query('SELECT * FROM actividades WHERE sucursal_id = $1 ORDER BY created_at DESC', [sid]);
    res.json(rows.map((r) => ({ id: r.id, nombre: r.nombre, precio: Number(r.precio), clasesPorSemana: r.clases_por_semana == null ? null : Number(r.clases_por_semana), createdAt: r.created_at?.toISOString?.() ?? r.created_at })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/actividades/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { rows } = await db.query('SELECT * FROM actividades WHERE id = $1 AND sucursal_id = $2', [req.params.id, req.user.sucursalId]);
    if (rows.length === 0) return res.status(404).json(null);
    const r = rows[0];
    res.json({ id: r.id, nombre: r.nombre, precio: Number(r.precio), clasesPorSemana: r.clases_por_semana == null ? null : Number(r.clases_por_semana), createdAt: r.created_at?.toISOString?.() ?? r.created_at });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/actividades', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Debés iniciar sesión como sucursal para crear actividades' });
    const b = req.body;
    const id = b.id || crypto.randomUUID();
    await db.query(
      'INSERT INTO actividades (id, sucursal_id, nombre, precio, clases_por_semana, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, sid, (b.nombre || '').trim(), Number(b.precio) || 0, b.clasesPorSemana == null || b.clasesPorSemana === '' ? null : Math.max(1, Number(b.clasesPorSemana) || 1), b.createdAt || new Date().toISOString()]
    );
    res.status(201).json({ ok: true, id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/actividades/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    if (b.nombre !== undefined) { updates.push(`nombre = $${i++}`); values.push(b.nombre); }
    if (b.precio !== undefined) { updates.push(`precio = $${i++}`); values.push(b.precio); }
    if (b.clasesPorSemana !== undefined) { updates.push(`clases_por_semana = $${i++}`); values.push(b.clasesPorSemana == null || b.clasesPorSemana === '' ? null : Math.max(1, Number(b.clasesPorSemana) || 1)); }
    if (updates.length === 0) return res.status(400).json({ error: 'Nada que actualizar' });
    values.push(req.params.id, req.user.sucursalId);
    await db.query(`UPDATE actividades SET ${updates.join(', ')} WHERE id = $${i} AND sucursal_id = $${i + 1}`, values);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/actividades/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    await db.query('DELETE FROM actividades WHERE id = $1 AND sucursal_id = $2', [req.params.id, req.user.sucursalId]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Pagos ---
app.get('/api/pagos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    const full = finanzasDesbloqueada(req, sid, pinHash);
    let rows;
    if (full || !pinHash) {
      const q = await db.query(
        `SELECT p.* FROM pagos p
         LEFT JOIN alumnos a ON p.alumno_id = a.id
         WHERE a.sucursal_id = $1 OR (p.alumno_id IS NULL AND p.sucursal_id = $1)
         ORDER BY p.created_at DESC`,
        [sid]
      );
      rows = q.rows;
    } else {
      res.set('X-Finanzas-Restringido', '1');
      const q = await db.query(
        `SELECT p.* FROM pagos p
         LEFT JOIN alumnos a ON p.alumno_id = a.id
         WHERE (a.sucursal_id = $1 OR (p.alumno_id IS NULL AND p.sucursal_id = $1))
           AND p.fecha = (timezone('America/Argentina/Buenos_Aires', now()))::date
         ORDER BY p.created_at DESC`,
        [sid]
      );
      rows = q.rows;
    }
    res.json(rows.map(mapPagoRow));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/pagos/by-alumno/:alumnoId', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { rows } = await db.query(
      'SELECT p.* FROM pagos p JOIN alumnos a ON p.alumno_id = a.id WHERE p.alumno_id = $1 AND a.sucursal_id = $2 ORDER BY p.created_at DESC',
      [req.params.alumnoId, sid]
    );
    res.json(rows.map(mapPagoRow));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/pagos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body;
    const sucursalId = b.alumnoId ? null : req.user.sucursalId;
    await db.query(
      'INSERT INTO pagos (id, alumno_id, monto, metodo_pago, fecha, created_at, descripcion, sucursal_id, hora) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [b.id, b.alumnoId || null, b.monto, b.metodoPago, b.fecha, b.createdAt || new Date().toISOString(), b.descripcion || null, sucursalId, b.hora || null]
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/pagos/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    if (pinHash && !finanzasDesbloqueada(req, sid, pinHash)) {
      return res.status(403).json({ error: 'Desbloqueá finanzas con el PIN para eliminar pagos' });
    }
    const { id } = req.params;
    const { rowCount } = await db.query(
      `DELETE FROM pagos WHERE id = $1 AND (
        alumno_id IN (SELECT id FROM alumnos WHERE sucursal_id = $2) OR
        (alumno_id IS NULL AND sucursal_id = $2)
      )`,
      [id, sid]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Pago no encontrado' });
    res.status(200).json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Gastos ---
app.get('/api/gastos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    const full = finanzasDesbloqueada(req, sid, pinHash);
    if (!full && pinHash) {
      res.set('X-Finanzas-Restringido', '1');
      return res.json([]);
    }
    const { rows } = await db.query('SELECT * FROM gastos WHERE sucursal_id = $1 ORDER BY created_at DESC', [sid]);
    res.json(rows.map(mapGastoRow));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/gastos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    if (pinHash && !finanzasDesbloqueada(req, sid, pinHash)) {
      return res.status(403).json({ error: 'Desbloqueá finanzas con el PIN para registrar gastos' });
    }
    const b = req.body;
    await db.query(
      'INSERT INTO gastos (id, sucursal_id, descripcion, monto, metodo_pago, fecha, created_at, hora, profesor_id, contabilizar_en_fecha) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [b.id, sid, b.descripcion, b.monto, b.metodoPago, b.fecha, b.createdAt || new Date().toISOString(), b.hora || null, b.profesorId || null, b.contabilizarEnFecha || null]
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/gastos/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    if (pinHash && !finanzasDesbloqueada(req, sid, pinHash)) {
      return res.status(403).json({ error: 'Desbloqueá finanzas con el PIN para editar gastos' });
    }
    const b = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    if (b.descripcion !== undefined) { updates.push(`descripcion = $${i++}`); values.push(b.descripcion); }
    if (b.monto !== undefined) { updates.push(`monto = $${i++}`); values.push(b.monto); }
    if (b.metodoPago !== undefined) { updates.push(`metodo_pago = $${i++}`); values.push(b.metodoPago); }
    if (b.fecha !== undefined) { updates.push(`fecha = $${i++}`); values.push(b.fecha); }
    if (b.hora !== undefined) { updates.push(`hora = $${i++}`); values.push(b.hora || null); }
    if (b.profesorId !== undefined) { updates.push(`profesor_id = $${i++}`); values.push(b.profesorId || null); }
    if (b.contabilizarEnFecha !== undefined) { updates.push(`contabilizar_en_fecha = $${i++}`); values.push(b.contabilizarEnFecha || null); }
    if (updates.length === 0) return res.status(400).json({ error: 'Nada que actualizar' });
    values.push(req.params.id, sid);
    await db.query(`UPDATE gastos SET ${updates.join(', ')} WHERE id = $${i} AND sucursal_id = $${i + 1}`, values);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/gastos/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    if (pinHash && !finanzasDesbloqueada(req, sid, pinHash)) {
      return res.status(403).json({ error: 'Desbloqueá finanzas con el PIN para eliminar gastos' });
    }
    await db.query('DELETE FROM gastos WHERE id = $1 AND sucursal_id = $2', [req.params.id, sid]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Cierres de caja ---
app.get('/api/cierres-caja', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    const full = finanzasDesbloqueada(req, sid, pinHash);
    if (!full && pinHash) {
      res.set('X-Finanzas-Restringido', '1');
      return res.json([]);
    }
    const { rows } = await db.query(
      `SELECT *
         FROM cierres_caja
        WHERE sucursal_id = $1
        ORDER BY COALESCE(cerrado_en, created_at) DESC, created_at DESC`,
      [sid]
    );
    res.json(rows.map(mapCierreCajaRow));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/cierres-caja/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    if (pinHash && !finanzasDesbloqueada(req, sid, pinHash)) {
      return res.status(404).json({ error: 'No encontrado' });
    }
    const { rows } = await db.query(
      'SELECT * FROM cierres_caja WHERE id = $1 AND sucursal_id = $2 LIMIT 1',
      [req.params.id, sid]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Cierre no encontrado' });
    res.json(mapCierreCajaRow(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/cierres-caja', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    if (pinHash && !finanzasDesbloqueada(req, sid, pinHash)) {
      return res.status(403).json({ error: 'Desbloqueá finanzas con el PIN para cerrar caja' });
    }
    const b = req.body || {};
    const descripcion = String(b.descripcion || '').trim();
    const fechaCierre = formatDateOnly(b.fecha);
    const horaCierre = normalizarHora(b.horaCierre);
    const montoRetirado = Number(b.montoRetirado ?? 0);

    if (!descripcion) return res.status(400).json({ error: 'Descripción requerida' });
    if (!fechaCierre) return res.status(400).json({ error: 'Fecha requerida' });
    if (!Number.isFinite(montoRetirado) || montoRetirado < 0) {
      return res.status(400).json({ error: 'Monto retirado inválido' });
    }

    const [pagosRows, gastosRows, cierresRows] = await Promise.all([
      db.query(
        `SELECT p.*
           FROM pagos p
           LEFT JOIN alumnos a ON p.alumno_id = a.id
          WHERE a.sucursal_id = $1 OR (p.alumno_id IS NULL AND p.sucursal_id = $1)
          ORDER BY p.created_at DESC`,
        [req.user.sucursalId]
      ),
      db.query('SELECT * FROM gastos WHERE sucursal_id = $1 ORDER BY created_at DESC', [req.user.sucursalId]),
      db.query('SELECT * FROM cierres_caja WHERE sucursal_id = $1 ORDER BY created_at DESC', [req.user.sucursalId]),
    ]);

    const cierre = buildCierreCajaServer({
      descripcion,
      fechaCierre,
      horaCierre,
      montoRetirado,
      pagos: pagosRows.rows.map(mapPagoRow),
      gastos: gastosRows.rows.map(mapGastoRow),
      cierresExistentes: cierresRows.rows.map(mapCierreCajaRow),
    });

    await db.query(
      `INSERT INTO cierres_caja (
        id, sucursal_id, descripcion, fecha_cierre, cerrado_en, monto_retirado,
        saldo_antes_retiro, saldo_despues_retiro, fecha_desde, fecha_hasta,
        ingresos_efectivo, ingresos_transferencia, gastos_efectivo, gastos_transferencia,
        total_ingresos, total_gastos, neto, movimientos_count, created_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10,
        $11, $12, $13, $14,
        $15, $16, $17, $18, $19
      )`,
      [
        cierre.id,
        req.user.sucursalId,
        cierre.descripcion,
        cierre.fechaCierre,
        cierre.cerradoEn || null,
        cierre.montoRetirado,
        cierre.saldoAntesRetiro ?? null,
        cierre.saldoDespuesRetiro ?? null,
        cierre.fechaDesde || null,
        cierre.fechaHasta || null,
        cierre.ingresosEfectivo ?? null,
        cierre.ingresosTransferencia ?? null,
        cierre.gastosEfectivo ?? null,
        cierre.gastosTransferencia ?? null,
        cierre.totalIngresos ?? null,
        cierre.totalGastos ?? null,
        cierre.neto ?? null,
        cierre.movimientosCount ?? null,
        cierre.createdAt,
      ]
    );

    res.status(201).json(cierre);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Profesores ---
app.get('/api/profesores', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { rows } = await db.query('SELECT * FROM profesores WHERE sucursal_id = $1 ORDER BY created_at DESC', [req.user.sucursalId]);
    res.json(rows.map((r) => ({
      id: r.id,
      nombre: r.nombre,
      apellido: r.apellido,
      tipo: r.tipo === 'suplente' ? 'suplente' : 'duena',
      precioHora: Number(r.precio_hora) || 0,
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/profesores', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body;
    await db.query(
      'INSERT INTO profesores (id, sucursal_id, nombre, apellido, tipo, precio_hora, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [
        b.id,
        req.user.sucursalId,
        b.nombre,
        b.apellido,
        b.tipo === 'suplente' ? 'suplente' : 'duena',
        Math.max(0, Number(b.precioHora) || 0),
        b.createdAt || new Date().toISOString(),
      ]
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/profesores/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    if (b.nombre !== undefined) { updates.push(`nombre = $${i++}`); values.push(b.nombre); }
    if (b.apellido !== undefined) { updates.push(`apellido = $${i++}`); values.push(b.apellido); }
    if (b.tipo !== undefined) { updates.push(`tipo = $${i++}`); values.push(b.tipo === 'suplente' ? 'suplente' : 'duena'); }
    if (b.precioHora !== undefined) { updates.push(`precio_hora = $${i++}`); values.push(Math.max(0, Number(b.precioHora) || 0)); }
    if (updates.length === 0) return res.status(400).json({ error: 'Nada que actualizar' });
    values.push(req.params.id, req.user.sucursalId);
    await db.query(`UPDATE profesores SET ${updates.join(', ')} WHERE id = $${i} AND sucursal_id = $${i + 1}`, values);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/profesores/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    await db.query('DELETE FROM profesores WHERE id = $1 AND sucursal_id = $2', [req.params.id, req.user.sucursalId]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Horas de profes por mes ---
function redondear2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

async function calcularHorasProfesMes(db, sid, mes) {
  const [y, m] = mes.split('-').map(Number);
  const ultimoDia = new Date(y, m, 0).getDate();
  const desde = `${mes}-01`;
  const hasta = `${mes}-${String(ultimoDia).padStart(2, '0')}`;

  const [{ rows: profRows }, { rows: turnoRows }, { rows: horRows }, { rows: cierreRows }, { rows: ovRows }, { rows: pagoRows }, { rows: repRows }] =
    await Promise.all([
      db.query('SELECT id, nombre, apellido, tipo, precio_hora FROM profesores WHERE sucursal_id = $1 ORDER BY nombre, apellido', [sid]),
      db.query('SELECT id, dia_semana, hora, titulo, profesor_id, alumno_ids, created_at FROM turnos WHERE sucursal_id = $1 ORDER BY dia_semana, hora, created_at', [sid]),
      db.query('SELECT horarios_no_disponibles_por_dia FROM sucursales WHERE id = $1', [sid]),
      db.query(
        `SELECT fecha::text AS fecha, cerrar_todo, horas_cerradas FROM cierre_dia_calendario
          WHERE sucursal_id = $1 AND fecha >= $2::date AND fecha <= $3::date`,
        [sid, desde, hasta]
      ),
      db.query(
        `SELECT fecha::text AS fecha, hora, profesor_id, sin_clase, reemplaza_profesor_id, motivo, planificado FROM profesor_clase_fecha
          WHERE sucursal_id = $1 AND fecha >= $2::date AND fecha <= $3::date`,
        [sid, desde, hasta]
      ),
      db.query(
        `SELECT profesor_id, fecha::text AS fecha, pagado FROM profesor_pago_dia
          WHERE sucursal_id = $1 AND fecha >= $2::date AND fecha <= $3::date`,
        [sid, desde, hasta]
      ),
      db.query('SELECT total FROM reparto_duenas_mes WHERE sucursal_id = $1 AND mes = $2', [sid, mes]),
    ]);

  const profesores = profRows.map((r) => ({
    id: r.id,
    nombre: r.nombre,
    apellido: r.apellido,
    tipo: r.tipo === 'suplente' ? 'suplente' : 'duena',
    precioHora: Number(r.precio_hora) || 0,
  }));
  const profById = new Map(profesores.map((p) => [p.id, p]));

  const slots = new Map();
  for (const t of turnoRows) {
    const hora = String(t.hora || '').slice(0, 5);
    const key = `${Number(t.dia_semana)}|${hora}`;
    const tieneAlumnos = Array.isArray(t.alumno_ids) && t.alumno_ids.length > 0;
    const prev = slots.get(key);
    if (!prev) {
      slots.set(key, { diaSemana: Number(t.dia_semana), hora, titulo: t.titulo || '', profesorId: t.profesor_id || null, tieneAlumnos });
      continue;
    }
    if (!prev.profesorId && t.profesor_id) prev.profesorId = t.profesor_id;
    if (!prev.titulo && t.titulo) prev.titulo = t.titulo;
    prev.tieneAlumnos = prev.tieneAlumnos || tieneAlumnos;
  }
  const slotsPorDia = new Map();
  for (const s of slots.values()) {
    if (!s.profesorId && !s.tieneAlumnos) continue;
    if (!slotsPorDia.has(s.diaSemana)) slotsPorDia.set(s.diaSemana, []);
    slotsPorDia.get(s.diaSemana).push(s);
  }
  for (const list of slotsPorDia.values()) list.sort((a, b) => a.hora.localeCompare(b.hora));

  const noDisp = normalizarHorariosNoDisponiblesPorDia(horRows[0]?.horarios_no_disponibles_por_dia);
  const cierres = new Map(cierreRows.map((c) => [String(c.fecha).slice(0, 10), { cerrarTodo: c.cerrar_todo === true, horas: new Set(parseHorasCerradasRow(c)) }]));
  const overrides = new Map(ovRows.map((o) => [`${String(o.fecha).slice(0, 10)}|${String(o.hora).slice(0, 5)}`, o]));
  const pagos = new Map(pagoRows.map((p) => [`${p.profesor_id}|${String(p.fecha).slice(0, 10)}`, p.pagado === true]));

  const dias = [];
  const horasPorProfe = new Map();
  const diasSuplente = new Map();
  let horasSinProfe = 0;

  for (let d = 1; d <= ultimoDia; d++) {
    const fecha = `${mes}-${String(d).padStart(2, '0')}`;
    const ds = diaSemanaDesdeFechaIsoLocal(fecha);
    const cierre = cierres.get(fecha);
    const noDispDia = new Set(noDisp[ds] || []);
    const clasesFijas = slotsPorDia.get(ds) || [];
    const clasesKeys = new Set(clasesFijas.map((c) => c.hora));
    const extras = [];
    for (const [k, o] of overrides) {
      const [f, h] = k.split('|');
      if (f === fecha && !clasesKeys.has(h) && o.profesor_id && !o.sin_clase) {
        extras.push({ diaSemana: ds, hora: h, titulo: '', profesorId: null, tieneAlumnos: false, extra: true });
      }
    }
    const clases = [];
    for (const c of [...clasesFijas, ...extras].sort((a, b) => a.hora.localeCompare(b.hora))) {
      const cerrada = !!cierre && (cierre.cerrarTodo || cierre.horas.has(c.hora));
      if (cerrada || noDispDia.has(c.hora)) continue;
      const ov = overrides.get(`${fecha}|${c.hora}`);
      const sinClase = !!ov?.sin_clase;
      const profesorId = sinClase ? null : (ov?.profesor_id && profById.has(ov.profesor_id) ? ov.profesor_id : (c.profesorId && profById.has(c.profesorId) ? c.profesorId : null));
      const reemplazaProfesorId = ov && !sinClase && !ov.planificado ? (ov.reemplaza_profesor_id || c.profesorId || null) : null;
      clases.push({
        hora: c.hora,
        titulo: c.titulo,
        profesorFijoId: c.profesorId || null,
        profesorId,
        cambiado: !!ov,
        sinClase,
        extra: !!c.extra,
        reemplazaProfesorId: reemplazaProfesorId && reemplazaProfesorId !== profesorId ? reemplazaProfesorId : null,
        motivo: ov?.motivo || '',
        planificado: ov?.planificado === true,
      });
      if (sinClase) continue;
      if (!profesorId) {
        horasSinProfe++;
        continue;
      }
      horasPorProfe.set(profesorId, (horasPorProfe.get(profesorId) || 0) + 1);
      if (profById.get(profesorId).tipo === 'suplente') {
        const k = `${profesorId}|${fecha}`;
        const prevDia = diasSuplente.get(k) || { horas: 0, reemplazos: [] };
        prevDia.horas += 1;
        if (reemplazaProfesorId && reemplazaProfesorId !== profesorId) {
          prevDia.reemplazos.push({ hora: c.hora, profesorId: reemplazaProfesorId, motivo: ov?.motivo || '' });
        }
        diasSuplente.set(k, prevDia);
      }
    }
    if (clases.length > 0 || clasesFijas.length > 0) {
      dias.push({ fecha, diaSemana: ds, cerrado: !!cierre?.cerrarTodo, clases });
    }
  }

  const totalDuenas = Number(repRows[0]?.total) || 0;
  const duenas = profesores.filter((p) => p.tipo === 'duena');
  const horasDuenasTotal = duenas.reduce((acc, p) => acc + (horasPorProfe.get(p.id) || 0), 0);
  const reparto = duenas.map((p) => {
    const horas = horasPorProfe.get(p.id) || 0;
    const porcentaje = horasDuenasTotal > 0 ? (horas / horasDuenasTotal) * 100 : 0;
    return {
      profesorId: p.id,
      horas,
      porcentaje: redondear2(porcentaje),
      monto: horasDuenasTotal > 0 ? redondear2((totalDuenas * horas) / horasDuenasTotal) : 0,
    };
  });

  const suplentes = profesores
    .filter((p) => p.tipo === 'suplente')
    .map((p) => {
      const diasList = [];
      for (const [k, info] of diasSuplente) {
        const [pid, fecha] = k.split('|');
        if (pid !== p.id) continue;
        diasList.push({
          fecha,
          horas: info.horas,
          monto: redondear2(info.horas * p.precioHora),
          pagado: pagos.get(k) === true,
          reemplazos: info.reemplazos,
        });
      }
      diasList.sort((a, b) => a.fecha.localeCompare(b.fecha));
      const horas = diasList.reduce((acc, x) => acc + x.horas, 0);
      const total = redondear2(horas * p.precioHora);
      const pagado = redondear2(diasList.filter((x) => x.pagado).reduce((acc, x) => acc + x.monto, 0));
      return { profesorId: p.id, precioHora: p.precioHora, horas, total, pagado, pendiente: redondear2(total - pagado), dias: diasList };
    });

  return { mes, profesores, dias, horasSinProfe, totalDuenas, horasDuenasTotal, reparto, suplentes };
}

function mesValido(mes) {
  return typeof mes === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(mes);
}

function fechaValida(fecha) {
  return typeof fecha === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fecha);
}

app.get('/api/horas-profes', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const mes = String(req.query.mes || '');
    if (!mesValido(mes)) return res.status(400).json({ error: 'Mes inválido (YYYY-MM)' });
    res.json(await calcularHorasProfesMes(db, req.user.sucursalId, mes));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/** Cambia la profe de una clase puntual. body: { fecha, hora, profesorId?, sinClase?, restablecer? } */
app.put('/api/horas-profes/clase', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { fecha, restablecer, sinClase } = req.body || {};
    const hora = String(req.body?.hora || '').slice(0, 5);
    if (!fechaValida(fecha) || !/^\d{2}:\d{2}$/.test(hora)) return res.status(400).json({ error: 'Fecha u hora inválida' });
    if (restablecer) {
      await db.query('DELETE FROM profesor_clase_fecha WHERE sucursal_id = $1 AND fecha = $2::date AND hora = $3', [sid, fecha, hora]);
      return res.json({ ok: true });
    }
    const planificado = req.body?.planificado === true;
    const profesorId = sinClase ? null : (req.body?.profesorId || null);
    const reemplazaProfesorId = sinClase || planificado ? null : (req.body?.reemplazaProfesorId || null);
    const motivo = planificado ? null : String(req.body?.motivo || '').trim().slice(0, 300) || null;
    if (!sinClase && !profesorId) return res.status(400).json({ error: 'Elegí una profe' });
    for (const pid of [profesorId, reemplazaProfesorId]) {
      if (!pid) continue;
      const { rows } = await db.query('SELECT 1 FROM profesores WHERE id = $1 AND sucursal_id = $2', [pid, sid]);
      if (rows.length === 0) return res.status(404).json({ error: 'Profe no encontrada' });
    }
    await db.query(
      `INSERT INTO profesor_clase_fecha (id, sucursal_id, fecha, hora, profesor_id, sin_clase, reemplaza_profesor_id, motivo, planificado)
       VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (sucursal_id, fecha, hora) DO UPDATE SET
         profesor_id = EXCLUDED.profesor_id,
         sin_clase = EXCLUDED.sin_clase,
         reemplaza_profesor_id = EXCLUDED.reemplaza_profesor_id,
         motivo = EXCLUDED.motivo,
         planificado = EXCLUDED.planificado`,
      [crypto.randomUUID(), sid, fecha, hora, profesorId, !!sinClase, reemplazaProfesorId, motivo, planificado]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

async function listarCambiosProfe(db, sid, desde, hasta) {
  const { rows } = await db.query(
    `SELECT fecha::text AS fecha, hora, profesor_id, sin_clase, reemplaza_profesor_id, motivo, planificado
       FROM profesor_clase_fecha
      WHERE sucursal_id = $1 AND fecha >= $2::date AND fecha <= $3::date
      ORDER BY fecha, hora`,
    [sid, desde, hasta]
  );
  return rows.map((r) => ({
    fecha: String(r.fecha).slice(0, 10),
    hora: String(r.hora).slice(0, 5),
    profesorId: r.profesor_id || null,
    sinClase: r.sin_clase === true,
    reemplazaProfesorId: r.reemplaza_profesor_id || null,
    motivo: r.motivo || '',
    planificado: r.planificado === true,
  }));
}

function sumarDiasIso(fecha, n) {
  const [y, m, d] = fecha.split('-').map(Number);
  const dt = new Date(y, m - 1, d + n);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

/** Reemplazos / cambios de profe por fecha (para mostrar en el calendario). */
app.get('/api/horas-profes/reemplazos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const desde = String(req.query.desde || '');
    const hasta = String(req.query.hasta || '');
    if (!fechaValida(desde) || !fechaValida(hasta)) return res.status(400).json({ error: 'Rango inválido' });
    res.json(await listarCambiosProfe(db, req.user.sucursalId, desde, hasta));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/** Grilla semanal fija: horarios de la sucursal y profe asignada a cada clase. */
app.get('/api/horas-profes/horario-fijo', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const [{ rows: horRows }, { rows: turnoRows }] = await Promise.all([
      db.query(
        `SELECT hora_inicio_manana, hora_fin_manana, hora_inicio_tarde, hora_fin_tarde, horarios_no_disponibles_por_dia
           FROM sucursales WHERE id = $1`,
        [sid]
      ),
      db.query('SELECT dia_semana, hora, titulo, profesor_id, alumno_ids FROM turnos WHERE sucursal_id = $1 ORDER BY created_at', [sid]),
    ]);
    const hor = horRows[0] || {};
    const manana = generarHorasDesdeHasta(hor.hora_inicio_manana || '07:00', hor.hora_fin_manana || '12:00');
    const tarde = generarHorasDesdeHasta(hor.hora_inicio_tarde || '16:00', hor.hora_fin_tarde || '21:00');
    const slots = new Map();
    for (const t of turnoRows) {
      const hora = String(t.hora || '').slice(0, 5);
      const key = `${Number(t.dia_semana)}|${hora}`;
      const alumnos = Array.isArray(t.alumno_ids) ? t.alumno_ids.length : 0;
      const prev = slots.get(key);
      if (!prev) {
        slots.set(key, { diaSemana: Number(t.dia_semana), hora, titulo: t.titulo || '', profesorId: t.profesor_id || null, alumnos });
      } else {
        if (!prev.profesorId && t.profesor_id) prev.profesorId = t.profesor_id;
        if (!prev.titulo && t.titulo) prev.titulo = t.titulo;
        prev.alumnos += alumnos;
      }
    }
    const payload = {
      manana,
      tarde,
      horariosNoDisponiblesPorDia: normalizarHorariosNoDisponiblesPorDia(hor.horarios_no_disponibles_por_dia, [...manana, ...tarde]),
      clases: [...slots.values()],
    };
    const lunes = String(req.query.lunes || '');
    if (fechaValida(lunes)) {
      const sabado = sumarDiasIso(lunes, 5);
      const [{ rows: cierreRows }, cambios] = await Promise.all([
        db.query(
          `SELECT fecha::text AS fecha, cerrar_todo, horas_cerradas FROM cierre_dia_calendario
            WHERE sucursal_id = $1 AND fecha >= $2::date AND fecha <= $3::date`,
          [sid, lunes, sabado]
        ),
        listarCambiosProfe(db, sid, lunes, sabado),
      ]);
      const cierres = new Map(cierreRows.map((c) => [String(c.fecha).slice(0, 10), c]));
      payload.dias = [0, 1, 2, 3, 4, 5].map((i) => {
        const fecha = sumarDiasIso(lunes, i);
        const c = cierres.get(fecha);
        return { fecha, diaSemana: i, cerrarTodo: c?.cerrar_todo === true, horasCerradas: c ? parseHorasCerradasRow(c) : [] };
      });
      payload.cambios = cambios;
    }
    res.json(payload);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/** Asigna la profe fija de una clase semanal. body: { diaSemana, hora, profesorId|null } */
app.put('/api/horas-profes/horario-fijo', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const diaSemana = Number(req.body?.diaSemana);
    const hora = String(req.body?.hora || '').slice(0, 5);
    const profesorId = req.body?.profesorId || null;
    if (!Number.isInteger(diaSemana) || diaSemana < 0 || diaSemana > 6 || !/^\d{2}:\d{2}$/.test(hora)) {
      return res.status(400).json({ error: 'Día u hora inválida' });
    }
    if (profesorId) {
      const { rows } = await db.query('SELECT 1 FROM profesores WHERE id = $1 AND sucursal_id = $2', [profesorId, sid]);
      if (rows.length === 0) return res.status(404).json({ error: 'Profe no encontrada' });
    }
    const { rowCount } = await db.query(
      'UPDATE turnos SET profesor_id = $1 WHERE sucursal_id = $2 AND dia_semana = $3 AND substring(hora from 1 for 5) = $4',
      [profesorId, sid, diaSemana, hora]
    );
    if (rowCount === 0 && profesorId) {
      const { rows: cupoRows } = await db.query(
        'SELECT cupo FROM turnos WHERE sucursal_id = $1 AND cupo IS NOT NULL GROUP BY cupo ORDER BY COUNT(*) DESC LIMIT 1',
        [sid]
      );
      await db.query(
        `INSERT INTO turnos (id, sucursal_id, dia_semana, hora, titulo, profesor_id, alumno_ids, cupo, created_at)
         VALUES ($1, $2, $3, $4, '', $5, '{}', $6, NOW())`,
        [crypto.randomUUID(), sid, diaSemana, hora, profesorId, cupoRows[0]?.cupo ?? 6]
      );
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/**
 * Semana de la grilla. body: { lunes, accion: 'copiar_anterior' | 'restablecer' }
 * Solo toca asignaciones planificadas; los reemplazos cargados desde el calendario se respetan.
 */
app.post('/api/horas-profes/semana', async (req, res) => {
  const db = await getPool();
  if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
  const sid = req.user.sucursalId;
  const { lunes, accion } = req.body || {};
  if (!fechaValida(lunes) || !['copiar_anterior', 'restablecer'].includes(accion)) {
    return res.status(400).json({ error: 'Datos inválidos' });
  }
  let desde = lunes;
  let hasta = sumarDiasIso(lunes, 5);
  const mes = req.body?.mes;
  if (mesValido(mes)) {
    const [y, m] = mes.split('-').map(Number);
    const inicioMes = `${mes}-01`;
    const finMes = `${mes}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
    if (desde < inicioMes) desde = inicioMes;
    if (hasta > finMes) hasta = finMes;
    if (desde > hasta) return res.json({ ok: true, copiadas: 0 });
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'DELETE FROM profesor_clase_fecha WHERE sucursal_id = $1 AND planificado = true AND fecha >= $2::date AND fecha <= $3::date',
      [sid, desde, hasta]
    );
    let copiadas = 0;
    if (accion === 'copiar_anterior') {
      const { rows } = await client.query(
        `SELECT fecha::text AS fecha, hora, profesor_id, sin_clase FROM profesor_clase_fecha
          WHERE sucursal_id = $1 AND planificado = true AND fecha >= $2::date AND fecha <= $3::date`,
        [sid, sumarDiasIso(desde, -7), sumarDiasIso(hasta, -7)]
      );
      for (const r of rows) {
        const { rowCount } = await client.query(
          `INSERT INTO profesor_clase_fecha (id, sucursal_id, fecha, hora, profesor_id, sin_clase, planificado)
           VALUES ($1, $2, $3::date, $4, $5, $6, true)
           ON CONFLICT (sucursal_id, fecha, hora) DO NOTHING`,
          [crypto.randomUUID(), sid, sumarDiasIso(String(r.fecha).slice(0, 10), 7), r.hora, r.profesor_id, r.sin_clase === true]
        );
        copiadas += rowCount;
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true, copiadas });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

/** Marca un día de una profe suplente como pagado o no. body: { profesorId, fecha, pagado } */
app.put('/api/horas-profes/pago-dia', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { profesorId, fecha, pagado } = req.body || {};
    if (!profesorId || !fechaValida(fecha)) return res.status(400).json({ error: 'Datos inválidos' });
    const { rows } = await db.query('SELECT 1 FROM profesores WHERE id = $1 AND sucursal_id = $2', [profesorId, sid]);
    if (rows.length === 0) return res.status(404).json({ error: 'Profe no encontrada' });
    if (pagado) {
      await db.query(
        `INSERT INTO profesor_pago_dia (id, sucursal_id, profesor_id, fecha, pagado)
         VALUES ($1, $2, $3, $4::date, true)
         ON CONFLICT (sucursal_id, profesor_id, fecha) DO UPDATE SET pagado = true`,
        [crypto.randomUUID(), sid, profesorId, fecha]
      );
    } else {
      await db.query('DELETE FROM profesor_pago_dia WHERE sucursal_id = $1 AND profesor_id = $2 AND fecha = $3::date', [sid, profesorId, fecha]);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/** Total del mes a repartir entre dueñas. body: { mes, total } */
app.put('/api/horas-profes/reparto', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { mes } = req.body || {};
    if (!mesValido(mes)) return res.status(400).json({ error: 'Mes inválido (YYYY-MM)' });
    const total = Math.max(0, Number(req.body?.total) || 0);
    await db.query(
      `INSERT INTO reparto_duenas_mes (sucursal_id, mes, total, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (sucursal_id, mes) DO UPDATE SET total = EXCLUDED.total, updated_at = NOW()`,
      [req.user.sucursalId, mes, total]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Turnos ---
app.get('/api/turnos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const { rows } = await db.query('SELECT * FROM turnos WHERE sucursal_id = $1 ORDER BY created_at DESC', [sid]);
    res.json(rows.map((r) => ({
      id: r.id,
      diaSemana: r.dia_semana,
      hora: r.hora,
      titulo: r.titulo || '',
      profesorId: r.profesor_id || '',
      alumnoIds: r.alumno_ids || [],
      cupo: r.cupo != null ? Number(r.cupo) : 6,
      destacado: !!r.destacado,
      bloquearRecuperar: !!r.bloquear_recuperar,
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/** Corrige turnos duplicados (mismo día/hora). Ejecutar a demanda, no en cada carga del calendario. */
app.post('/api/turnos/unificar-duplicados', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const merged = await unificarTurnosDuplicadosSucursal(db, sid);
    res.json({ ok: true, turnosUnificados: merged });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/turnos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user.sucursalId;
    const b = req.body;
    const horaNorm = normalizeHoraTurno(b.hora);
    const cupo = b.cupo != null ? Math.max(1, Number(b.cupo)) : 6;
    const destacado = !!b.destacado;
    const bloquearRecuperar = !!b.bloquearRecuperar;
    const incomingIds = [...new Set((b.alumnoIds || []).map((x) => String(x)))];

    const existentes = await getTurnosEnSlot(db, sid, b.diaSemana, horaNorm);
    if (existentes.length > 0) {
      const sorted = [...existentes].sort((a, b) => {
        const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
        const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
        if (ta !== tb) return ta - tb;
        return String(a.id).localeCompare(String(b.id));
      });
      const canonical = sorted[0];
      const semanaCupo = canonicalizarSemana((b.semana || '').toString().trim() || getSemanaActual());
      await withCupoSlotLock(db, sid, b.diaSemana, horaNorm, semanaCupo, async (client) => {
        const slotAhora = await getTurnosEnSlot(client, sid, b.diaSemana, horaNorm);
        const actuales = new Set((slotAhora[0]?.alumno_ids || canonical.alumno_ids || []).map(String));
        const nuevos = incomingIds.filter((id) => !actuales.has(id));
        const ocupacionAntes = await ocupacionEfectivaSlotSemana(client, sid, b.diaSemana, horaNorm, semanaCupo);
        if (nuevos.length > 0 && ocupacionAntes && ocupacionAntes.ocupacion + nuevos.length > ocupacionAntes.cupo) {
          const err = new Error('Esta clase ya tiene el cupo completo para esa semana.');
          err.status = 400;
          throw err;
        }
        const mergedIds = new Set([...(slotAhora[0]?.alumno_ids || canonical.alumno_ids || []).map(String), ...incomingIds]);
        await client.query(
          `UPDATE turnos SET alumno_ids = $1, cupo = LEAST(cupo, $2),
            titulo = COALESCE(NULLIF($3, ''), titulo),
            profesor_id = COALESCE(NULLIF($4, ''), profesor_id),
            destacado = $5 OR destacado,
            bloquear_recuperar = $6 OR COALESCE(bloquear_recuperar, false)
           WHERE id = $7 AND sucursal_id = $8`,
          [
            [...mergedIds],
            cupo,
            b.titulo || '',
            b.profesorId || '',
            destacado,
            bloquearRecuperar,
            slotAhora[0]?.id || canonical.id,
            sid,
          ]
        );
        const semanaDesde = canonicalizarSemana((b.semanaDesde || b.semana || '').toString().trim() || semanaCupo);
        for (const aid of nuevos) {
          await asegurarInscripcionTurno(client, slotAhora[0]?.id || canonical.id, aid, semanaDesde, !!b.aPrueba);
        }
        const ocupacionDespues = await ocupacionEfectivaSlotSemana(client, sid, b.diaSemana, horaNorm, semanaCupo);
        if (cupoQuedoExcedido(ocupacionAntes, ocupacionDespues)) {
          const err = new Error('Esta clase ya tiene el cupo completo para esa semana.');
          err.status = 400;
          throw err;
        }
      });
      if (existentes.length > 1) {
        await unificarTurnosDuplicadosSucursal(db, sid);
      }
      return res.status(200).json({ ok: true, id: canonical.id, mergedIntoExisting: true });
    }

    if (incomingIds.length > cupo) {
      return res.status(400).json({ error: 'Esta clase ya tiene el cupo completo para esa semana.' });
    }
    const semanaDesdeNueva = canonicalizarSemana((b.semanaDesde || b.semana || '').toString().trim() || getSemanaActual());
    const insertarTurno = async (client) => {
      await client.query(
        'INSERT INTO turnos (id, sucursal_id, dia_semana, hora, titulo, profesor_id, alumno_ids, cupo, destacado, bloquear_recuperar, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
        [b.id, sid, b.diaSemana, horaNorm, b.titulo || null, b.profesorId || null, incomingIds, cupo, destacado, bloquearRecuperar, b.createdAt || new Date().toISOString()]
      );
      for (const aid of incomingIds) {
        await asegurarInscripcionTurno(client, b.id, aid, semanaDesdeNueva, !!b.aPrueba);
      }
    };
    if (incomingIds.length > 0) {
      await withCupoSlotLock(db, sid, b.diaSemana, horaNorm, semanaDesdeNueva, async (client) => {
        const ocupacionAntes = await ocupacionEfectivaSlotSemana(client, sid, b.diaSemana, horaNorm, semanaDesdeNueva);
        if (ocupacionAntes && ocupacionAntes.ocupacion + incomingIds.length > ocupacionAntes.cupo) {
          const err = new Error('Esta clase ya tiene el cupo completo para esa semana.');
          err.status = 400;
          throw err;
        }
        await insertarTurno(client);
        const ocupacionDespues = await ocupacionEfectivaSlotSemana(client, sid, b.diaSemana, horaNorm, semanaDesdeNueva);
        if (cupoQuedoExcedido(ocupacionAntes, ocupacionDespues)) {
          const err = new Error('Esta clase ya tiene el cupo completo para esa semana.');
          err.status = 400;
          throw err;
        }
      });
    } else {
      await insertarTurno(db);
    }
    res.status(201).json({ ok: true, id: b.id });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.patch('/api/turnos/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    if (b.diaSemana !== undefined) { updates.push(`dia_semana = $${i++}`); values.push(b.diaSemana); }
    if (b.hora !== undefined) { updates.push(`hora = $${i++}`); values.push(b.hora); }
    if (b.titulo !== undefined) { updates.push(`titulo = $${i++}`); values.push(b.titulo || null); }
    if (b.profesorId !== undefined) { updates.push(`profesor_id = $${i++}`); values.push(b.profesorId || null); }
    if (b.alumnoIds !== undefined) { updates.push(`alumno_ids = $${i++}`); values.push(b.alumnoIds); }
    if (b.cupo !== undefined) { updates.push(`cupo = $${i++}`); values.push(Math.max(1, Number(b.cupo))); }
    if (b.destacado !== undefined) { updates.push(`destacado = $${i++}`); values.push(!!b.destacado); }
    if (b.bloquearRecuperar !== undefined) { updates.push(`bloquear_recuperar = $${i++}`); values.push(!!b.bloquearRecuperar); }
    if (updates.length === 0) return res.status(400).json({ error: 'Nada que actualizar' });
    if (b.alumnoIds !== undefined) {
      const { rows: turnoRows } = await db.query(
        'SELECT id, dia_semana, hora, alumno_ids, cupo FROM turnos WHERE id = $1 AND sucursal_id = $2',
        [req.params.id, req.user.sucursalId]
      );
      if (turnoRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
      const actuales = new Set((turnoRows[0].alumno_ids || []).map(String));
      const nuevos = (Array.isArray(b.alumnoIds) ? b.alumnoIds : []).map(String).filter((id) => !actuales.has(id));
      if (nuevos.length > 0) {
        const semanaCupo = canonicalizarSemana((b.semana || '').toString().trim() || getSemanaActual());
        await withCupoSlotLock(db, req.user.sucursalId, turnoRows[0].dia_semana, turnoRows[0].hora, semanaCupo, async (client) => {
          const { rows: freshRows } = await client.query(
            'SELECT alumno_ids FROM turnos WHERE id = $1 AND sucursal_id = $2',
            [req.params.id, req.user.sucursalId]
          );
          const actualesLock = new Set((freshRows[0]?.alumno_ids || []).map(String));
          const nuevosLock = (Array.isArray(b.alumnoIds) ? b.alumnoIds : []).map(String).filter((id) => !actualesLock.has(id));
          const ocupacionAntes = await ocupacionEfectivaSlotSemana(
            client,
            req.user.sucursalId,
            turnoRows[0].dia_semana,
            turnoRows[0].hora,
            semanaCupo
          );
          if (nuevosLock.length > 0 && ocupacionAntes && ocupacionAntes.ocupacion + nuevosLock.length > ocupacionAntes.cupo) {
            const err = new Error('Esta clase ya tiene el cupo completo para esa semana.');
            err.status = 400;
            throw err;
          }
          const valuesLock = [...values, req.params.id, req.user.sucursalId];
          await client.query(`UPDATE turnos SET ${updates.join(', ')} WHERE id = $${i} AND sucursal_id = $${i + 1}`, valuesLock);
          const semanaDesde = canonicalizarSemana((b.semanaDesde || b.semana || '').toString().trim() || semanaCupo);
          for (const aid of nuevosLock) {
            await asegurarInscripcionTurno(client, req.params.id, aid, semanaDesde, !!b.aPrueba);
          }
          const ocupacionDespues = await ocupacionEfectivaSlotSemana(
            client,
            req.user.sucursalId,
            turnoRows[0].dia_semana,
            turnoRows[0].hora,
            semanaCupo
          );
          if (cupoQuedoExcedido(ocupacionAntes, ocupacionDespues)) {
            const err = new Error('Esta clase ya tiene el cupo completo para esa semana.');
            err.status = 400;
            throw err;
          }
        });
        return res.json({ ok: true });
      }
    }
    values.push(req.params.id, req.user.sucursalId);
    await db.query(`UPDATE turnos SET ${updates.join(', ')} WHERE id = $${i} AND sucursal_id = $${i + 1}`, values);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.delete('/api/turnos/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    await db.query('DELETE FROM turnos WHERE id = $1 AND sucursal_id = $2', [req.params.id, req.user.sucursalId]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/turnos/by-dia/:diaSemana', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { rows } = await db.query('SELECT * FROM turnos WHERE dia_semana = $1 AND sucursal_id = $2', [req.params.diaSemana, req.user.sucursalId]);
    res.json(rows.map((r) => ({
      id: r.id,
      diaSemana: r.dia_semana,
      hora: r.hora,
      titulo: r.titulo || '',
      profesorId: r.profesor_id || '',
      alumnoIds: r.alumno_ids || [],
      cupo: r.cupo != null ? Number(r.cupo) : 6,
      destacado: !!r.destacado,
      bloquearRecuperar: !!r.bloquear_recuperar,
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/turnos/by-dia-hora', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { diaSemana, hora } = req.query;
    const { rows } = await db.query('SELECT * FROM turnos WHERE dia_semana = $1 AND hora = $2 AND sucursal_id = $3', [diaSemana, hora, req.user.sucursalId]);
    if (rows.length === 0) return res.json(null);
    const r = rows[0];
    res.json({
      id: r.id,
      diaSemana: r.dia_semana,
      hora: r.hora,
      titulo: r.titulo || '',
      profesorId: r.profesor_id || '',
      alumnoIds: r.alumno_ids || [],
      cupo: r.cupo != null ? Number(r.cupo) : 6,
      destacado: !!r.destacado,
      bloquearRecuperar: !!r.bloquear_recuperar,
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/turnos/by-alumno/:alumnoId', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { rows } = await db.query("SELECT * FROM turnos WHERE sucursal_id = $1 AND $2 = ANY(alumno_ids)", [req.user.sucursalId, req.params.alumnoId]);
    res.json(rows.map((r) => ({
      id: r.id,
      diaSemana: r.dia_semana,
      hora: r.hora,
      titulo: r.titulo || '',
      profesorId: r.profesor_id || '',
      alumnoIds: r.alumno_ids || [],
      cupo: r.cupo != null ? Number(r.cupo) : 6,
      destacado: !!r.destacado,
      bloquearRecuperar: !!r.bloquear_recuperar,
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Agenda / Notas ---
app.get('/api/agenda-notas', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { rows } = await db.query(
      'SELECT * FROM agenda_notas WHERE sucursal_id = $1 ORDER BY fecha ASC NULLS LAST, hora ASC NULLS LAST, created_at DESC',
      [req.user.sucursalId]
    );
    res.json(rows.map((r) => ({
      id: r.id,
      titulo: r.titulo || '',
      contenido: r.contenido || '',
      fecha: typeof r.fecha === 'string' ? r.fecha.slice(0, 10) : r.fecha?.toISOString?.().slice(0, 10) || '',
      hora: r.hora || '',
      importante: r.importante === true,
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/agenda-notas', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body || {};
    if (!String(b.titulo || '').trim()) return res.status(400).json({ error: 'Falta el título' });
    await db.query(
      'INSERT INTO agenda_notas (id, sucursal_id, titulo, contenido, fecha, hora, importante, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [
        b.id,
        req.user.sucursalId,
        String(b.titulo || '').trim(),
        String(b.contenido || ''),
        String(b.fecha || '').trim() ? String(b.fecha).slice(0, 10) : null,
        String(b.hora || '').trim() || null,
        b.importante === true,
        b.createdAt || new Date().toISOString(),
      ]
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/agenda-notas/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body || {};
    const updates = [];
    const values = [];
    let i = 1;
    if (b.titulo !== undefined) { updates.push(`titulo = $${i++}`); values.push(String(b.titulo || '').trim()); }
    if (b.contenido !== undefined) { updates.push(`contenido = $${i++}`); values.push(String(b.contenido || '')); }
    if (b.fecha !== undefined) { updates.push(`fecha = $${i++}`); values.push(String(b.fecha || '').trim() ? String(b.fecha).slice(0, 10) : null); }
    if (b.hora !== undefined) { updates.push(`hora = $${i++}`); values.push(String(b.hora || '').trim() || null); }
    if (b.importante !== undefined) { updates.push(`importante = $${i++}`); values.push(b.importante === true); }
    if (updates.length === 0) return res.status(400).json({ error: 'Nada que actualizar' });
    values.push(req.params.id, req.user.sucursalId);
    await db.query(`UPDATE agenda_notas SET ${updates.join(', ')} WHERE id = $${i} AND sucursal_id = $${i + 1}`, values);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/agenda-notas/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    await db.query('DELETE FROM agenda_notas WHERE id = $1 AND sucursal_id = $2', [req.params.id, req.user.sucursalId]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Horarios de sucursal (configurables por sucursal: ej. Savia 7-12, Nes 9-13) ---
function generarHorasDesdeHasta(inicio, fin) {
  const out = [];
  const [hI, mI] = (inicio || '07:00').split(':').map(Number);
  const [hF, mF] = (fin || '12:00').split(':').map(Number);
  let min = hI * 60 + mI;
  const end = hF * 60 + mF;
  while (min <= end) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    out.push(`${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`);
    min += 60;
  }
  return out;
}

function normalizarHorariosNoDisponiblesPorDia(raw, horasValidas = null) {
  const out = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
  if (!raw || typeof raw !== 'object') return out;
  const horasPermitidas = horasValidas ? new Set(horasValidas) : null;
  for (let dia = 0; dia <= 6; dia++) {
    const lista = raw[dia] ?? raw[String(dia)];
    if (!Array.isArray(lista)) continue;
    out[dia] = Array.from(new Set(
      lista
        .map((hora) => String(hora || '').slice(0, 5))
        .filter((hora) => /^\d{2}:\d{2}$/.test(hora) && (!horasPermitidas || horasPermitidas.has(hora)))
    )).sort();
  }
  return out;
}

/** Fecha YYYY-MM-DD del lunes..sábado de la semana YYYY-WW (diaSemana 0=Lun .. 5=Sáb). */
function getFechaFromSemanaYDiaServer(semana, diaSemana) {
  const parts = String(semana || '').split('-');
  const y = parseInt(parts[0], 10);
  const w = parseInt(parts[1], 10);
  if (!Number.isFinite(y) || !Number.isFinite(w) || w < 1) return null;
  const dia = Math.min(6, Math.max(0, Number(diaSemana) || 0));
  const jan1 = new Date(y, 0, 1);
  const dayOfJan1 = jan1.getDay();
  const mondayOffset = dayOfJan1 === 0 ? 6 : dayOfJan1 - 1;
  const mondayWeek1 = new Date(y, 0, 1 - mondayOffset);
  const d = new Date(mondayWeek1);
  d.setDate(d.getDate() + (w - 1) * 7 + dia);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function diaSemanaDesdeFechaIsoLocal(fechaStr) {
  if (!fechaStr || typeof fechaStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fechaStr)) return 0;
  const [y, m, d] = fechaStr.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  const day = dt.getDay();
  return day === 0 ? 6 : day - 1;
}

function parseHorasCerradasRow(row) {
  const h = row?.horas_cerradas;
  if (Array.isArray(h)) {
    return h.map((x) => String(x || '').slice(0, 5)).filter((x) => /^\d{2}:\d{2}$/.test(x));
  }
  if (h && typeof h === 'object') return [];
  if (typeof h === 'string') {
    try {
      const p = JSON.parse(h);
      return Array.isArray(p) ? p.map((x) => String(x || '').slice(0, 5)).filter((x) => /^\d{2}:\d{2}$/.test(x)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function turnoIdsCerradosPorCierre(turnoRows, fechaStr, cerrarTodo, horasNorm) {
  const set = new Set();
  const dsTarget = diaSemanaDesdeFechaIsoLocal(fechaStr);
  for (const t of turnoRows) {
    if (Number(t.dia_semana) !== dsTarget) continue;
    if (cerrarTodo) {
      set.add(t.id);
      continue;
    }
    const hh = String(t.hora || '').slice(0, 5);
    if (horasNorm.includes(hh)) set.add(t.id);
  }
  return set;
}

async function assertTurnoNoCerradoExcepcional(db, sucursalId, semana, turno, accion = 'anotarse') {
  const fecha = getFechaFromSemanaYDiaServer(semana, turno?.dia_semana);
  if (!fecha) return;
  const { rows } = await db.query(
    'SELECT cerrar_todo, horas_cerradas FROM cierre_dia_calendario WHERE sucursal_id = $1 AND fecha = $2::date LIMIT 1',
    [sucursalId, fecha]
  );
  if (rows.length === 0) return;
  const r = rows[0];
  const horas = parseHorasCerradasRow(r);
  const ds = diaSemanaDesdeFechaIsoLocal(fecha);
  if (Number(turno.dia_semana) !== ds) return;
  const hh = String(turno.hora || '').slice(0, 5);
  const cerrado = r.cerrar_todo === true || horas.includes(hh);
  if (!cerrado) return;
  const que = r.cerrar_todo === true ? 'Ese día' : 'Ese horario';
  const err = new Error(
    accion === 'liberar'
      ? `${que} está cerrado: no se puede liberar la clase.`
      : `${que} está cerrado en el calendario de la sede.`
  );
  err.status = 400;
  throw err;
}

app.get('/api/sucursal/horarios', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const { rows } = await db.query(
      `SELECT hora_inicio_manana, hora_fin_manana, hora_inicio_tarde, hora_fin_tarde,
              horarios_no_disponibles_por_dia,
              horas_antes_anotarse_clase, horas_antes_liberar_clase,
              minutos_antes_liberar_clase, minutos_antes_anotarse_clase
         FROM sucursales
        WHERE id = $1`,
      [sid]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Sucursal no encontrada' });
    const r = rows[0];
    const manana = generarHorasDesdeHasta(r.hora_inicio_manana || '07:00', r.hora_fin_manana || '12:00');
    const tarde = generarHorasDesdeHasta(r.hora_inicio_tarde || '16:00', r.hora_fin_tarde || '21:00');
    const horasValidas = [...manana, ...tarde];
    const plazos = sucursalPlazosPortalMinutosDesdeRow(r);
    res.json({
      horaInicioManana: r.hora_inicio_manana || '07:00',
      horaFinManana: r.hora_fin_manana || '12:00',
      horaInicioTarde: r.hora_inicio_tarde || '16:00',
      horaFinTarde: r.hora_fin_tarde || '21:00',
      horariosNoDisponiblesPorDia: normalizarHorariosNoDisponiblesPorDia(r.horarios_no_disponibles_por_dia, horasValidas),
      minutosAntesLiberarClase: plazos.minutosAntesLiberarClase,
      minutosAntesAnotarseClase: plazos.minutosAntesAnotarseClase,
      manana,
      tarde,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/sucursal/horarios', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const b = req.body || {};
    const updates = [];
    const values = [];
    let i = 1;
    if (b.horaInicioManana !== undefined) { updates.push(`hora_inicio_manana = $${i++}`); values.push(b.horaInicioManana || '07:00'); }
    if (b.horaFinManana !== undefined) { updates.push(`hora_fin_manana = $${i++}`); values.push(b.horaFinManana || '12:00'); }
    if (b.horaInicioTarde !== undefined) { updates.push(`hora_inicio_tarde = $${i++}`); values.push(b.horaInicioTarde || '16:00'); }
    if (b.horaFinTarde !== undefined) { updates.push(`hora_fin_tarde = $${i++}`); values.push(b.horaFinTarde || '21:00'); }
    if (b.horariosNoDisponiblesPorDia !== undefined) {
      const manana = generarHorasDesdeHasta(b.horaInicioManana || '07:00', b.horaFinManana || '12:00');
      const tarde = generarHorasDesdeHasta(b.horaInicioTarde || '16:00', b.horaFinTarde || '21:00');
      const horasValidas = [...manana, ...tarde];
      updates.push(`horarios_no_disponibles_por_dia = $${i++}`);
      values.push(JSON.stringify(normalizarHorariosNoDisponiblesPorDia(b.horariosNoDisponiblesPorDia, horasValidas)));
    }
    if (b.minutosAntesAnotarseClase !== undefined) {
      updates.push(`minutos_antes_anotarse_clase = $${i++}`);
      values.push(Math.max(0, parseInt(b.minutosAntesAnotarseClase, 10) || 0));
    }
    if (b.minutosAntesLiberarClase !== undefined) {
      updates.push(`minutos_antes_liberar_clase = $${i++}`);
      values.push(Math.max(0, parseInt(b.minutosAntesLiberarClase, 10) || 0));
    }
    if (updates.length === 0) return res.status(400).json({ error: 'Nada que actualizar' });
    values.push(sid);
    await db.query(`UPDATE sucursales SET ${updates.join(', ')} WHERE id = $${i}`, values);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/sucursal/cierres-calendario', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const desde = parseFechaPlanifParam((req.query.desde || '').toString());
    const hasta = parseFechaPlanifParam((req.query.hasta || '').toString());
    if (!desde || !hasta) return res.status(400).json({ error: 'Parámetros desde y hasta requeridos (YYYY-MM-DD)' });
    const { rows } = await db.query(
      `SELECT fecha::text AS fecha, cerrar_todo, horas_cerradas
         FROM cierre_dia_calendario
        WHERE sucursal_id = $1 AND fecha >= $2::date AND fecha <= $3::date
        ORDER BY fecha ASC`,
      [sid, desde, hasta]
    );
    res.json(
      rows.map((r) => ({
        fecha: String(r.fecha).slice(0, 10),
        cerrarTodo: r.cerrar_todo === true,
        horasCerradas: parseHorasCerradasRow(r),
      }))
    );
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/sucursal/cierres-calendario', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const b = req.body || {};
    const fecha = parseFechaPlanifParam((b.fecha || '').toString());
    const semanaRaw = (b.semana || '').toString().trim();
    if (!fecha) return res.status(400).json({ error: 'fecha inválida (YYYY-MM-DD)' });
    if (!/^\d{4}-\d{1,2}$/.test(semanaRaw)) {
      return res.status(400).json({ error: 'semana inválida (YYYY-WW)' });
    }
    const semana = canonicalizarSemana(semanaRaw);
    const cerrarTodo = b.cerrarTodo === true;
    const { rows: horSuc } = await db.query(
      `SELECT hora_inicio_manana, hora_fin_manana, hora_inicio_tarde, hora_fin_tarde
         FROM sucursales WHERE id = $1`,
      [sid]
    );
    if (horSuc.length === 0) return res.status(404).json({ error: 'Sucursal no encontrada' });
    const hs = horSuc[0];
    const manana = generarHorasDesdeHasta(hs.hora_inicio_manana || '07:00', hs.hora_fin_manana || '12:00');
    const tarde = generarHorasDesdeHasta(hs.hora_inicio_tarde || '16:00', hs.hora_fin_tarde || '21:00');
    const validSet = new Set([...manana, ...tarde]);
    const horasRaw = Array.isArray(b.horasCerradas) ? b.horasCerradas : [];
    const horasNorm = cerrarTodo
      ? []
      : Array.from(
        new Set(
          horasRaw
            .map((h) => String(h || '').slice(0, 5))
            .filter((h) => /^\d{2}:\d{2}$/.test(h) && validSet.has(h))
        )
      ).sort();
    if (!cerrarTodo && horasNorm.length === 0) {
      return res.status(400).json({ error: 'Elegí al menos un horario a cerrar, o usá cerrar día completo.' });
    }
    const fechaSemana = getFechaFromSemanaYDiaServer(semana, diaSemanaDesdeFechaIsoLocal(fecha));
    if (fechaSemana !== fecha) {
      return res.status(400).json({ error: 'La fecha no corresponde a la semana indicada.' });
    }
    const { rows: oldRows } = await db.query(
      'SELECT cerrar_todo, horas_cerradas FROM cierre_dia_calendario WHERE sucursal_id = $1 AND fecha = $2::date LIMIT 1',
      [sid, fecha]
    );
    const old = oldRows[0]
      ? { cerrarTodo: oldRows[0].cerrar_todo === true, horas: parseHorasCerradasRow(oldRows[0]) }
      : null;
    const { rows: turnoRows } = await db.query(
      'SELECT id, dia_semana, hora, alumno_ids FROM turnos WHERE sucursal_id = $1',
      [sid]
    );
    const oldSet = old
      ? turnoIdsCerradosPorCierre(turnoRows, fecha, old.cerrarTodo, old.horas)
      : new Set();
    const newSet = turnoIdsCerradosPorCierre(turnoRows, fecha, cerrarTodo, horasNorm);
    const delta = [];
    for (const id of newSet) {
      if (!oldSet.has(id)) delta.push(id);
    }
    const creditMap = new Map();
    for (const tid of delta) {
      const t = turnoRows.find((r) => r.id === tid);
      if (!t) continue;
      const afectados = new Set();
      const ids = t.alumno_ids || [];
      for (const aid of ids) {
        const { rows: ins } = await db.query(
          'SELECT semana_desde FROM inscripciones_turno WHERE turno_id = $1 AND alumno_id = $2 LIMIT 1',
          [tid, aid]
        );
        if (ins.length > 0 && !semanaDesdeAplica(ins[0].semana_desde, semana)) continue;
        const { rows: lib } = await db.query(
          'SELECT 1 FROM liberaciones_semana WHERE turno_id = $1 AND alumno_id = $2 AND semana = ANY($3) LIMIT 1',
          [tid, aid, semanasEquivalentes(semana)]
        );
        if (lib.length > 0) continue;
        afectados.add(String(aid));
      }
      const { rows: recs } = await db.query(
        'SELECT alumno_id FROM recuperaciones WHERE turno_id = $1 AND semana = ANY($2)',
        [tid, semanasEquivalentes(semana)]
      );
      for (const r of recs) {
        if (r.alumno_id) afectados.add(String(r.alumno_id));
      }
      for (const aid of afectados) {
        creditMap.set(aid, (creditMap.get(aid) || 0) + 1);
      }
    }
    if (b.soloContar === true) {
      return res.json({ ok: true, alumnosAfectados: creditMap.size, turnosNuevosCerrados: delta.length });
    }
    const darCreditos = b.darCreditos !== false;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const idRow = crypto.randomUUID();
      await client.query(
        `INSERT INTO cierre_dia_calendario (id, sucursal_id, fecha, cerrar_todo, horas_cerradas, updated_at)
         VALUES ($1, $2, $3::date, $4, $5::jsonb, NOW())
         ON CONFLICT (sucursal_id, fecha) DO UPDATE SET
           cerrar_todo = EXCLUDED.cerrar_todo,
           horas_cerradas = EXCLUDED.horas_cerradas,
           updated_at = NOW()`,
        [idRow, sid, fecha, cerrarTodo, JSON.stringify(horasNorm)]
      );
      if (darCreditos) {
        for (const [aid, n] of creditMap) {
          if (n <= 0) continue;
          await client.query(
            'UPDATE alumnos SET clases_para_recuperar = COALESCE(clases_para_recuperar, 0) + $1 WHERE id = $2 AND sucursal_id = $3',
            [n, aid, sid]
          );
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    res.json({
      ok: true,
      creditosOtorgados: darCreditos ? creditMap.size : 0,
      alumnosAfectados: creditMap.size,
      turnosNuevosCerrados: delta.length,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/sucursal/cierres-calendario/:fecha', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const fecha = parseFechaPlanifParam((req.params.fecha || '').toString());
    if (!fecha) return res.status(400).json({ error: 'fecha inválida' });
    await db.query('DELETE FROM cierre_dia_calendario WHERE sucursal_id = $1 AND fecha = $2::date', [sid, fecha]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Flags por sucursal (sesión) ---
app.get('/api/sucursal/features', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const { rows } = await db.query('SELECT COALESCE(planificacion_habilitada, false) AS ph FROM sucursales WHERE id = $1', [sid]);
    if (rows.length === 0) return res.status(404).json({ error: 'No encontrado' });
    res.json({ planificacionHabilitada: rows[0].ph === true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Seguridad finanzas (PIN por sucursal: Caja + Pagos) ---
app.get('/api/sucursal/finanzas/estado', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const { pinHash, autoMin } = await sucursalFinanzasRow(db, sid);
    const pinConfigurado = !!pinHash;
    const desbloqueado = finanzasDesbloqueada(req, sid, pinHash);
    res.json({ pinConfigurado, autoBloqueoMinutos: autoMin, desbloqueado });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/sucursal/finanzas/desbloquear', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const pin = String((req.body || {}).pin || '');
    if (pin.length < 4) return res.status(400).json({ error: 'PIN inválido' });
    const { pinHash, autoMin } = await sucursalFinanzasRow(db, sid);
    if (!pinHash) return res.status(400).json({ error: 'No hay PIN de finanzas configurado' });
    const ok = await bcrypt.compare(pin, pinHash);
    if (!ok) return res.status(401).json({ error: 'PIN incorrecto' });
    const token = jwt.sign(
      { type: FINANZAS_JWT_TYPE, sucursalId: sid, role: 'sucursal' },
      JWT_SECRET,
      { expiresIn: `${autoMin}m` }
    );
    const decoded = jwt.decode(token);
    const expiresAt = decoded?.exp ? decoded.exp * 1000 : Date.now() + autoMin * 60 * 1000;
    res.json({ token, expiresAt });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/sucursal/finanzas/pin', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const b = req.body || {};
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    if (pinHash) return res.status(400).json({ error: 'Ya hay un PIN configurado. Usá cambiar PIN.' });
    const pin = String(b.pin || '');
    const pinConfirm = String(b.pinConfirm || '');
    if (pin.length < 4 || pin.length > 72) return res.status(400).json({ error: 'El PIN debe tener entre 4 y 72 caracteres' });
    if (pin !== pinConfirm) return res.status(400).json({ error: 'Los PIN no coinciden' });
    const autoMin = clampFinanzasAutoMinutos(b.autoBloqueoMinutos);
    const hash = await bcrypt.hash(pin, 10);
    await db.query(
      'UPDATE sucursales SET finanzas_pin_hash = $1, finanzas_auto_bloqueo_minutos = $2 WHERE id = $3',
      [hash, autoMin, sid]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/sucursal/finanzas/pin', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const b = req.body || {};
    const { pinHash, autoMin } = await sucursalFinanzasRow(db, sid);
    if (!pinHash) return res.status(400).json({ error: 'No hay PIN configurado' });
    const unlocked = finanzasDesbloqueada(req, sid, pinHash);
    const pinActual = String(b.pinActual || '');
    const onlyAuto =
      b.autoBloqueoMinutos !== undefined && b.pin === undefined && b.pinConfirm === undefined;
    if (onlyAuto) {
      if (!unlocked) return res.status(403).json({ error: 'Desbloqueá la caja con el PIN para cambiar el tiempo de bloqueo' });
      const nextAuto = clampFinanzasAutoMinutos(b.autoBloqueoMinutos);
      await db.query('UPDATE sucursales SET finanzas_auto_bloqueo_minutos = $1 WHERE id = $2', [nextAuto, sid]);
      return res.json({ ok: true });
    }
    if (pinActual.length < 4) return res.status(400).json({ error: 'PIN actual requerido' });
    const okOld = await bcrypt.compare(pinActual, pinHash);
    if (!okOld) return res.status(401).json({ error: 'PIN actual incorrecto' });
    const pin = String(b.pin || '');
    const pinConfirm = String(b.pinConfirm || '');
    if (b.autoBloqueoMinutos !== undefined) {
      const nextAuto = clampFinanzasAutoMinutos(b.autoBloqueoMinutos);
      await db.query('UPDATE sucursales SET finanzas_auto_bloqueo_minutos = $1 WHERE id = $2', [nextAuto, sid]);
    }
    if (pin) {
      if (pin.length < 4 || pin.length > 72) return res.status(400).json({ error: 'El PIN debe tener entre 4 y 72 caracteres' });
      if (pin !== pinConfirm) return res.status(400).json({ error: 'Los PIN no coinciden' });
      const hash = await bcrypt.hash(pin, 10);
      await db.query('UPDATE sucursales SET finanzas_pin_hash = $1 WHERE id = $2', [hash, sid]);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/sucursal/finanzas/pin', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    const pinActual = String((req.body || {}).pinActual || '');
    if (pinActual.length < 4) return res.status(400).json({ error: 'PIN actual requerido' });
    const { pinHash } = await sucursalFinanzasRow(db, sid);
    if (!pinHash) return res.status(400).json({ error: 'No hay PIN configurado' });
    const ok = await bcrypt.compare(pinActual, pinHash);
    if (!ok) return res.status(401).json({ error: 'PIN incorrecto' });
    await db.query(
      'UPDATE sucursales SET finanzas_pin_hash = NULL, finanzas_auto_bloqueo_minutos = 15 WHERE id = $1',
      [sid]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Planificación de entrenamientos ---
async function sucursalPlanificacionHabilitada(db, sucursalId) {
  const { rows } = await db.query(
    'SELECT COALESCE(planificacion_habilitada, false) AS ph FROM sucursales WHERE id = $1',
    [sucursalId]
  );
  return rows.length > 0 && rows[0].ph === true;
}

function mapPlanifTipoRow(r) {
  return { id: r.id, nombre: r.nombre, createdAt: r.created_at?.toISOString?.() ?? r.created_at };
}
function mapPlanifMaqRow(r) {
  return { id: r.id, nombre: r.nombre, createdAt: r.created_at?.toISOString?.() ?? r.created_at };
}
function mapPlanifEjercicioRow(r) {
  let sd = r.series_detalle;
  if (sd && typeof sd === 'string') {
    try {
      sd = JSON.parse(sd);
    } catch {
      sd = null;
    }
  }
  return {
    id: r.id,
    nombre: r.nombre,
    descripcion: r.descripcion || '',
    tipoId: r.tipo_id,
    maquinaId: r.maquina_id,
    maquinaSecundariaId: r.maquina_secundaria_id ?? null,
    modoSeries: r.modo_series,
    unidad: r.unidad,
    valor: r.valor,
    numSeries: r.num_series != null ? Number(r.num_series) : 3,
    seriesDetalle: Array.isArray(sd) ? sd : null,
    createdAt: r.created_at?.toISOString?.() ?? r.created_at,
  };
}
function mapPlanifPlanRow(r) {
  return {
    id: r.id,
    nombre: r.nombre,
    descripcion: r.descripcion || '',
    createdAt: r.created_at?.toISOString?.() ?? r.created_at,
  };
}

app.get('/api/planificacion/tipos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rows } = await db.query(
      'SELECT * FROM planificacion_tipo_ejercicio WHERE sucursal_id = $1 ORDER BY nombre',
      [sid]
    );
    res.json(rows.map(mapPlanifTipoRow));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/planificacion/tipos', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const nombre = String((req.body || {}).nombre || '').trim();
    if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
    const id = crypto.randomUUID();
    await db.query(
      'INSERT INTO planificacion_tipo_ejercicio (id, sucursal_id, nombre) VALUES ($1, $2, $3)',
      [id, sid, nombre]
    );
    const { rows } = await db.query('SELECT * FROM planificacion_tipo_ejercicio WHERE id = $1', [id]);
    res.status(201).json(mapPlanifTipoRow(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/planificacion/tipos/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rowCount } = await db.query(
      'DELETE FROM planificacion_tipo_ejercicio WHERE id = $1 AND sucursal_id = $2',
      [req.params.id, sid]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'No encontrado' });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/planificacion/maquinas', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rows } = await db.query(
      'SELECT * FROM planificacion_maquina WHERE sucursal_id = $1 ORDER BY nombre',
      [sid]
    );
    res.json(rows.map(mapPlanifMaqRow));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/planificacion/maquinas', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const nombre = String((req.body || {}).nombre || '').trim();
    if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
    const id = crypto.randomUUID();
    await db.query(
      'INSERT INTO planificacion_maquina (id, sucursal_id, nombre) VALUES ($1, $2, $3)',
      [id, sid, nombre]
    );
    const { rows } = await db.query('SELECT * FROM planificacion_maquina WHERE id = $1', [id]);
    res.status(201).json(mapPlanifMaqRow(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/planificacion/maquinas/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rowCount } = await db.query(
      'DELETE FROM planificacion_maquina WHERE id = $1 AND sucursal_id = $2',
      [req.params.id, sid]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'No encontrado' });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/planificacion/ejercicios', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rows } = await db.query(
      'SELECT * FROM planificacion_ejercicio WHERE sucursal_id = $1 ORDER BY nombre',
      [sid]
    );
    res.json(rows.map(mapPlanifEjercicioRow));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/planificacion/ejercicios', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const b = req.body || {};
    const nombre = String(b.nombre || '').trim();
    if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
    const modoSeries = b.modoSeries === 'serie_1_2_3' ? 'serie_1_2_3' : 'tres_iguales';
    let unidad = null;
    let valor = null;
    let numSeries = 3;
    let seriesDetalle = null;
    if (modoSeries === 'tres_iguales') {
      unidad = b.unidad === 'cantidad' ? 'cantidad' : 'duracion';
      valor = String(b.valor || '').trim();
      if (!valor) return res.status(400).json({ error: 'Indicá duración o cantidad' });
      numSeries = Math.min(10, Math.max(1, parseInt(b.numSeries, 10) || 3));
    } else {
      const arr = Array.isArray(b.seriesDetalle) ? b.seriesDetalle : [];
      if (arr.length !== 3) {
        return res.status(400).json({ error: 'Modo serie 1, 2 y 3: cargá exactamente 3 series' });
      }
      seriesDetalle = arr.map((x) => ({
        unidad: x.unidad === 'cantidad' ? 'cantidad' : 'duracion',
        valor: String(x.valor || '').trim(),
      }));
      if (seriesDetalle.some((x) => !x.valor)) {
        return res.status(400).json({ error: 'Cada serie necesita duración o cantidad' });
      }
    }
    const id = crypto.randomUUID();
    const descripcion = String(b.descripcion || '').trim();
    const tipoId = b.tipoId || null;
    const maquinaId = b.maquinaId || null;
    const maquinaSecundariaId = b.maquinaSecundariaId || null;
    await db.query(
      `INSERT INTO planificacion_ejercicio (
        id, sucursal_id, nombre, descripcion, tipo_id, maquina_id, maquina_secundaria_id, modo_series, unidad, valor, num_series, series_detalle
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        sid,
        nombre,
        descripcion,
        tipoId,
        maquinaId,
        maquinaSecundariaId,
        modoSeries,
        unidad,
        valor,
        modoSeries === 'tres_iguales' ? numSeries : null,
        seriesDetalle ? JSON.stringify(seriesDetalle) : null,
      ]
    );
    const { rows } = await db.query('SELECT * FROM planificacion_ejercicio WHERE id = $1', [id]);
    res.status(201).json(mapPlanifEjercicioRow(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/planificacion/ejercicios/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rows: ex } = await db.query(
      'SELECT * FROM planificacion_ejercicio WHERE id = $1 AND sucursal_id = $2',
      [req.params.id, sid]
    );
    if (ex.length === 0) return res.status(404).json({ error: 'No encontrado' });
    const b = req.body || {};
    const modoSeries = b.modoSeries === 'serie_1_2_3' ? 'serie_1_2_3' : b.modoSeries === 'tres_iguales' ? 'tres_iguales' : ex[0].modo_series;
    let unidad = ex[0].unidad;
    let valor = ex[0].valor;
    let numSeries = ex[0].num_series;
    let seriesDetalle = ex[0].series_detalle;
    if (modoSeries === 'tres_iguales') {
      unidad = b.unidad === 'cantidad' ? 'cantidad' : b.unidad === 'duracion' ? 'duracion' : unidad;
      if (b.valor !== undefined) valor = String(b.valor).trim();
      if (b.numSeries !== undefined) numSeries = Math.min(10, Math.max(1, parseInt(b.numSeries, 10) || 3));
      seriesDetalle = null;
    } else {
      if (Array.isArray(b.seriesDetalle) && b.seriesDetalle.length === 3) {
        seriesDetalle = JSON.stringify(
          b.seriesDetalle.map((x) => ({
            unidad: x.unidad === 'cantidad' ? 'cantidad' : 'duracion',
            valor: String(x.valor || '').trim(),
          }))
        );
      } else {
        const sd = ex[0].series_detalle;
        seriesDetalle =
          sd == null ? null : typeof sd === 'string' ? sd : JSON.stringify(sd);
      }
      unidad = null;
      valor = null;
      numSeries = null;
    }
    const sdParam =
      seriesDetalle == null ? null : typeof seriesDetalle === 'string' ? seriesDetalle : JSON.stringify(seriesDetalle);
    await db.query(
      `UPDATE planificacion_ejercicio SET
        nombre = COALESCE($1, nombre),
        descripcion = COALESCE($2, descripcion),
        tipo_id = $3,
        maquina_id = $4,
        maquina_secundaria_id = $5,
        modo_series = $6,
        unidad = $7,
        valor = $8,
        num_series = $9,
        series_detalle = $10::jsonb
      WHERE id = $11 AND sucursal_id = $12`,
      [
        b.nombre !== undefined ? String(b.nombre).trim() : null,
        b.descripcion !== undefined ? String(b.descripcion).trim() : null,
        b.tipoId !== undefined ? b.tipoId || null : ex[0].tipo_id,
        b.maquinaId !== undefined ? b.maquinaId || null : ex[0].maquina_id,
        b.maquinaSecundariaId !== undefined ? b.maquinaSecundariaId || null : ex[0].maquina_secundaria_id,
        modoSeries,
        unidad,
        valor,
        modoSeries === 'tres_iguales' ? numSeries : null,
        sdParam,
        req.params.id,
        sid,
      ]
    );
    const { rows } = await db.query('SELECT * FROM planificacion_ejercicio WHERE id = $1', [req.params.id]);
    res.json(mapPlanifEjercicioRow(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/planificacion/ejercicios/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rowCount } = await db.query(
      'DELETE FROM planificacion_ejercicio WHERE id = $1 AND sucursal_id = $2',
      [req.params.id, sid]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'No encontrado' });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/** Planificación por fecha concreta (YYYY-MM-DD): cada día puede tener secuencia distinta */
function parseFechaPlanifParam(s) {
  if (!s || typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  return s;
}

app.get('/api/planificacion/fechas/:fecha', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const fecha = parseFechaPlanifParam(req.params.fecha);
    if (!fecha) return res.status(400).json({ error: 'Fecha inválida (usar YYYY-MM-DD)' });
    const { rows } = await db.query(
      `SELECT i.*, e.nombre AS ejercicio_nombre
       FROM planificacion_dia_item i
       JOIN planificacion_ejercicio e ON e.id = i.ejercicio_id
       WHERE i.sucursal_id = $1 AND i.fecha = $2::date
       ORDER BY i.orden ASC`,
      [sid, fecha]
    );
    res.json({
      fecha,
      items: rows.map((it) => ({
        id: it.id,
        fecha: it.fecha instanceof Date ? it.fecha.toISOString().slice(0, 10) : String(it.fecha).slice(0, 10),
        orden: it.orden,
        ejercicioId: it.ejercicio_id,
        ejercicioNombre: it.ejercicio_nombre,
        notas: it.notas || '',
      })),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/planificacion/fechas/:fecha/items', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const fecha = parseFechaPlanifParam(req.params.fecha);
    if (!fecha) return res.status(400).json({ error: 'Fecha inválida (usar YYYY-MM-DD)' });
    const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM planificacion_dia_item WHERE sucursal_id = $1 AND fecha = $2::date', [sid, fecha]);
      let orden = 0;
      for (const it of items) {
        const ejId = it.ejercicioId || it.ejercicio_id;
        if (!ejId) continue;
        const { rows: ej } = await client.query(
          'SELECT id FROM planificacion_ejercicio WHERE id = $1 AND sucursal_id = $2',
          [ejId, sid]
        );
        if (ej.length === 0) continue;
        const iid = crypto.randomUUID();
        await client.query(
          'INSERT INTO planificacion_dia_item (id, sucursal_id, fecha, orden, ejercicio_id, notas) VALUES ($1, $2, $3::date, $4, $5, $6)',
          [iid, sid, fecha, orden++, ejId, String(it.notas || '').trim()]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    const { rows: out } = await db.query(
      `SELECT i.*, e.nombre AS ejercicio_nombre
       FROM planificacion_dia_item i
       JOIN planificacion_ejercicio e ON e.id = i.ejercicio_id
       WHERE i.sucursal_id = $1 AND i.fecha = $2::date
       ORDER BY i.orden ASC`,
      [sid, fecha]
    );
    res.json({
      items: out.map((it) => ({
        id: it.id,
        fecha: it.fecha instanceof Date ? it.fecha.toISOString().slice(0, 10) : String(it.fecha).slice(0, 10),
        orden: it.orden,
        ejercicioId: it.ejercicio_id,
        ejercicioNombre: it.ejercicio_nombre,
        notas: it.notas || '',
      })),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/** Notas de planificación por fecha (texto libre; mismo período que el calendario de clases). */
app.get('/api/planificacion/calendario-notas', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const desde = parseFechaPlanifParam(req.query.desde);
    const hasta = parseFechaPlanifParam(req.query.hasta);
    if (!desde || !hasta) return res.status(400).json({ error: 'Parámetros desde y hasta requeridos (YYYY-MM-DD)' });
    const { rows } = await db.query(
      `SELECT fecha::text AS fecha, texto FROM planificacion_calendario_nota
       WHERE sucursal_id = $1 AND fecha >= $2::date AND fecha <= $3::date`,
      [sid, desde, hasta]
    );
    const notas = {};
    for (const r of rows) {
      notas[r.fecha] = r.texto || '';
    }
    res.json({ notas });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/planificacion/calendario-notas/:fecha', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const fecha = parseFechaPlanifParam(req.params.fecha);
    if (!fecha) return res.status(400).json({ error: 'Fecha inválida (usar YYYY-MM-DD)' });
    const texto = String((req.body || {}).texto ?? '').trim();
    if (!texto) {
      await db.query(
        'DELETE FROM planificacion_calendario_nota WHERE sucursal_id = $1 AND fecha = $2::date',
        [sid, fecha]
      );
      return res.json({ ok: true, fecha, texto: '' });
    }
    const up = await db.query(
      `UPDATE planificacion_calendario_nota SET texto = $3, updated_at = NOW()
       WHERE sucursal_id = $1 AND fecha = $2::date`,
      [sid, fecha, texto]
    );
    if (up.rowCount === 0) {
      await db.query(
        `INSERT INTO planificacion_calendario_nota (id, sucursal_id, fecha, texto, updated_at)
         VALUES ($1, $2, $3::date, $4, NOW())`,
        [crypto.randomUUID(), sid, fecha, texto]
      );
    }
    res.json({ ok: true, fecha, texto });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/planificacion/planes', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rows } = await db.query(
      'SELECT * FROM planificacion_plan WHERE sucursal_id = $1 ORDER BY created_at DESC',
      [sid]
    );
    res.json(rows.map(mapPlanifPlanRow));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/planificacion/planes/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rows: pr } = await db.query(
      'SELECT * FROM planificacion_plan WHERE id = $1 AND sucursal_id = $2',
      [req.params.id, sid]
    );
    if (pr.length === 0) return res.status(404).json({ error: 'No encontrado' });
    const { rows: items } = await db.query(
      `SELECT i.*, e.nombre AS ejercicio_nombre
       FROM planificacion_plan_item i
       JOIN planificacion_ejercicio e ON e.id = i.ejercicio_id
       WHERE i.plan_id = $1
       ORDER BY i.orden ASC`,
      [req.params.id]
    );
    const plan = mapPlanifPlanRow(pr[0]);
    plan.items = items.map((it) => ({
      id: it.id,
      planId: it.plan_id,
      orden: it.orden,
      ejercicioId: it.ejercicio_id,
      ejercicioNombre: it.ejercicio_nombre,
      notas: it.notas || '',
    }));
    res.json(plan);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/planificacion/planes', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const b = req.body || {};
    const nombre = String(b.nombre || '').trim();
    if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
    const descripcion = String(b.descripcion || '').trim();
    const id = crypto.randomUUID();
    await db.query(
      'INSERT INTO planificacion_plan (id, sucursal_id, nombre, descripcion) VALUES ($1, $2, $3, $4)',
      [id, sid, nombre, descripcion]
    );
    const { rows } = await db.query('SELECT * FROM planificacion_plan WHERE id = $1', [id]);
    res.status(201).json(mapPlanifPlanRow(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/planificacion/planes/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const b = req.body || {};
    const { rows } = await db.query(
      'UPDATE planificacion_plan SET nombre = COALESCE($1, nombre), descripcion = COALESCE($2, descripcion) WHERE id = $3 AND sucursal_id = $4 RETURNING *',
      [
        b.nombre !== undefined ? String(b.nombre).trim() : null,
        b.descripcion !== undefined ? String(b.descripcion).trim() : null,
        req.params.id,
        sid,
      ]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'No encontrado' });
    res.json(mapPlanifPlanRow(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/planificacion/planes/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rowCount } = await db.query(
      'DELETE FROM planificacion_plan WHERE id = $1 AND sucursal_id = $2',
      [req.params.id, sid]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'No encontrado' });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/planificacion/planes/:id/items', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Acceso de sucursal requerido' });
    if (!(await sucursalPlanificacionHabilitada(db, sid))) {
      return res.status(403).json({ error: 'Planificación no habilitada para esta sucursal' });
    }
    const { rows: pr } = await db.query(
      'SELECT id FROM planificacion_plan WHERE id = $1 AND sucursal_id = $2',
      [req.params.id, sid]
    );
    if (pr.length === 0) return res.status(404).json({ error: 'No encontrado' });
    const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM planificacion_plan_item WHERE plan_id = $1', [req.params.id]);
      let orden = 0;
      for (const it of items) {
        const ejId = it.ejercicioId || it.ejercicio_id;
        if (!ejId) continue;
        const { rows: ej } = await client.query(
          'SELECT id FROM planificacion_ejercicio WHERE id = $1 AND sucursal_id = $2',
          [ejId, sid]
        );
        if (ej.length === 0) continue;
        const iid = crypto.randomUUID();
        await client.query(
          `INSERT INTO planificacion_plan_item (id, plan_id, orden, ejercicio_id, notas) VALUES ($1, $2, $3, $4, $5)`,
          [iid, req.params.id, orden++, ejId, String(it.notas || '').trim()]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    const { rows: out } = await db.query(
      `SELECT i.*, e.nombre AS ejercicio_nombre
       FROM planificacion_plan_item i
       JOIN planificacion_ejercicio e ON e.id = i.ejercicio_id
       WHERE i.plan_id = $1 ORDER BY i.orden`,
      [req.params.id]
    );
    res.json({
      items: out.map((it) => ({
        id: it.id,
        planId: it.plan_id,
        orden: it.orden,
        ejercicioId: it.ejercicio_id,
        ejercicioNombre: it.ejercicio_nombre,
        notas: it.notas || '',
      })),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Portal alumno (sin auth: por token o por DNI) ---
function compareSemanaPortal(a, b) {
  return compararSemanas(a, b);
}

function goBackSemanasPortal(s, n) {
  let cur = s;
  for (let i = 0; i < n; i++) cur = semanaPortalAnterior(cur);
  return cur;
}

/** Normaliza "2026-5" → "2026-05" para comparar con YYYY-WW. */
function normalizarSemanaPortal(s) {
  const raw = String(s || '').trim();
  const m = raw.match(/^(\d{4})-(\d{1,2})$/);
  if (!m) return canonicalizarSemana(raw);
  const w = Number(m[2]);
  if (!Number.isFinite(w) || w < 1 || w > 53) return raw;
  return canonicalizarSemana(`${m[1]}-${String(w).padStart(2, '0')}`);
}

/** La más reciente de dos semanas YYYY-WW (misma convención que getSemanaActual). */
function semanaPortalLater(a, b) {
  return compareSemanaPortal(a, b) >= 0 ? a : b;
}

/** Semana ISO portal que contiene la fecha local (alineado con src/utils/date getSemanaFromDate). */
function getSemanaPortalDesdeDate(d) {
  return getSemanaPortalDesdeDateCanon(d);
}

/** Cantidad de semanas [a,b] inclusive en el calendario portal. */
function countSemanasPortalInclusive(a, b) {
  let n = 0;
  let w = a;
  while (compareSemanaPortal(w, b) <= 0) {
    n++;
    w = semanaPortalSiguiente(w);
  }
  return n;
}

/**
 * Primera semana en que tiene sentido acumular arrastre: la más temprana entre
 * primera inscripción a turno, primera recuperación y alta del alumno.
 */
async function getSemanaPrimeraActividadArrastre(db, alumnoId) {
  const { rows } = await db.query(
    `SELECT
       (SELECT MIN(semana_desde) FROM inscripciones_turno WHERE alumno_id = $1) AS ins_min,
       (SELECT MIN(semana) FROM recuperaciones WHERE alumno_id = $1) AS rec_min,
       (SELECT created_at FROM alumnos WHERE id = $1) AS created_at`,
    [alumnoId]
  );
  const r0 = rows[0] || {};
  const candidates = [];
  if (r0.ins_min) candidates.push(normalizarSemanaPortal(String(r0.ins_min)));
  if (r0.rec_min) candidates.push(normalizarSemanaPortal(String(r0.rec_min)));
  if (r0.created_at) {
    const d = r0.created_at instanceof Date ? r0.created_at : new Date(r0.created_at);
    const sw = getSemanaPortalDesdeDate(d);
    if (sw && /^\d{4}-\d{2}$/.test(sw)) candidates.push(sw);
  }
  if (candidates.length === 0) return null;
  return candidates.reduce((a, b) => (compareSemanaPortal(a, b) <= 0 ? a : b));
}

async function invalidateActividadArrastrePortal(db, alumnoId) {
  if (!alumnoId) return;
  await db.query('UPDATE alumnos SET actividad_arrastre_procesado_hasta = NULL WHERE id = $1', [alumnoId]);
}

function getFechaFromSemanaYDia(semana, diaSemana) {
  const [y, w] = String(semana || '').split('-').map(Number);
  if (!y || !w || Number.isNaN(Number(diaSemana))) return '';
  const jan1 = new Date(y, 0, 1);
  const dayOfJan1 = jan1.getDay();
  const mondayOffset = dayOfJan1 === 0 ? 6 : dayOfJan1 - 1;
  const mondayWeek1 = new Date(y, 0, 1 - mondayOffset);
  const d = new Date(mondayWeek1);
  d.setDate(d.getDate() + (w - 1) * 7 + Number(diaSemana));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getFechaHoraTurnoSemana(semana, diaSemana, hora) {
  const fecha = getFechaFromSemanaYDia(semana, diaSemana);
  if (!fecha) return null;
  return new Date(`${fecha}T${normalizarHora(hora)}:00-03:00`);
}

/** Plazos del portal en minutos. Si minutos_* es NULL (DB vieja), se deriva de horas_* × 60. */
function sucursalPlazosPortalMinutosDesdeRow(row) {
  const legLib = Math.max(0, Number(row?.horas_antes_liberar_clase ?? 0)) * 60;
  const legAnot = Math.max(0, Number(row?.horas_antes_anotarse_clase ?? 0)) * 60;
  const mLib = row?.minutos_antes_liberar_clase != null ? Math.max(0, Number(row.minutos_antes_liberar_clase)) : legLib;
  const mAnot = row?.minutos_antes_anotarse_clase != null ? Math.max(0, Number(row.minutos_antes_anotarse_clase)) : legAnot;
  return { minutosAntesLiberarClase: mLib, minutosAntesAnotarseClase: mAnot };
}

async function getPortalPlazosMinutos(db, sucursalId) {
  const { rows } = await db.query(
    `SELECT horas_antes_anotarse_clase, horas_antes_liberar_clase,
            minutos_antes_liberar_clase, minutos_antes_anotarse_clase
       FROM sucursales WHERE id = $1`,
    [sucursalId]
  );
  return sucursalPlazosPortalMinutosDesdeRow(rows[0] || {});
}

async function validarTiempoPortal(db, sucursalId, { accion, semana, turno }) {
  const turnoInicio = getFechaHoraTurnoSemana(semana, turno?.dia_semana, turno?.hora);
  if (!turnoInicio || Number.isNaN(turnoInicio.getTime())) return;
  const msRestantes = turnoInicio.getTime() - Date.now();
  if (msRestantes <= 0) {
    const error = new Error(
      accion === 'liberar'
        ? 'Esa clase ya empezó o ya pasó, no se puede liberar.'
        : 'Esa clase ya empezó o ya pasó, no te podés anotar.'
    );
    error.status = 400;
    throw error;
  }
  const { minutosAntesLiberarClase, minutosAntesAnotarseClase } = await getPortalPlazosMinutos(db, sucursalId);
  const minutosLimite = accion === 'liberar' ? minutosAntesLiberarClase : minutosAntesAnotarseClase;
  if (!minutosLimite || minutosLimite <= 0) return;
  if (msRestantes < minutosLimite * 60 * 1000) {
    const suf = minutosLimite === 1 ? 'minuto' : 'minutos';
    const error =
      accion === 'liberar'
        ? new Error(`Ya no se puede liberar con menos de ${minutosLimite} ${suf} de anticipación.`)
        : new Error(`Ya no se puede anotarse con menos de ${minutosLimite} ${suf} de anticipación.`);
    error.status = 400;
    throw error;
  }
}
// Resuelve alumno por token o por dni (+ sucursalId opcional). Retorna { alumno, sucursalId } o error.
async function resolveAlumnoPortal(db, { token, dni, sucursalId }) {
  if (token && token.trim()) {
    const { rows } = await db.query(
      'SELECT id, nombre, apellido, dni, telefono, fecha_nacimiento, sucursal_id, actividad_id, clases_para_recuperar, fecha_vencimiento_cuota, ficha_salud, ficha_salud_en FROM alumnos WHERE link_token = $1 AND activo IS DISTINCT FROM false',
      [token.trim()]
    );
    if (rows.length === 0) return { error: 404, message: 'Link inválido o expirado' };
    return { alumno: rows[0], sucursalId: rows[0].sucursal_id };
  }
  const dniNorm = normalizarDni(dni);
  if (!dniNorm || dniNorm.length < 6) return { error: 400, message: 'Ingresá tu DNI' };

  const selectAlumno = `SELECT id, nombre, apellido, dni, telefono, fecha_nacimiento, sucursal_id, actividad_id, clases_para_recuperar, fecha_vencimiento_cuota, ficha_salud, ficha_salud_en
     FROM alumnos
    WHERE regexp_replace(COALESCE(dni, ''), '[^0-9]', '', 'g') = $1
      AND activo IS DISTINCT FROM false`;

  const sid = (sucursalId || '').toString().trim();
  if (sid) {
    const { rows } = await db.query(`${selectAlumno} AND sucursal_id = $2 LIMIT 1`, [dniNorm, sid]);
    if (rows.length > 0) return { alumno: rows[0], sucursalId: rows[0].sucursal_id };

    // Link viejo / PWA con otra sede: si el DNI existe en una sola sede, lo dejamos entrar ahí.
    const { rows: otras } = await db.query(`${selectAlumno}`, [dniNorm]);
    if (otras.length === 1) return { alumno: otras[0], sucursalId: otras[0].sucursal_id };
    if (otras.length > 1) {
      const { rows: sucursales } = await db.query(
        'SELECT s.id, s.nombre_lugar FROM sucursales s WHERE s.id = ANY($1)',
        [otras.map((r) => r.sucursal_id)]
      );
      return { error: 400, sucursales, message: 'Hay varias sedes con ese DNI. Elegí tu sede.' };
    }
    return { error: 404, message: 'No encontramos un alumno con ese DNI en esta sede' };
  }

  const { rows } = await db.query(`${selectAlumno}`, [dniNorm]);
  if (rows.length === 0) return { error: 404, message: 'No encontramos un alumno con ese DNI' };
  if (rows.length === 1) return { alumno: rows[0], sucursalId: rows[0].sucursal_id };
  const { rows: sucursales } = await db.query(
    'SELECT s.id, s.nombre_lugar FROM sucursales s WHERE s.id = ANY($1)',
    [rows.map((r) => r.sucursal_id)]
  );
  return { error: 400, sucursales, message: 'Hay varias sedes con ese DNI. Elegí tu sede.' };
}

function normalizeHoraTurno(hora) {
  const m = String(hora || '').trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return '00:00';
  const h = Math.min(23, Math.max(0, parseInt(m[1], 10)));
  const min = Math.min(59, Math.max(0, parseInt(m[2], 10)));
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function slotKeyTurno(diaSemana, hora) {
  return `${diaSemana}|${normalizeHoraTurno(hora)}`;
}

async function getTurnosEnSlot(db, sucursalId, diaSemana, hora) {
  const horaNorm = normalizeHoraTurno(hora);
  const { rows } = await db.query(
    'SELECT * FROM turnos WHERE sucursal_id = $1 AND dia_semana = $2',
    [sucursalId, diaSemana]
  );
  return rows.filter((r) => normalizeHoraTurno(r.hora) === horaNorm);
}

async function mergeTurnoGroup(client, sucursalId, group) {
  if (group.length <= 1) return 0;
  const sorted = [...group].sort((a, b) => {
    const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
    const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });
  const canonical = sorted[0];
  const dups = sorted.slice(1);
  const mergedIds = new Set((canonical.alumno_ids || []).map((x) => String(x)));
  for (const d of dups) {
    for (const aid of d.alumno_ids || []) mergedIds.add(String(aid));
  }
  const cupo = Math.min(...sorted.map((t) => Number(t.cupo ?? 6)));
  const titulo = canonical.titulo || dups.find((d) => d.titulo)?.titulo || null;
  const profesorId = canonical.profesor_id || dups.find((d) => d.profesor_id)?.profesor_id || null;
  const destacado = sorted.some((t) => t.destacado === true);
  const canId = canonical.id;

  await client.query(
    `UPDATE turnos SET alumno_ids = $1, cupo = $2, titulo = COALESCE($3, titulo),
      profesor_id = COALESCE($4, profesor_id), destacado = $5
     WHERE id = $6 AND sucursal_id = $7`,
    [[...mergedIds], cupo, titulo, profesorId, destacado, canId, sucursalId]
  );

  for (const dup of dups) {
    const dupId = dup.id;
    await client.query(
      `UPDATE inscripciones_turno SET turno_id = $1
       WHERE turno_id = $2
         AND NOT EXISTS (
           SELECT 1 FROM inscripciones_turno i2
           WHERE i2.turno_id = $1 AND i2.alumno_id = inscripciones_turno.alumno_id
         )`,
      [canId, dupId]
    );
    await client.query('DELETE FROM inscripciones_turno WHERE turno_id = $1', [dupId]);

    await client.query('UPDATE recuperaciones SET turno_id = $1 WHERE turno_id = $2', [canId, dupId]);
    await client.query(
      `UPDATE liberaciones_semana SET turno_id = $1
       WHERE turno_id = $2
         AND NOT EXISTS (
           SELECT 1 FROM liberaciones_semana l2
           WHERE l2.turno_id = $1 AND l2.alumno_id = liberaciones_semana.alumno_id AND l2.semana = liberaciones_semana.semana
         )`,
      [canId, dupId]
    );
    await client.query('DELETE FROM liberaciones_semana WHERE turno_id = $1', [dupId]);
    await client.query('UPDATE asistencias SET turno_id = $1 WHERE turno_id = $2', [canId, dupId]);
    await client.query('UPDATE notificaciones SET turno_id = $1 WHERE turno_id = $2', [canId, dupId]);
    await client.query(
      `DELETE FROM recuperaciones r1 USING recuperaciones r2
       WHERE r1.turno_id = $1 AND r2.turno_id = $1
         AND r1.alumno_id = r2.alumno_id AND r1.semana = r2.semana AND r1.id > r2.id`,
      [canId]
    );
    await client.query('DELETE FROM turnos WHERE id = $1 AND sucursal_id = $2', [dupId, sucursalId]);
  }
  return dups.length;
}

/** Une turnos duplicados (mismo día + hora) en uno solo. Devuelve cuántos registros extra se eliminaron. */
async function unificarTurnosDuplicadosSucursal(db, sucursalId) {
  const { rows } = await db.query(
    'SELECT * FROM turnos WHERE sucursal_id = $1 ORDER BY created_at ASC NULLS LAST, id ASC',
    [sucursalId]
  );
  const groups = new Map();
  for (const r of rows) {
    const key = slotKeyTurno(r.dia_semana, r.hora);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  let merged = 0;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      merged += await mergeTurnoGroup(client, sucursalId, group);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  return merged;
}

/**
 * Cupo del horario (mínimo entre turnos del slot) y ocupación fusionada (fijas sin liberar + recuperaciones).
 */
async function asegurarInscripcionTurno(db, turnoId, alumnoId, semanaDesde, aPrueba = false) {
  const semana = canonicalizarSemana(semanaDesde);
  const { rows } = await db.query(
    'SELECT id FROM inscripciones_turno WHERE turno_id = $1 AND alumno_id = $2 LIMIT 1',
    [turnoId, alumnoId]
  );
  if (rows.length > 0) return rows[0].id;
  const id = crypto.randomUUID();
  await db.query(
    'INSERT INTO inscripciones_turno (id, turno_id, alumno_id, semana_desde, a_prueba, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
    [id, turnoId, alumnoId, semana, !!aPrueba]
  );
  return id;
}

async function ocupacionEfectivaSlotSemana(db, sucursalId, diaSemana, hora, semana, excludeLiberacionIds = []) {
  const turnos = await getTurnosEnSlot(db, sucursalId, diaSemana, hora);
  if (!turnos.length) return null;
  const exclude = new Set((excludeLiberacionIds || []).map((x) => String(x)));
  const cupo = Math.min(...turnos.map((t) => Number(t.cupo ?? 6)));
  const turnoIds = turnos.map((t) => t.id);

  const { rows: insRows } = await db.query(
    'SELECT turno_id, alumno_id, semana_desde FROM inscripciones_turno WHERE turno_id = ANY($1::text[])',
    [turnoIds]
  );
  const insMap = new Map(insRows.map((r) => [`${r.turno_id}:${r.alumno_id}`, r.semana_desde]));

  const { rows: libRows } = await db.query(
    'SELECT id, turno_id, alumno_id FROM liberaciones_semana WHERE turno_id = ANY($1::text[]) AND semana = ANY($2)',
    [turnoIds, semanasEquivalentes(semana)]
  );
  const libPorTurnoAlumno = new Set();
  for (const row of libRows) {
    if (exclude.has(String(row.id))) continue;
    libPorTurnoAlumno.add(`${row.turno_id}:${row.alumno_id}`);
  }

  const { rows: recRows } = await db.query(
    'SELECT id, alumno_id FROM recuperaciones WHERE turno_id = ANY($1::text[]) AND semana = ANY($2)',
    [turnoIds, semanasEquivalentes(semana)]
  );

  const candidateIds = new Set();
  for (const t of turnos) {
    for (const id of t.alumno_ids || []) candidateIds.add(String(id));
  }
  for (const r of recRows) candidateIds.add(String(r.alumno_id));

  let validAlumnoSet = new Set();
  if (candidateIds.size > 0) {
    const { rows: existRows } = await db.query(
      `SELECT id FROM alumnos
        WHERE sucursal_id = $1 AND id = ANY($2::text[]) AND activo IS DISTINCT FROM false`,
      [sucursalId, [...candidateIds]]
    );
    validAlumnoSet = new Set(existRows.map((r) => String(r.id)));
  }

  const fijosOcupados = new Set();
  for (const t of turnos) {
    for (const raw of t.alumno_ids || []) {
      const aid = String(raw);
      if (!validAlumnoSet.has(aid)) continue;
      const desde = insMap.get(`${t.id}:${aid}`);
      if (desde && !semanaDesdeAplica(desde, semana)) continue;
      if (libPorTurnoAlumno.has(`${t.id}:${aid}`)) continue;
      fijosOcupados.add(aid);
    }
  }
  const recIds = new Set();
  let recCount = 0;
  for (const r of recRows) {
    if (!validAlumnoSet.has(String(r.alumno_id))) continue;
    if (recIds.has(r.id)) continue;
    recIds.add(r.id);
    recCount += 1;
  }
  return { ocupacion: fijosOcupados.size + recCount, cupo, turnoIds };
}

/**
 * Cuerpos que ocupan cupo en un turno/semana (usa el horario completo del turno, no un registro duplicado).
 */
async function ocupacionEfectivaTurnoSemana(db, turnoId, semana, sucursalId, excludeLiberacionIds = []) {
  const { rows } = await db.query(
    'SELECT dia_semana, hora FROM turnos WHERE id = $1 AND sucursal_id = $2',
    [turnoId, sucursalId]
  );
  if (!rows.length) return null;
  const slot = await ocupacionEfectivaSlotSemana(
    db,
    sucursalId,
    rows[0].dia_semana,
    rows[0].hora,
    semana,
    excludeLiberacionIds
  );
  if (!slot) return null;
  return { ocupacion: slot.ocupacion, cupo: slot.cupo };
}

/**
 * Misma lógica que ocupacionEfectivaTurnoSemana pero con datos ya cargados (evita N queries).
 * Libera / recuperaciones por turno: arrays de filas { alumno_id }.
 */
function ocupacionEfectivaMemoria(turno, semana, insDesdePorTurnoAlumno, libRowsPorTurno, recRowsPorTurno, validAlumnoSet) {
  const ids = turno.alumno_ids || [];
  const tid = turno.id;
  const libRows = libRowsPorTurno.get(tid) || [];
  const libAlumnos = new Set(libRows.map((row) => String(row.alumno_id)));
  const recRows = recRowsPorTurno.get(tid) || [];
  const ocupados = new Set();
  for (const raw of ids) {
    const aid = String(raw);
    if (!validAlumnoSet.has(aid)) continue;
    const desde = insDesdePorTurnoAlumno.get(`${tid}:${aid}`);
    if (desde != null && !semanaDesdeAplica(desde, semana)) continue;
    if (!libAlumnos.has(aid)) ocupados.add(aid);
  }
  for (const r of recRows) {
    const aid = String(r.alumno_id);
    if (validAlumnoSet.has(aid)) ocupados.add(aid);
  }
  return ocupados.size;
}

async function computePortalPackWeek(db, alumno, semanaWRaw, turnoRows) {
  const semanaW = canonicalizarSemana(semanaWRaw);
  const { rows: insRows } = await db.query(
    'SELECT turno_id, alumno_id, semana_desde FROM inscripciones_turno WHERE alumno_id = $1',
    [alumno.id]
  );
  const insByTurno = new Map(insRows.map((r) => [r.turno_id, r]));
  const { rows: allLibRows } = await db.query(
    'SELECT id, turno_id, semana, created_at FROM liberaciones_semana WHERE alumno_id = $1 ORDER BY semana, created_at, id',
    [alumno.id]
  );
  const { rows: libCreditUseRows } = await db.query(
    "SELECT id, semana, created_at FROM recuperaciones WHERE alumno_id = $1 AND origen_credito = 'liberacion' ORDER BY semana, created_at, id",
    [alumno.id]
  );
  const consumedLiberacionCount = libCreditUseRows.length;
  const outstandingLiberacionIds = new Set(allLibRows.slice(consumedLiberacionCount).map((r) => r.id));
  const aliasesSemanaW = new Set(semanasEquivalentes(semanaW));
  const libRows = allLibRows.filter((r) => aliasesSemanaW.has(r.semana) || canonicalizarSemana(r.semana) === canonicalizarSemana(semanaW));
  const outstandingLibRows = libRows.filter((r) => outstandingLiberacionIds.has(r.id));
  const libByTurno = new Map(libRows.map((r) => [r.turno_id, r]));
  const candidatosClasesFijas = turnoRows.filter((t) => {
    const ids = t.alumno_ids || [];
    if (!ids.includes(alumno.id)) return false;
    const ins = insByTurno.get(t.id);
    return (!ins || semanaDesdeAplica(ins.semana_desde, semanaW)) && !libByTurno.has(t.id);
  });
  const clasesFijasSemana = dedupeTurnosPorFranjaHoraria(candidatosClasesFijas).length;
  const { rows: recRows } = await db.query(
    'SELECT id, turno_id, usa_credito, origen_credito FROM recuperaciones WHERE alumno_id = $1 AND semana = ANY($2)',
    [alumno.id, semanasEquivalentes(semanaW)]
  );
  return {
    clasesFijasSemana,
    recuperacionesSemana: recRows,
    liberacionesSemana: libRows,
    liberacionesPendientesSemana: outstandingLibRows,
    liberacionesPendientesTotales: outstandingLiberacionIds.size,
    inscripcionesByTurno: insByTurno,
  };
}

/**
 * Saldo de clases del plan no usadas en semanas anteriores a semanaVista (arrastre al inicio de esa semana).
 * Solo cuenta desde la semana que contiene hoy en adelante (sin arrastre retroactivo de semanas pasadas)
 * y desde la primera actividad del alumno (inscripción, recuperación o alta), la que sea más reciente.
 * Persiste en alumnos.actividad_arrastre_* para no recalcular todo en cada request.
 */
async function syncActividadArrastrePack(db, alumno, semanaVista, turnoRows, clasesPorSemana) {
  if (clasesPorSemana == null || !/^\d{4}-\d{2}$/.test(String(semanaVista).trim())) return 0;
  const sv = String(semanaVista).trim();
  const target = semanaPortalAnterior(sv);
  const semanaHoy = normalizarSemanaPortal(getSemanaActual());
  const { rows } = await db.query(
    'SELECT actividad_arrastre_saldo, actividad_arrastre_procesado_hasta FROM alumnos WHERE id = $1',
    [alumno.id]
  );
  if (!rows.length) return 0;
  const base = clasesPorSemana;
  let saldo = Math.max(0, Number(rows[0].actividad_arrastre_saldo ?? 0));
  let proc = rows[0].actividad_arrastre_procesado_hasta;

  const semanaPrimera = await getSemanaPrimeraActividadArrastre(db, alumno.id);
  const primeraN = semanaPrimera && /^\d{4}-\d{2}$/.test(normalizarSemanaPortal(semanaPrimera))
    ? normalizarSemanaPortal(semanaPrimera)
    : null;

  const wStart = goBackSemanasPortal(target, 104);
  let wInit;
  if (!primeraN) {
    wInit = semanaPortalSiguiente(target);
  } else {
    wInit = semanaPortalLater(wStart, primeraN);
    wInit = semanaPortalLater(wInit, semanaHoy);
  }

  const maxWeeksSpan =
    compareSemanaPortal(wInit, target) <= 0 ? countSemanasPortalInclusive(wInit, target) : 0;
  if (proc && primeraN && saldo > maxWeeksSpan * base + 1) {
    proc = null;
  }
  if (proc && primeraN && compareSemanaPortal(proc, semanaPortalAnterior(primeraN)) < 0) {
    proc = null;
  }

  if (proc && compareSemanaPortal(proc, target) > 0) {
    proc = null;
  }
  if (!proc) {
    saldo = 0;
    let w = wInit;
    while (compareSemanaPortal(w, target) <= 0) {
      const week = await computePortalPackWeek(db, alumno, w, turnoRows);
      const used = week.clasesFijasSemana + week.recuperacionesSemana.length;
      saldo = Math.max(0, saldo + base - used);
      w = semanaPortalSiguiente(w);
    }
    proc = target;
  } else {
    let w = semanaPortalSiguiente(proc);
    while (compareSemanaPortal(w, target) <= 0) {
      const desdeHoy = compareSemanaPortal(w, semanaHoy) >= 0;
      if (desdeHoy && (!primeraN || compareSemanaPortal(w, primeraN) >= 0)) {
        const week = await computePortalPackWeek(db, alumno, w, turnoRows);
        const used = week.clasesFijasSemana + week.recuperacionesSemana.length;
        saldo = Math.max(0, saldo + base - used);
      }
      proc = w;
      w = semanaPortalSiguiente(w);
    }
  }
  await db.query(
    'UPDATE alumnos SET actividad_arrastre_saldo = $1, actividad_arrastre_procesado_hasta = $2 WHERE id = $3',
    [saldo, proc, alumno.id]
  );
  return saldo;
}

async function getPortalRecuperacionContext(db, alumno, semanaVista, turnoRows) {
  const actividadId = alumno.actividad_id || null;
  let clasesPorSemana = null;
  if (actividadId) {
    const { rows: actividadRows } = await db.query(
      'SELECT clases_por_semana FROM actividades WHERE id = $1 AND sucursal_id = $2 LIMIT 1',
      [actividadId, alumno.sucursal_id]
    );
    if (actividadRows.length > 0 && actividadRows[0].clases_por_semana != null) {
      clasesPorSemana = Number(actividadRows[0].clases_por_semana);
    }
  }
  const pack = await computePortalPackWeek(db, alumno, semanaVista, turnoRows);
  return {
    clasesPorSemana,
    clasesFijasSemana: pack.clasesFijasSemana,
    recuperacionesSemana: pack.recuperacionesSemana,
    liberacionesSemana: pack.liberacionesSemana,
    liberacionesPendientesSemana: pack.liberacionesPendientesSemana,
    liberacionesPendientesTotales: pack.liberacionesPendientesTotales,
    inscripcionesByTurno: pack.inscripcionesByTurno,
    clasesParaRecuperar: Math.max(0, Number(alumno.clases_para_recuperar ?? 0)),
  };
}

async function getActividadClasesPorSemana(db, alumno) {
  const actividadId = alumno.actividad_id || null;
  if (!actividadId) return null;
  const { rows } = await db.query(
    'SELECT clases_por_semana FROM actividades WHERE id = $1 AND sucursal_id = $2 LIMIT 1',
    [actividadId, alumno.sucursal_id]
  );
  if (!rows.length || rows[0].clases_por_semana == null) return null;
  return Number(rows[0].clases_por_semana);
}

async function getPortalHistorialAsistencias(db, alumnoId, sucursalId) {
  const { rows } = await db.query(
    `SELECT asi.id, asi.turno_id, asi.semana, asi.estado, asi.created_at,
            t.dia_semana, t.hora, t.titulo
       FROM asistencias asi
       JOIN turnos t ON asi.turno_id = t.id AND t.sucursal_id = $2
      WHERE asi.alumno_id = $1 AND asi.estado IN ('asistio', 'no_asistio')
      ORDER BY asi.created_at DESC
      LIMIT 60`,
    [alumnoId, sucursalId]
  );
  return rows.map((r) => ({
    id: r.id,
    turnoId: r.turno_id,
    semana: r.semana,
    diaSemana: r.dia_semana,
    hora: r.hora,
    titulo: r.titulo || 'Clase',
    fecha: getFechaFromSemanaYDia(r.semana, r.dia_semana),
    estado: r.estado,
    createdAt: r.created_at?.toISOString?.() ?? r.created_at,
  }));
}

async function getClasesFijasActivasSemana(db, alumno, semanaVista) {
  const { rows: turnoRows } = await db.query(
    'SELECT id, dia_semana, hora, titulo, alumno_ids FROM turnos WHERE sucursal_id = $1',
    [alumno.sucursal_id]
  );
  const { rows: insRows } = await db.query(
    'SELECT turno_id, semana_desde FROM inscripciones_turno WHERE alumno_id = $1',
    [alumno.id]
  );
  const insByTurno = new Map(insRows.map((r) => [r.turno_id, r]));
  const candidatos = turnoRows.filter((t) => {
    const ids = t.alumno_ids || [];
    if (!ids.includes(alumno.id)) return false;
    const ins = insByTurno.get(t.id);
    return semanaDesdeAplica(ins?.semana_desde, semanaVista);
  });
  return dedupeTurnosPorFranjaHoraria(candidatos).length;
}

function alumnoActivoEnTurnoSemana(turno, alumnoId, semanaVista, insByTurnoAlumno) {
  const alumnoIds = turno.alumno_ids || [];
  if (!alumnoIds.includes(alumnoId)) return false;
  const ins = insByTurnoAlumno.get(`${turno.id}:${alumnoId}`);
  return semanaDesdeAplica(ins?.semana_desde, semanaVista);
}

/** Misma franja (día + hora + título): un solo turno representativo (id menor, estable). */
function dedupeTurnosPorFranjaHoraria(turnoRows) {
  const sorted = [...turnoRows].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const seen = new Set();
  const out = [];
  for (const r of sorted) {
    const hh = normalizarHora(r.hora);
    const tit = String(r.titulo || 'Clase').trim().toLowerCase();
    const key = `${Number(r.dia_semana)}|${hh}|${tit}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/**
 * Si en la DB hay varios turnos con el mismo día/hora/título y el mismo alumno anotado en todos,
 * el portal mostraría la misma franja repetida. Dejamos un representativo (id menor, estable).
 */
function dedupeTurnosClaseFijaAlumno(turnoRows, alumnoId, semanaVista, insByTurnoAlumno) {
  const activos = turnoRows.filter((r) => alumnoActivoEnTurnoSemana(r, alumnoId, semanaVista, insByTurnoAlumno));
  return dedupeTurnosPorFranjaHoraria(activos);
}

function getAlumnosActivosTurnoSemana(turno, semanaVista, insByTurnoAlumno) {
  const alumnoIds = turno.alumno_ids || [];
  return alumnoIds.filter((alumnoId) => {
    const ins = insByTurnoAlumno.get(`${turno.id}:${alumnoId}`);
    return semanaDesdeAplica(ins?.semana_desde, semanaVista);
  });
}

app.get('/api/alumno-portal', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const token = (req.query.token || '').toString().trim();
    const dni = (req.query.dni || '').toString().trim();
    const sucursalId = (req.query.sucursalId || '').toString().trim();
    const modo = (req.query.modo || 'fijo').toString().toLowerCase();
    const semanaParam = (req.query.semana || '').toString().trim();
    const esRecuperar = modo === 'recuperar';
    const semanaHoy = getSemanaActual();
    // Recuperar: siempre semana actual (ignoramos "próxima" si llega por query).
    const semanaVista = esRecuperar ? semanaHoy : canonicalizarSemana(semanaParam || semanaHoy);
    const resolved = await resolveAlumnoPortal(db, { token, dni, sucursalId });
    if (resolved.error) {
      if (resolved.sucursales) return res.status(400).json({ error: resolved.message, sucursales: resolved.sucursales });
      return res.status(resolved.error).json({ error: resolved.message });
    }
    const { alumno, sucursalId: sid } = resolved;
    const { rows: turnoRows } = await db.query('SELECT id, dia_semana, hora, titulo, alumno_ids, cupo, bloquear_recuperar FROM turnos WHERE sucursal_id = $1 ORDER BY dia_semana, hora', [sid]);
    const { rows: insRows } = await db.query(
      'SELECT turno_id, alumno_id, semana_desde FROM inscripciones_turno WHERE turno_id = ANY($1)',
      [turnoRows.map((r) => r.id)]
    );
    const { rows: horRows } = await db.query(
      `SELECT nombre_lugar, hora_inicio_manana, hora_fin_manana, hora_inicio_tarde, hora_fin_tarde,
              horarios_no_disponibles_por_dia,
              horas_antes_anotarse_clase, horas_antes_liberar_clase,
              minutos_antes_liberar_clase, minutos_antes_anotarse_clase
         FROM sucursales
        WHERE id = $1`,
      [sid]
    );
    const insByTurno = new Map(insRows.map((r) => [`${r.turno_id}:${r.alumno_id}`, r]));
    const insDesdePorTurnoAlumno = new Map(insRows.map((r) => [`${r.turno_id}:${r.alumno_id}`, r.semana_desde]));
    const { rows: validAlumnoRows } = await db.query(
      'SELECT id FROM alumnos WHERE sucursal_id = $1 AND activo IS DISTINCT FROM false',
      [sid]
    );
    const validAlumnoSet = new Set(validAlumnoRows.map((row) => String(row.id)));
    const hor = horRows[0] || {};
    const plazosPortal = sucursalPlazosPortalMinutosDesdeRow(hor);
    const manana = generarHorasDesdeHasta(hor.hora_inicio_manana || '07:00', hor.hora_fin_manana || '12:00');
    const tarde = generarHorasDesdeHasta(hor.hora_inicio_tarde || '16:00', hor.hora_fin_tarde || '21:00');
    const horasValidas = [...manana, ...tarde];
    const semanaCierres = esRecuperar && semanaVista ? semanaVista : getSemanaActual();
    const desdeCi = getFechaFromSemanaYDiaServer(semanaCierres, 0);
    const hastaCi = getFechaFromSemanaYDiaServer(semanaCierres, 5);
    const cierresPorFecha = {};
    if (desdeCi && hastaCi) {
      const { rows: cierreRows } = await db.query(
        `SELECT fecha::text AS fecha, cerrar_todo, horas_cerradas FROM cierre_dia_calendario
         WHERE sucursal_id = $1 AND fecha >= $2::date AND fecha <= $3::date`,
        [sid, desdeCi, hastaCi]
      );
      for (const cr of cierreRows) {
        const fk = String(cr.fecha).slice(0, 10);
        cierresPorFecha[fk] = {
          cerrarTodo: cr.cerrar_todo === true,
          horasCerradas: parseHorasCerradasRow(cr),
        };
      }
    }
    const actividadNombre = alumno.actividad_id
      ? (await db.query('SELECT nombre FROM actividades WHERE id = $1 AND sucursal_id = $2 LIMIT 1', [alumno.actividad_id, sid])).rows[0]?.nombre || ''
      : '';
    const historialAsistencias = await getPortalHistorialAsistencias(db, alumno.id, sid);
    const semanaParaClasesFijas = esRecuperar && semanaVista ? semanaVista : getSemanaActual();
    const clasesFijas = dedupeTurnosClaseFijaAlumno(turnoRows, alumno.id, semanaParaClasesFijas, insByTurno).map((r) => ({
      id: r.id,
      diaSemana: r.dia_semana,
      hora: r.hora,
      titulo: r.titulo || 'Clase',
    }));
    let turnos;
    let recuperacionStats = null;
    if (esRecuperar && semanaVista) {
      const ctx = await getPortalRecuperacionContext(db, alumno, semanaVista, turnoRows);
      const arrastrePack =
        ctx.clasesPorSemana != null
          ? await syncActividadArrastrePack(db, alumno, semanaVista, turnoRows, ctx.clasesPorSemana)
          : 0;
      const cupoPackSemana = ctx.clasesPorSemana != null ? ctx.clasesPorSemana + arrastrePack : null;
      const recRows = ctx.recuperacionesSemana;
      const turnoIdsAll = turnoRows.map((row) => row.id);
      const { rows: libAll } = await db.query(
        'SELECT turno_id, alumno_id FROM liberaciones_semana WHERE turno_id = ANY($1) AND semana = ANY($2)',
        [turnoIdsAll, semanasEquivalentes(semanaVista)]
      );
      const { rows: recAll } = await db.query(
        'SELECT turno_id, alumno_id FROM recuperaciones WHERE turno_id = ANY($1) AND semana = ANY($2)',
        [turnoIdsAll, semanasEquivalentes(semanaVista)]
      );
      const libRowsPorTurno = new Map();
      for (const row of libAll) {
        const tid = row.turno_id;
        if (!libRowsPorTurno.has(tid)) libRowsPorTurno.set(tid, []);
        libRowsPorTurno.get(tid).push(row);
      }
      const recRowsPorTurno = new Map();
      for (const row of recAll) {
        const tid = row.turno_id;
        if (!recRowsPorTurno.has(tid)) recRowsPorTurno.set(tid, []);
        recRowsPorTurno.get(tid).push(row);
      }
      const recByTurno = new Map(recRows.map((r) => [r.turno_id, r]));
      const libByTurno = new Map(ctx.liberacionesSemana.map((r) => [r.turno_id, r]));
      turnos = turnoRows.map((r) => {
        const cupo = r.cupo != null ? Number(r.cupo) : 6;
        const rec = recByTurno.get(r.id);
        const liberacion = libByTurno.get(r.id);
        const esClaseFija = alumnoActivoEnTurnoSemana(r, alumno.id, semanaVista, insByTurno);
        const inscriptos = ocupacionEfectivaMemoria(
          r,
          semanaVista,
          insDesdePorTurnoAlumno,
          libRowsPorTurno,
          recRowsPorTurno,
          validAlumnoSet
        );
        return {
          id: r.id,
          diaSemana: r.dia_semana,
          hora: r.hora,
          titulo: r.titulo || '',
          cupo,
          inscriptos,
          yaInscripto: !!rec,
          esClaseFija,
          claseLiberada: !!liberacion,
          bloquearRecuperar: !!r.bloquear_recuperar,
          ...(liberacion && { liberacionId: liberacion.id }),
          ...(rec && { recuperacionId: rec.id, usaCredito: !!rec.usa_credito }),
        };
      });
      const clasesUsadasSemana = ctx.clasesFijasSemana + recRows.length;
      recuperacionStats = {
        clasesPorSemana: ctx.clasesPorSemana,
        actividadArrastrePack: arrastrePack,
        cupoPackSemana,
        clasesFijasSemana: ctx.clasesFijasSemana,
        recuperacionesSemana: recRows.length,
        clasesUsadasSemana,
        clasesParaRecuperar: ctx.clasesParaRecuperar,
        clasesDisponiblesSemana:
          ctx.clasesPorSemana == null
            ? null
            : Math.max(0, (ctx.clasesPorSemana + arrastrePack) + ctx.clasesParaRecuperar - clasesUsadasSemana),
      };
    } else {
      const semanaFija = semanaVista || getSemanaActual();
      const turnoIdsAll = turnoRows.map((row) => row.id);
      const { rows: libAllFijo } = await db.query(
        'SELECT turno_id, alumno_id FROM liberaciones_semana WHERE turno_id = ANY($1) AND semana = ANY($2)',
        [turnoIdsAll, semanasEquivalentes(semanaFija)]
      );
      const { rows: recAllFijo } = await db.query(
        'SELECT turno_id, alumno_id FROM recuperaciones WHERE turno_id = ANY($1) AND semana = ANY($2)',
        [turnoIdsAll, semanasEquivalentes(semanaFija)]
      );
      const libRowsPorTurnoFijo = new Map();
      for (const row of libAllFijo) {
        if (!libRowsPorTurnoFijo.has(row.turno_id)) libRowsPorTurnoFijo.set(row.turno_id, []);
        libRowsPorTurnoFijo.get(row.turno_id).push(row);
      }
      const recRowsPorTurnoFijo = new Map();
      for (const row of recAllFijo) {
        if (!recRowsPorTurnoFijo.has(row.turno_id)) recRowsPorTurnoFijo.set(row.turno_id, []);
        recRowsPorTurnoFijo.get(row.turno_id).push(row);
      }
      turnos = turnoRows.map((r) => {
        const cupo = r.cupo != null ? Number(r.cupo) : 6;
        const inscriptos = ocupacionEfectivaMemoria(
          r,
          semanaFija,
          insDesdePorTurnoAlumno,
          libRowsPorTurnoFijo,
          recRowsPorTurnoFijo,
          validAlumnoSet
        );
        return {
          id: r.id,
          diaSemana: r.dia_semana,
          hora: r.hora,
          titulo: r.titulo || '',
          cupo,
          inscriptos,
          yaInscripto: alumnoActivoEnTurnoSemana(r, alumno.id, semanaFija, insByTurno),
        };
      });
    }
    const payload = {
      alumno: {
        id: alumno.id,
        nombre: alumno.nombre,
        apellido: alumno.apellido,
        fechaVencimientoCuota: alumno.fecha_vencimiento_cuota?.toISOString?.().slice(0, 10) ?? alumno.fecha_vencimiento_cuota ?? '',
        telefono: alumno.telefono || '',
        fechaNacimiento: alumno.fecha_nacimiento?.toISOString?.().slice(0, 10) ?? (alumno.fecha_nacimiento ? String(alumno.fecha_nacimiento).slice(0, 10) : ''),
        clasesParaRecuperar: Math.max(0, Number(alumno.clases_para_recuperar ?? 0)),
        actividadNombre,
        fichaSalud: fichaSaludDesdeFila(alumno),
      },
      turnos,
      clasesFijas,
      historialAsistencias,
      sucursalId: sid,
      sucursalNombre: hor.nombre_lugar || '',
      modo: esRecuperar ? 'recuperar' : 'fijo',
      ...(esRecuperar && semanaVista && { semanaVista }),
      ...(recuperacionStats ? { recuperacionStats } : {}),
      horarios: {
        horaInicioManana: hor.hora_inicio_manana || '07:00',
        horaFinManana: hor.hora_fin_manana || '12:00',
        horaInicioTarde: hor.hora_inicio_tarde || '16:00',
        horaFinTarde: hor.hora_fin_tarde || '21:00',
        horariosNoDisponiblesPorDia: normalizarHorariosNoDisponiblesPorDia(hor.horarios_no_disponibles_por_dia, horasValidas),
        minutosAntesLiberarClase: plazosPortal.minutosAntesLiberarClase,
        minutosAntesAnotarseClase: plazosPortal.minutosAntesAnotarseClase,
      },
      cierresPorFecha,
    };
    res.json(payload);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/alumno-portal/ficha-salud', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { token, dni, sucursalId, ficha } = req.body || {};
    const resolved = await resolveAlumnoPortal(db, {
      token: (token || '').toString().trim(),
      dni: (dni || '').toString().trim(),
      sucursalId: (sucursalId || '').toString().trim(),
    });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const normalizada = normalizarFichaSalud(ficha);
    const faltan = faltantesFichaSalud(normalizada);
    if (faltan.length > 0) return res.status(400).json({ error: faltan[0] });
    const alumno = resolved.alumno;
    const { rows } = await db.query(
      `UPDATE alumnos
          SET ficha_salud = $1::jsonb, ficha_salud_en = NOW()
        WHERE id = $2 AND sucursal_id = $3
        RETURNING ficha_salud, ficha_salud_en`,
      [JSON.stringify(normalizada), alumno.id, alumno.sucursal_id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Alumno no encontrado' });
    const guardada = fichaSaludDesdeFila(rows[0]);
    try {
      await db.query(
        'INSERT INTO notificaciones (id, sucursal_id, tipo, alumno_id, turno_id) VALUES ($1, $2, $3, $4, NULL)',
        [crypto.randomUUID(), alumno.sucursal_id, 'ficha', alumno.id]
      );
      const avisos = textosAvisosFicha(guardada);
      const nombre = [alumno.apellido, alumno.nombre].filter(Boolean).join(', ');
      queuePushToSucursal(db, alumno.sucursal_id, {
        title: avisos.length ? 'Ficha para revisar' : 'Ficha de salud cargada',
        body: avisos.length
          ? `${nombre} cargó la ficha. ${avisos.slice(0, 3).join(' · ')}`
          : `${nombre} cargó la ficha de salud.`,
        url: '/fichas',
      });
    } catch (err) {
      console.error('Aviso de ficha:', err.message);
    }
    res.json({ ok: true, fichaSalud: guardada });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Evento Savia: clase de cierre en la playa ---
app.get('/api/alumno-portal/evento-cierre', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const token = (req.query.token || '').toString().trim();
    const dni = (req.query.dni || '').toString().trim();
    const sucursalId = (req.query.sucursalId || '').toString().trim();
    const resolved = await resolveAlumnoPortal(db, { token, dni, sucursalId });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const alumno = resolved.alumno;
    if (!(await esSucursalSavia(db, alumno.sucursal_id))) {
      return res.json({ visible: false, evento: null });
    }
    if (!alumnoVeEventoCierre(alumno.dni)) {
      return res.json({ visible: false, evento: null });
    }
    const { rows } = await db.query(
      `SELECT id, sena_pagada FROM evento_inscripciones
        WHERE sucursal_id = $1 AND evento_id = $2 AND alumno_id = $3
        LIMIT 1`,
      [alumno.sucursal_id, EVENTO_CIERRE.id, alumno.id]
    );
    const link = await senaLinkEvento(db, alumno.sucursal_id);
    res.json({ visible: true, evento: payloadEventoPublico(link, rows[0] || null) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/alumno-portal/evento-cierre/anotarse', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { token, dni, sucursalId } = req.body || {};
    const resolved = await resolveAlumnoPortal(db, {
      token: (token || '').toString().trim(),
      dni: (dni || '').toString().trim(),
      sucursalId: (sucursalId || '').toString().trim(),
    });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const alumno = resolved.alumno;
    if (!(await esSucursalSavia(db, alumno.sucursal_id))) {
      return res.status(403).json({ error: 'Este evento no está disponible en tu sede.' });
    }
    if (!alumnoVeEventoCierre(alumno.dni)) {
      return res.status(403).json({ error: 'Todavía no está abierto el evento para tu cuenta.' });
    }
    if (!eventoInscripcionesAbiertas()) {
      return res.status(403).json({ error: mensajeEventoInscripcionesCerradas() });
    }
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO evento_inscripciones (id, sucursal_id, evento_id, alumno_id, sena_pagada, anotado_por)
       VALUES ($1, $2, $3, $4, false, 'alumno')
       ON CONFLICT (sucursal_id, evento_id, alumno_id) DO NOTHING`,
      [id, alumno.sucursal_id, EVENTO_CIERRE.id, alumno.id]
    );
    const { rows } = await db.query(
      `SELECT id, sena_pagada FROM evento_inscripciones
        WHERE sucursal_id = $1 AND evento_id = $2 AND alumno_id = $3
        LIMIT 1`,
      [alumno.sucursal_id, EVENTO_CIERRE.id, alumno.id]
    );
    const link = await senaLinkEvento(db, alumno.sucursal_id);
    res.json({ ok: true, evento: payloadEventoPublico(link, rows[0] || null) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/public/evento-cierre', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = String(req.query.sucursalId || '').trim();
    if (!sid) return res.status(400).json({ error: 'Falta la sede.' });
    if (!(await esSucursalSavia(db, sid))) {
      return res.status(404).json({ error: 'Evento no disponible.' });
    }
    const { rows: brand } = await db.query(
      'SELECT nombre_lugar FROM sucursales WHERE id = $1',
      [sid]
    );
    const link = await senaLinkEvento(db, sid);
    res.json({
      ok: true,
      sucursalId: sid,
      nombreLugar: brand[0]?.nombre_lugar || 'Savia',
      evento: payloadEventoPublico(link, null),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/public/evento-cierre/invitar', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = String(req.body?.sucursalId || '').trim();
    const nombre = String(req.body?.nombre || '').trim();
    const apellido = String(req.body?.apellido || '').trim();
    const dniNorm = normalizarDni(req.body?.dni);
    if (!sid) return res.status(400).json({ error: 'Falta la sede.' });
    if (!(await esSucursalSavia(db, sid))) {
      return res.status(404).json({ error: 'Evento no disponible.' });
    }
    if (!nombre || !apellido) return res.status(400).json({ error: 'Completá nombre y apellido.' });
    if (!dniNorm || dniNorm.length < 6) return res.status(400).json({ error: 'Ingresá un DNI válido.' });
    if (!eventoInscripcionesAbiertas()) {
      return res.status(403).json({ error: mensajeEventoInscripcionesCerradas() });
    }

    const link = await senaLinkEvento(db, sid);

    // Si ya es alumno de la sede, lo anotamos como alumno (no como invitado externo).
    const { rows: alumnoRows } = await db.query(
      `SELECT id FROM alumnos
        WHERE sucursal_id = $1
          AND activo IS DISTINCT FROM false
          AND regexp_replace(COALESCE(dni, ''), '[^0-9]', '', 'g') = $2
        LIMIT 1`,
      [sid, dniNorm]
    );
    if (alumnoRows.length) {
      const alumnoId = alumnoRows[0].id;
      const id = crypto.randomUUID();
      await db.query(
        `INSERT INTO evento_inscripciones (id, sucursal_id, evento_id, alumno_id, sena_pagada, anotado_por)
         VALUES ($1, $2, $3, $4, false, 'alumno')
         ON CONFLICT (sucursal_id, evento_id, alumno_id) DO NOTHING`,
        [id, sid, EVENTO_CIERRE.id, alumnoId]
      );
      const { rows: insc } = await db.query(
        `SELECT id, sena_pagada FROM evento_inscripciones
          WHERE sucursal_id = $1 AND evento_id = $2 AND alumno_id = $3 LIMIT 1`,
        [sid, EVENTO_CIERRE.id, alumnoId]
      );
      return res.json({
        ok: true,
        tipo: 'alumno',
        evento: payloadEventoPublico(link, insc[0] || null),
      });
    }

    const { rows: existingInv } = await db.query(
      `SELECT id, sena_pagada FROM evento_invitados
        WHERE sucursal_id = $1 AND evento_id = $2 AND dni = $3
        LIMIT 1`,
      [sid, EVENTO_CIERRE.id, dniNorm]
    );
    if (existingInv.length) {
      return res.json({
        ok: true,
        tipo: 'invitado',
        yaAnotado: true,
        evento: {
          ...payloadEventoPublico(link, existingInv[0]),
          nombre,
          apellido,
          dni: dniNorm,
        },
      });
    }

    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO evento_invitados (id, sucursal_id, evento_id, nombre, apellido, dni, sena_pagada)
       VALUES ($1, $2, $3, $4, $5, $6, false)`,
      [id, sid, EVENTO_CIERRE.id, nombre, apellido, dniNorm]
    );
    res.json({
      ok: true,
      tipo: 'invitado',
      yaAnotado: false,
      evento: {
        ...payloadEventoPublico(link, { id, sena_pagada: false }),
        nombre,
        apellido,
        dni: dniNorm,
      },
    });
  } catch (e) {
    console.error(e);
    if (e?.code === '23505') {
      return res.status(409).json({ error: 'Ese DNI ya está anotado al evento.' });
    }
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/evento-cierre', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(401).json({ error: 'No autorizado' });
    if (!(await esSucursalSavia(db, sid))) {
      return res.status(404).json({ error: 'Evento no disponible en esta sede.' });
    }
    const link = await senaLinkEvento(db, sid);
    const { rows: anotados } = await db.query(
      `SELECT e.id, e.sena_pagada, e.anotado_por, e.created_at,
              a.id AS alumno_id, a.nombre, a.apellido, a.dni, a.telefono
         FROM evento_inscripciones e
         JOIN alumnos a ON a.id = e.alumno_id
        WHERE e.sucursal_id = $1 AND e.evento_id = $2
        ORDER BY a.apellido ASC, a.nombre ASC`,
      [sid, EVENTO_CIERRE.id]
    );
    const { rows: invitados } = await db.query(
      `SELECT id, nombre, apellido, dni, sena_pagada, created_at
         FROM evento_invitados
        WHERE sucursal_id = $1 AND evento_id = $2
        ORDER BY apellido ASC, nombre ASC`,
      [sid, EVENTO_CIERRE.id]
    );
    const { rows: todos } = await db.query(
      `SELECT a.id, a.nombre, a.apellido, a.dni, a.telefono
         FROM alumnos a
        WHERE a.sucursal_id = $1 AND a.activo IS DISTINCT FROM false
        ORDER BY a.apellido ASC, a.nombre ASC`,
      [sid]
    );
    const idsAnotados = new Set(anotados.map((r) => r.alumno_id));
    const faltan = todos.filter((a) => !idsAnotados.has(a.id));
    const alumnosPagaron = anotados.filter((r) => r.sena_pagada).length;
    const invitadosPagaron = invitados.filter((r) => r.sena_pagada).length;
    res.json({
      evento: {
        ...payloadEventoPublico(link, null),
        visibleSoloDnis: EVENTO_CIERRE.visibleSoloDnis,
        pruebaAlumno: (EVENTO_CIERRE.visibleSoloDnis || []).length > 0,
        invitePath: `/evento-invitar?sucursalId=${encodeURIComponent(sid)}`,
      },
      anotados: anotados.map((r) => ({
        id: r.id,
        alumnoId: r.alumno_id,
        nombre: r.nombre,
        apellido: r.apellido,
        dni: r.dni,
        telefono: r.telefono || '',
        senaPagada: !!r.sena_pagada,
        anotadoPor: r.anotado_por,
        tipo: 'alumno',
        createdAt: r.created_at?.toISOString?.() ?? r.created_at,
      })),
      invitados: invitados.map((r) => ({
        id: r.id,
        nombre: r.nombre,
        apellido: r.apellido,
        dni: r.dni,
        senaPagada: !!r.sena_pagada,
        tipo: 'invitado',
        createdAt: r.created_at?.toISOString?.() ?? r.created_at,
      })),
      faltan: faltan.map((a) => ({
        id: a.id,
        nombre: a.nombre,
        apellido: a.apellido,
        dni: a.dni,
        telefono: a.telefono || '',
      })),
      contadores: {
        anotados: anotados.length + invitados.length,
        alumnos: anotados.length,
        invitados: invitados.length,
        senaPagada: alumnosPagaron + invitadosPagaron,
        alumnosPagaron,
        invitadosPagaron,
        faltan: faltan.length,
      },
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/evento-cierre', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(401).json({ error: 'No autorizado' });
    if (!(await esSucursalSavia(db, sid))) {
      return res.status(404).json({ error: 'Evento no disponible en esta sede.' });
    }
    const senaLink = String(req.body?.senaLink ?? '').trim();
    await db.query(
      `INSERT INTO evento_ajustes (sucursal_id, evento_id, sena_link)
       VALUES ($1, $2, $3)
       ON CONFLICT (sucursal_id, evento_id) DO UPDATE SET sena_link = EXCLUDED.sena_link`,
      [sid, EVENTO_CIERRE.id, senaLink || null]
    );
    res.json({ ok: true, senaLink });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/evento-cierre/inscribir', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(401).json({ error: 'No autorizado' });
    if (!(await esSucursalSavia(db, sid))) {
      return res.status(404).json({ error: 'Evento no disponible en esta sede.' });
    }
    const alumnoId = String(req.body?.alumnoId || '').trim();
    if (!alumnoId) return res.status(400).json({ error: 'Falta el alumno.' });
    const { rows: al } = await db.query(
      'SELECT id FROM alumnos WHERE id = $1 AND sucursal_id = $2 AND activo IS DISTINCT FROM false',
      [alumnoId, sid]
    );
    if (!al.length) return res.status(404).json({ error: 'Alumno no encontrado.' });
    const senaPagada = req.body?.senaPagada === true;
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO evento_inscripciones (id, sucursal_id, evento_id, alumno_id, sena_pagada, anotado_por)
       VALUES ($1, $2, $3, $4, $5, 'estudio')
       ON CONFLICT (sucursal_id, evento_id, alumno_id)
       DO UPDATE SET sena_pagada = COALESCE(evento_inscripciones.sena_pagada, EXCLUDED.sena_pagada)`,
      [id, sid, EVENTO_CIERRE.id, alumnoId, senaPagada]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/evento-cierre/inscripciones/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(401).json({ error: 'No autorizado' });
    const id = String(req.params.id || '').trim();
    if (typeof req.body?.senaPagada !== 'boolean') {
      return res.status(400).json({ error: 'Indicá si pagó el evento.' });
    }
    const { rowCount } = await db.query(
      `UPDATE evento_inscripciones
          SET sena_pagada = $1
        WHERE id = $2 AND sucursal_id = $3 AND evento_id = $4`,
      [req.body.senaPagada, id, sid, EVENTO_CIERRE.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Inscripción no encontrada.' });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/evento-cierre/inscripciones/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(401).json({ error: 'No autorizado' });
    const id = String(req.params.id || '').trim();
    const { rowCount } = await db.query(
      `DELETE FROM evento_inscripciones
        WHERE id = $1 AND sucursal_id = $2 AND evento_id = $3`,
      [id, sid, EVENTO_CIERRE.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Inscripción no encontrada.' });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/evento-cierre/invitados/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(401).json({ error: 'No autorizado' });
    const id = String(req.params.id || '').trim();
    if (typeof req.body?.senaPagada !== 'boolean') {
      return res.status(400).json({ error: 'Indicá si pagó el evento.' });
    }
    const { rowCount } = await db.query(
      `UPDATE evento_invitados
          SET sena_pagada = $1
        WHERE id = $2 AND sucursal_id = $3 AND evento_id = $4`,
      [req.body.senaPagada, id, sid, EVENTO_CIERRE.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Invitado no encontrado.' });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/evento-cierre/invitados/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(401).json({ error: 'No autorizado' });
    const id = String(req.params.id || '').trim();
    const { rowCount } = await db.query(
      `DELETE FROM evento_invitados
        WHERE id = $1 AND sucursal_id = $2 AND evento_id = $3`,
      [id, sid, EVENTO_CIERRE.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Invitado no encontrado.' });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/** Resumen / ranking anual Savia. visibleSoloDnis vacío = todos los alumnos. */
const RESUMEN_ANUAL = {
  anioDefault: 2026,
  /** Vacío = todos los alumnos. */
  visibleSoloDnis: [],
};

function alumnoVeResumenAnual(dni) {
  const solo = RESUMEN_ANUAL.visibleSoloDnis || [];
  if (!solo.length) return true;
  return solo.includes(normalizarDni(dni));
}

function anioResumenFromQuery(raw) {
  const n = parseInt(String(raw || RESUMEN_ANUAL.anioDefault), 10);
  if (!Number.isFinite(n) || n < 2020 || n > 2100) return RESUMEN_ANUAL.anioDefault;
  return n;
}

async function rankingAnualSucursal(db, sucursalId, anio) {
  const like = `${anio}-%`;
  const { rows } = await db.query(
    `WITH base AS (
       SELECT asi.alumno_id,
              COUNT(DISTINCT (asi.turno_id, asi.semana)) FILTER (WHERE asi.estado = 'asistio') AS asistencias,
              COUNT(DISTINCT (asi.turno_id, asi.semana)) FILTER (WHERE asi.estado = 'no_asistio') AS faltas
         FROM asistencias asi
         JOIN turnos t ON t.id = asi.turno_id AND t.sucursal_id = $1
        WHERE asi.semana LIKE $2
          AND asi.estado IN ('asistio', 'no_asistio')
        GROUP BY asi.alumno_id
     )
     SELECT a.id, a.nombre, a.apellido, a.dni,
            COALESCE(b.asistencias, 0)::int AS asistencias,
            COALESCE(b.faltas, 0)::int AS faltas,
            CASE
              WHEN COALESCE(b.asistencias, 0) + COALESCE(b.faltas, 0) > 0
              THEN ROUND(
                (COALESCE(b.asistencias, 0)::numeric * 100)
                / (COALESCE(b.asistencias, 0) + COALESCE(b.faltas, 0)),
                0
              )
              ELSE 0
            END AS porcentaje
       FROM alumnos a
       LEFT JOIN base b ON b.alumno_id = a.id
      WHERE a.sucursal_id = $1
        AND a.activo IS DISTINCT FROM false
        AND COALESCE(b.asistencias, 0) > 0
      ORDER BY asistencias DESC, faltas ASC, a.apellido ASC, a.nombre ASC`,
    [sucursalId, like]
  );
  return rows.map((r, i) => ({
    posicion: i + 1,
    alumnoId: r.id,
    nombre: r.nombre,
    apellido: r.apellido,
    dni: r.dni || '',
    asistencias: Number(r.asistencias) || 0,
    faltas: Number(r.faltas) || 0,
    porcentaje: Number(r.porcentaje) || 0,
  }));
}

async function resumenAnualAlumno(db, alumno, anio) {
  const like = `${anio}-%`;
  const { rows: tot } = await db.query(
    `SELECT
        COUNT(DISTINCT (asi.turno_id, asi.semana)) FILTER (WHERE asi.estado = 'asistio') AS asistencias,
        COUNT(DISTINCT (asi.turno_id, asi.semana)) FILTER (WHERE asi.estado = 'no_asistio') AS faltas
       FROM asistencias asi
       JOIN turnos t ON t.id = asi.turno_id AND t.sucursal_id = $1
      WHERE asi.alumno_id = $2
        AND asi.semana LIKE $3
        AND asi.estado IN ('asistio', 'no_asistio')`,
    [alumno.sucursal_id, alumno.id, like]
  );
  const asistencias = Number(tot[0]?.asistencias) || 0;
  const faltas = Number(tot[0]?.faltas) || 0;
  const totalMarcadas = asistencias + faltas;
  const porcentaje = totalMarcadas > 0 ? Math.round((asistencias * 100) / totalMarcadas) : 0;

  const { rows: detalle } = await db.query(
    `SELECT asi.semana, asi.turno_id, t.dia_semana, t.hora, t.titulo, asi.estado
       FROM asistencias asi
       JOIN turnos t ON t.id = asi.turno_id AND t.sucursal_id = $1
      WHERE asi.alumno_id = $2
        AND asi.semana LIKE $3
        AND asi.estado IN ('asistio', 'no_asistio')`,
    [alumno.sucursal_id, alumno.id, like]
  );

  const mesesDistinct = new Map();
  const clasesPorMes = new Map();
  for (let m = 1; m <= 12; m++) {
    mesesDistinct.set(m, { mes: m, asistencias: new Set(), faltas: new Set() });
    clasesPorMes.set(m, new Map());
  }
  for (const r of detalle) {
    const fecha = getFechaFromSemanaYDia(r.semana, r.dia_semana);
    const mes = Number(String(fecha).slice(5, 7));
    if (!mesesDistinct.has(mes)) continue;
    const key = `${r.turno_id}|${r.semana}`;
    const slot = mesesDistinct.get(mes);
    if (r.estado === 'asistio') slot.asistencias.add(key);
    else slot.faltas.add(key);

    const clasesMes = clasesPorMes.get(mes);
    if (!clasesMes.has(key)) {
      clasesMes.set(key, {
        fecha,
        hora: r.hora || '',
        titulo: r.titulo || 'Clase',
        diaSemana: r.dia_semana,
        estado: r.estado,
      });
    }
  }
  const meses = [...mesesDistinct.values()].map((m) => ({
    mes: m.mes,
    asistencias: m.asistencias.size,
    faltas: m.faltas.size,
    clases: [...(clasesPorMes.get(m.mes)?.values() || [])].sort((a, b) =>
      String(a.fecha).localeCompare(String(b.fecha))
    ),
  }));

  const ranking = await rankingAnualSucursal(db, alumno.sucursal_id, anio);
  const yo = ranking.find((r) => r.alumnoId === alumno.id);
  const enTop10 = !!(yo?.posicion && yo.posicion <= 10);
  const top10 = ranking.slice(0, 10).map((r) => ({
    posicion: r.posicion,
    nombre: r.nombre,
    apellido: r.apellido,
    asistencias: r.asistencias,
    sosVos: r.alumnoId === alumno.id,
  }));

  return {
    anio,
    nombre: alumno.nombre,
    apellido: alumno.apellido,
    asistencias,
    faltas,
    porcentaje,
    enTop10,
    posicion: enTop10 ? yo.posicion : null,
    top10,
    meses,
    frase:
      asistencias <= 0
        ? 'Este año todavía no registramos asistencias tuyas. ¡Arrancá cuando quieras!'
        : fraseResumenAnual(enTop10 ? yo.posicion : null, asistencias),
  };
}

function fraseResumenAnual(posicionTop10, asistencias) {
  if (!posicionTop10) {
    return `Fuiste a ${asistencias} clases este año. ¡Qué lindo recorrido!`;
  }
  if (posicionTop10 === 1) {
    return `¡Lo lograste! Sos la persona que más asistió este año en Savia, con ${asistencias} clases. Un año para enmarcar.`;
  }
  if (posicionTop10 === 2) {
    return `¡Increíble! Quedaste 2ª en el ranking de asistencias con ${asistencias} clases. Estuviste a un paso del podio máximo.`;
  }
  if (posicionTop10 === 3) {
    return `¡Podio! Entraste al top 3 con ${asistencias} clases. De las más constantes de Savia este año.`;
  }
  return `¡Entraste al top 10! Puesto #${posicionTop10} con ${asistencias} clases. Estuviste entre las que más vinieron a Savia.`;
}

app.get('/api/ranking-anual', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(401).json({ error: 'No autorizado' });
    if (!(await esSucursalSavia(db, sid))) {
      return res.status(404).json({ error: 'Ranking disponible solo en Savia.' });
    }
    const anio = anioResumenFromQuery(req.query.anio);
    const ranking = await rankingAnualSucursal(db, sid, anio);
    const topAsistencias = ranking[0]?.asistencias || 0;
    res.json({
      anio,
      ranking,
      contadores: {
        alumnosConAsistencia: ranking.length,
        topAsistencias,
        totalAsistencias: ranking.reduce((acc, r) => acc + r.asistencias, 0),
      },
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/alumno-portal/resumen-anual', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const token = (req.query.token || '').toString().trim();
    const dni = (req.query.dni || '').toString().trim();
    const sucursalId = (req.query.sucursalId || '').toString().trim();
    const resolved = await resolveAlumnoPortal(db, { token, dni, sucursalId });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const alumno = resolved.alumno;
    if (!(await esSucursalSavia(db, alumno.sucursal_id))) {
      return res.json({ visible: false, resumen: null });
    }
    if (!alumnoVeResumenAnual(alumno.dni)) {
      return res.json({ visible: false, resumen: null });
    }
    const anio = anioResumenFromQuery(req.query.anio);
    const resumen = await resumenAnualAlumno(db, alumno, anio);
    res.json({ visible: true, resumen });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/alumno-portal/push-vapid-public', (req, res) => {
  if (!VAPID_PUBLIC) return res.status(503).json({ error: 'Notificaciones push no configuradas' });
  res.json({ vapidPublicKey: VAPID_PUBLIC });
});

app.post('/api/alumno-portal/push-subscribe', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { token, dni, sucursalId, subscription } = req.body || {};
    if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
      return res.status(503).json({ error: 'Faltan configurar las notificaciones push en el servidor.' });
    }
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ error: 'Suscripción inválida' });
    }
    const resolved = await resolveAlumnoPortal(db, {
      token: (token || '').toString().trim(),
      dni: (dni || '').toString().trim(),
      sucursalId: (sucursalId || '').toString().trim(),
    });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO push_subscriptions (id, sucursal_id, audiencia, alumno_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (endpoint) DO UPDATE SET sucursal_id = $2, audiencia = $3, alumno_id = $4, p256dh = $6, auth = $7`,
      [id, resolved.sucursalId, PUSH_AUDIENCE_ALUMNO, resolved.alumno.id, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
    );
    try {
      await webpush.sendNotification(
        { endpoint: subscription.endpoint, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } },
        JSON.stringify({
          title: 'Notificaciones activadas',
          body: 'Listo: este dispositivo ya puede recibir avisos del estudio.',
        }),
        { TTL: 60 }
      );
    } catch (err) {
      console.error('[Push test alumno] Error', err?.statusCode || err?.message, 'endpoint:', subscription.endpoint?.slice(0, 60));
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        await db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [subscription.endpoint]).catch(() => {});
      }
      return res.status(500).json({ error: `Se registró el dispositivo, pero falló la notificación de prueba: ${getPushErrorMessage(err)}` });
    }
    res.json({ ok: true, testSent: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/alumno-portal/inscribir-recuperacion', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { token, dni, sucursalId, turnoId, semana } = req.body || {};
    if (!turnoId) return res.status(400).json({ error: 'Falta turnoId' });
    const resolved = await resolveAlumnoPortal(db, {
      token: (token || '').toString().trim(),
      dni: (dni || '').toString().trim(),
      sucursalId: (sucursalId || '').toString().trim(),
    });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const alumno = resolved.alumno;
    try {
      assertCuotaAlDiaParaRecuperar(alumno);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message || 'Cuota vencida.' });
    }
    let semanaVista = canonicalizarSemana((semana || '').toString().trim() || getSemanaActual());
    const { rows: turnoRows } = await db.query('SELECT id, alumno_ids, cupo, dia_semana, hora, bloquear_recuperar FROM turnos WHERE id = $1 AND sucursal_id = $2', [turnoId, alumno.sucursal_id]);
    if (turnoRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
    if (turnoRows[0].bloquear_recuperar) {
      return res.status(400).json({ error: 'Este horario no está disponible para anotarse a recuperar.' });
    }
    await validarTiempoPortal(db, alumno.sucursal_id, { accion: 'anotarse', semana: semanaVista, turno: turnoRows[0] });
    await assertTurnoNoCerradoExcepcional(db, alumno.sucursal_id, semanaVista, turnoRows[0]);
    const { rows: allTurnoRows } = await db.query(
      'SELECT id, alumno_ids, dia_semana, hora, titulo FROM turnos WHERE sucursal_id = $1',
      [alumno.sucursal_id]
    );
    const { rows: exist } = await db.query(
      'SELECT id FROM recuperaciones WHERE alumno_id = $1 AND turno_id = $2 AND semana = ANY($3)',
      [alumno.id, turnoId, semanasEquivalentes(semanaVista)]
    );
    if (exist.length > 0) return res.json({ ok: true, message: 'Ya estás anotado para recuperar esta semana' });
    const ctx = await getPortalRecuperacionContext(db, alumno, semanaVista, allTurnoRows);
    const arrastrePack =
      ctx.clasesPorSemana != null
        ? await syncActividadArrastrePack(db, alumno, semanaVista, allTurnoRows, ctx.clasesPorSemana)
        : 0;
    const cupoPackSemana = ctx.clasesPorSemana != null ? ctx.clasesPorSemana + arrastrePack : null;
    const liberacionPropia = ctx.liberacionesSemana.find((l) => l.turno_id === turnoId);
    const insPropia = ctx.inscripcionesByTurno.get(turnoId);
    const esClaseFijaPropia = (turnoRows[0].alumno_ids || []).includes(alumno.id) && semanaDesdeAplica(insPropia?.semana_desde, semanaVista);
    if (esClaseFijaPropia && !liberacionPropia) {
      return res.status(400).json({ error: 'Esa ya es una clase fija tuya de esa semana. Si vas a faltar, primero liberala.' });
    }
    const clasesUsadasSemana = ctx.clasesFijasSemana + ctx.recuperacionesSemana.length;
    const excedeBase = cupoPackSemana != null && clasesUsadasSemana >= cupoPackSemana;
    const debeConsumirCreditoPorLiberacion = ctx.liberacionesPendientesTotales > 0 && ctx.clasesParaRecuperar > 0;
    if (excedeBase && ctx.clasesParaRecuperar <= 0) {
      return res.status(400).json({ error: 'No te quedan clases para recuperar disponibles.' });
    }
    const id = crypto.randomUUID();
    const usaCredito = debeConsumirCreditoPorLiberacion || excedeBase;
    const origenCredito = debeConsumirCreditoPorLiberacion ? 'liberacion' : excedeBase ? 'saldo' : null;
    await withCupoSlotLock(db, alumno.sucursal_id, turnoRows[0].dia_semana, turnoRows[0].hora, semanaVista, async (client) => {
      const ocupacion = await ocupacionEfectivaTurnoSemana(client, turnoId, semanaVista, alumno.sucursal_id);
      if (!ocupacion) {
        const err = new Error('Turno no encontrado');
        err.status = 404;
        throw err;
      }
      if (ocupacion.ocupacion >= ocupacion.cupo) {
        const err = new Error('No hay cupo para recuperar esta semana');
        err.status = 400;
        throw err;
      }
      await client.query(
        'INSERT INTO recuperaciones (id, turno_id, alumno_id, semana, usa_credito, origen_credito, created_at) VALUES ($1, $2, $3, $4, $5, $6, NOW())',
        [id, turnoId, alumno.id, semanaVista, usaCredito, origenCredito]
      );
      const despues = await ocupacionEfectivaTurnoSemana(client, turnoId, semanaVista, alumno.sucursal_id);
      if (cupoQuedoExcedido(ocupacion, despues)) {
        const err = new Error('No hay cupo para recuperar esta semana');
        err.status = 400;
        throw err;
      }
    });
    if (usaCredito) {
      await db.query(
        'UPDATE alumnos SET clases_para_recuperar = GREATEST(0, COALESCE(clases_para_recuperar, 0) - 1) WHERE id = $1 AND sucursal_id = $2',
        [alumno.id, alumno.sucursal_id]
      );
    }
    await invalidateActividadArrastrePortal(db, alumno.id);
    await db.query(
      'INSERT INTO notificaciones (id, sucursal_id, tipo, alumno_id, turno_id) VALUES ($1, $2, $3, $4, $5)',
      [crypto.randomUUID(), alumno.sucursal_id, 'inscribio', alumno.id, turnoId]
    );
    const { rows: infoRec } = await db.query(
      'SELECT a.apellido, a.nombre, t.dia_semana, t.hora, t.titulo FROM alumnos a, turnos t WHERE a.id = $1 AND t.id = $2',
      [alumno.id, turnoId]
    );
    if (infoRec.length > 0) {
      const nombre = [infoRec[0].apellido, infoRec[0].nombre].filter(Boolean).join(', ');
      const dia = DIAS_SEMANA_ES[infoRec[0].dia_semana] ?? '';
      const turno = `${dia} ${infoRec[0].hora} - ${infoRec[0].titulo || 'Clase'}`;
      queuePushToSucursal(db, alumno.sucursal_id, {
        title: 'Recuperación: nueva anotación',
        body: `${nombre} se anotó para recuperar en ${turno}`,
      });
    }
    res.json({ ok: true, recuperacionId: id, usoCredito: usaCredito });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.post('/api/alumno-portal/liberar-recuperacion', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { token, dni, sucursalId, turnoId, recuperacionId, semana: semanaBody } = req.body || {};
    const resolved = await resolveAlumnoPortal(db, {
      token: (token || '').toString().trim(),
      dni: (dni || '').toString().trim(),
      sucursalId: (sucursalId || '').toString().trim(),
    });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const alumno = resolved.alumno;
    let turnoIdParaPush = turnoId;
    let semanaObjetivo = canonicalizarSemana((semanaBody || '').toString().trim() || getSemanaActual());
    let devolvioCredito = false;
    if (recuperacionId) {
      const { rows: recRow } = await db.query('SELECT turno_id, usa_credito, semana FROM recuperaciones WHERE id = $1 AND alumno_id = $2', [recuperacionId, alumno.id]);
      if (recRow.length > 0) turnoIdParaPush = recRow[0].turno_id;
      devolvioCredito = !!recRow[0]?.usa_credito;
      if (recRow.length > 0 && recRow[0].semana) semanaObjetivo = recRow[0].semana;
      if (turnoIdParaPush) {
        const { rows: turnoRows } = await db.query('SELECT id, dia_semana, hora FROM turnos WHERE id = $1 AND sucursal_id = $2', [turnoIdParaPush, alumno.sucursal_id]);
        if (turnoRows.length > 0) {
          await validarTiempoPortal(db, alumno.sucursal_id, { accion: 'liberar', semana: semanaObjetivo, turno: turnoRows[0] });
          await assertTurnoNoCerradoExcepcional(db, alumno.sucursal_id, semanaObjetivo, turnoRows[0], 'liberar');
        }
      }
      const { rowCount } = await db.query(
        'DELETE FROM recuperaciones WHERE id = $1 AND alumno_id = $2',
        [recuperacionId, alumno.id]
      );
      if (rowCount === 0) return res.status(404).json({ error: 'Recuperación no encontrada' });
    } else if (turnoId) {
      const semana = semanaObjetivo;
      const { rows: turnoRows } = await db.query('SELECT id, dia_semana, hora FROM turnos WHERE id = $1 AND sucursal_id = $2', [turnoId, alumno.sucursal_id]);
      if (turnoRows.length > 0) {
        await validarTiempoPortal(db, alumno.sucursal_id, { accion: 'liberar', semana, turno: turnoRows[0] });
        await assertTurnoNoCerradoExcepcional(db, alumno.sucursal_id, semana, turnoRows[0], 'liberar');
      }
      const { rows: recRows } = await db.query(
        'SELECT id, usa_credito FROM recuperaciones WHERE alumno_id = $1 AND turno_id = $2 AND semana = ANY($3)',
        [alumno.id, turnoId, semanasEquivalentes(semana)]
      );
      devolvioCredito = recRows.some((r) => !!r.usa_credito);
      const { rowCount } = await db.query(
        'DELETE FROM recuperaciones WHERE alumno_id = $1 AND turno_id = $2 AND semana = ANY($3)',
        [alumno.id, turnoId, semanasEquivalentes(semana)]
      );
      if (rowCount === 0) return res.status(404).json({ error: 'No estabas anotado para recuperar' });
    } else {
      return res.status(400).json({ error: 'Falta turnoId o recuperacionId' });
    }
    if (devolvioCredito) {
      await db.query(
        'UPDATE alumnos SET clases_para_recuperar = COALESCE(clases_para_recuperar, 0) + 1 WHERE id = $1 AND sucursal_id = $2',
        [alumno.id, alumno.sucursal_id]
      );
    }
    await invalidateActividadArrastrePortal(db, alumno.id);
    if (turnoIdParaPush) {
      await db.query(
        'INSERT INTO notificaciones (id, sucursal_id, tipo, alumno_id, turno_id) VALUES ($1, $2, $3, $4, $5)',
        [crypto.randomUUID(), alumno.sucursal_id, 'liberar', alumno.id, turnoIdParaPush]
      );
      const { rows: infoLib } = await db.query(
        'SELECT a.apellido, a.nombre, t.dia_semana, t.hora, t.titulo FROM alumnos a, turnos t WHERE a.id = $1 AND t.id = $2',
        [alumno.id, turnoIdParaPush]
      );
      if (infoLib.length > 0) {
        const nombre = [infoLib[0].apellido, infoLib[0].nombre].filter(Boolean).join(', ');
        const dia = DIAS_SEMANA_ES[infoLib[0].dia_semana] ?? '';
        const turno = `${dia} ${infoLib[0].hora} - ${infoLib[0].titulo || 'Clase'}`;
        queuePushToSucursal(db, alumno.sucursal_id, {
          title: 'Recuperación: cupo liberado',
          body: `${nombre} liberó recuperación en ${turno}`,
        });
        queuePushToAlumnos(db, alumno.sucursal_id, (sub) => ({
          title: 'Recuperación: cupo liberado',
          body: `${nombre} liberó recuperación en ${turno}`,
          url: sub.link_token
            ? `/mi-clase?token=${encodeURIComponent(sub.link_token)}&modo=recuperar&notifTurnoId=${encodeURIComponent(turnoIdParaPush)}&notifSemana=${encodeURIComponent(semanaObjetivo)}&promptTomar=1`
            : `/mi-clase?modo=recuperar&notifTurnoId=${encodeURIComponent(turnoIdParaPush)}&notifSemana=${encodeURIComponent(semanaObjetivo)}&promptTomar=1`,
        }), { excludeAlumnoId: alumno.id });
      }
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.post('/api/alumno-portal/liberar-clase-semana', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { token, dni, sucursalId, turnoId, semana } = req.body || {};
    if (!turnoId) return res.status(400).json({ error: 'Falta turnoId' });
    const resolved = await resolveAlumnoPortal(db, {
      token: (token || '').toString().trim(),
      dni: (dni || '').toString().trim(),
      sucursalId: (sucursalId || '').toString().trim(),
    });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const alumno = resolved.alumno;
    let semanaVista = canonicalizarSemana((semana || '').toString().trim() || getSemanaActual());
    const { rows: turnoRows } = await db.query(
      'SELECT id, alumno_ids, dia_semana, hora, titulo FROM turnos WHERE id = $1 AND sucursal_id = $2',
      [turnoId, alumno.sucursal_id]
    );
    if (turnoRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
    const t = turnoRows[0];
    await validarTiempoPortal(db, alumno.sucursal_id, { accion: 'liberar', semana: semanaVista, turno: t });
    await assertTurnoNoCerradoExcepcional(db, alumno.sucursal_id, semanaVista, t, 'liberar');
    const ids = t.alumno_ids || [];
    if (!ids.includes(alumno.id)) return res.status(400).json({ error: 'Esta no es una clase fija tuya.' });
    const { rows: insRows } = await db.query(
      'SELECT semana_desde FROM inscripciones_turno WHERE turno_id = $1 AND alumno_id = $2 LIMIT 1',
      [turnoId, alumno.id]
    );
    if (insRows.length > 0 && !semanaDesdeAplica(insRows[0].semana_desde, semanaVista)) {
      return res.status(400).json({ error: 'Todavía no tenés esa clase asignada en esa semana.' });
    }
    const { rows: libRows } = await db.query(
      'SELECT id FROM liberaciones_semana WHERE turno_id = $1 AND alumno_id = $2 AND semana = ANY($3)',
      [turnoId, alumno.id, semanasEquivalentes(semanaVista)]
    );
    if (libRows.length > 0) return res.json({ ok: true, liberacionId: libRows[0].id });
    const id = crypto.randomUUID();
    await db.query(
      'INSERT INTO liberaciones_semana (id, turno_id, alumno_id, semana, created_at) VALUES ($1, $2, $3, $4, NOW())',
      [id, turnoId, alumno.id, semanaVista]
    );
    await db.query(
      'UPDATE alumnos SET clases_para_recuperar = COALESCE(clases_para_recuperar, 0) + 1 WHERE id = $1 AND sucursal_id = $2',
      [alumno.id, alumno.sucursal_id]
    );
    res.json({ ok: true, liberacionId: id });

    const nombre = [alumno.apellido, alumno.nombre].filter(Boolean).join(', ');
    const dia = DIAS_SEMANA_ES[t.dia_semana] ?? '';
    const turno = `${dia} ${t.hora} - ${t.titulo || 'Clase'}`;
    void db
      .query(
        'INSERT INTO notificaciones (id, sucursal_id, tipo, alumno_id, turno_id) VALUES ($1, $2, $3, $4, $5)',
        [crypto.randomUUID(), alumno.sucursal_id, 'liberar', alumno.id, turnoId]
      )
      .catch((err) => console.error('[liberar-clase-semana] notificación', err));
    queuePushToSucursal(db, alumno.sucursal_id, {
      title: 'Cupo liberado',
      body: `${nombre} liberó cupo en ${turno}`,
    });
    queuePushToAlumnos(db, alumno.sucursal_id, (sub) => ({
      title: 'Cupo liberado',
      body: `${nombre} liberó cupo en ${turno}`,
      url: sub.link_token
        ? `/mi-clase?token=${encodeURIComponent(sub.link_token)}&modo=recuperar&notifTurnoId=${encodeURIComponent(turnoId)}&notifSemana=${encodeURIComponent(semanaVista)}&promptTomar=1`
        : `/mi-clase?modo=recuperar&notifTurnoId=${encodeURIComponent(turnoId)}&notifSemana=${encodeURIComponent(semanaVista)}&promptTomar=1`,
    }), { excludeAlumnoId: alumno.id });
    void invalidateActividadArrastrePortal(db, alumno.id).catch((err) => {
      console.error('[liberar-clase-semana] invalidar arrastre', err);
    });
    return;
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.post('/api/alumno-portal/restaurar-clase-semana', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { token, dni, sucursalId, turnoId, semana, liberacionId } = req.body || {};
    const resolved = await resolveAlumnoPortal(db, {
      token: (token || '').toString().trim(),
      dni: (dni || '').toString().trim(),
      sucursalId: (sucursalId || '').toString().trim(),
    });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const alumno = resolved.alumno;
    let semanaVista = canonicalizarSemana((semana || '').toString().trim() || getSemanaActual());
    const turnoIdTarget = (turnoId || '').toString().trim();
    const liberacionIdTrim = (liberacionId || '').toString().trim();
    let turnoIdDesdeLiberacion = '';
    if (liberacionIdTrim) {
      const { rows: libRowPre } = await db.query(
        'SELECT turno_id, semana FROM liberaciones_semana WHERE id = $1 AND alumno_id = $2',
        [liberacionIdTrim, alumno.id]
      );
      if (libRowPre.length === 0) return res.status(404).json({ error: 'Liberación no encontrada' });
      turnoIdDesdeLiberacion = libRowPre[0].turno_id;
      if (libRowPre[0].semana) semanaVista = canonicalizarSemana(libRowPre[0].semana);
    }
    const { rows: allTurnoRows } = await db.query(
      'SELECT id, alumno_ids, dia_semana, hora, titulo FROM turnos WHERE sucursal_id = $1',
      [alumno.sucursal_id]
    );
    const ctx = await getPortalRecuperacionContext(db, alumno, semanaVista, allTurnoRows);
    const arrastrePack =
      ctx.clasesPorSemana != null
        ? await syncActividadArrastrePack(db, alumno, semanaVista, allTurnoRows, ctx.clasesPorSemana)
        : 0;
    const cupoPackSemana = ctx.clasesPorSemana != null ? ctx.clasesPorSemana + arrastrePack : null;
    const recuperacionesConCreditoPorLiberacion = ctx.recuperacionesSemana.filter((r) => r.origen_credito === 'liberacion').length;
    const hayCreditoDeLiberacionSinUsar = ctx.liberacionesSemana.length > recuperacionesConCreditoPorLiberacion;
    let rowCount = 0;
    let turnoIdRestaurado = '';
    if (liberacionIdTrim) {
      turnoIdRestaurado = turnoIdDesdeLiberacion;
      if (cupoPackSemana != null && ctx.clasesFijasSemana + ctx.recuperacionesSemana.length + 1 > cupoPackSemana) {
        return res.status(400).json({ error: 'Ya usaste esa clase semanal con otra reserva. Liberá primero la otra clase para volver a tomar esta.' });
      }
      const { rows: turnoRows } = await db.query(
        'SELECT t.id, t.alumno_ids, t.cupo, t.dia_semana, t.hora FROM turnos t WHERE t.id = $1 AND t.sucursal_id = $2',
        [turnoIdRestaurado, alumno.sucursal_id]
      );
      if (turnoRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
      const t = turnoRows[0];
      await validarTiempoPortal(db, alumno.sucursal_id, { accion: 'anotarse', semana: semanaVista, turno: t });
      await assertTurnoNoCerradoExcepcional(db, alumno.sucursal_id, semanaVista, t);
      await withCupoSlotLock(db, alumno.sucursal_id, t.dia_semana, t.hora, semanaVista, async (client) => {
        const oCup = await ocupacionEfectivaTurnoSemana(client, turnoIdRestaurado, semanaVista, alumno.sucursal_id, [liberacionIdTrim]);
        if (!oCup) {
          const err = new Error('Turno no encontrado');
          err.status = 404;
          throw err;
        }
        if (oCup.ocupacion > oCup.cupo) {
          const err = new Error('No se puede volver a tomar la clase porque ya no hay cupo.');
          err.status = 400;
          throw err;
        }
        ({ rowCount } = await client.query(
          'DELETE FROM liberaciones_semana WHERE id = $1 AND alumno_id = $2',
          [liberacionIdTrim, alumno.id]
        ));
        const despues = await ocupacionEfectivaTurnoSemana(client, turnoIdRestaurado, semanaVista, alumno.sucursal_id);
        if (despues && despues.ocupacion > despues.cupo) {
          const err = new Error('No se puede volver a tomar la clase porque ya no hay cupo.');
          err.status = 400;
          throw err;
        }
      });
    } else if (turnoIdTarget) {
      turnoIdRestaurado = turnoIdTarget;
      if (cupoPackSemana != null && ctx.clasesFijasSemana + ctx.recuperacionesSemana.length + 1 > cupoPackSemana) {
        return res.status(400).json({ error: 'Ya usaste esa clase semanal con otra reserva. Liberá primero la otra clase para volver a tomar esta.' });
      }
      const { rows: turnoRows } = await db.query(
        'SELECT t.id, t.alumno_ids, t.cupo, t.dia_semana, t.hora FROM turnos t WHERE t.id = $1 AND t.sucursal_id = $2',
        [turnoIdTarget, alumno.sucursal_id]
      );
      if (turnoRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
      const t = turnoRows[0];
      await validarTiempoPortal(db, alumno.sucursal_id, { accion: 'anotarse', semana: semanaVista, turno: t });
      await assertTurnoNoCerradoExcepcional(db, alumno.sucursal_id, semanaVista, t);
      const { rows: libIdsRows } = await db.query(
        'SELECT id FROM liberaciones_semana WHERE turno_id = $1 AND alumno_id = $2 AND semana = ANY($3)',
        [turnoIdTarget, alumno.id, semanasEquivalentes(semanaVista)]
      );
      const excludeLibIds = libIdsRows.map((r) => r.id);
      await withCupoSlotLock(db, alumno.sucursal_id, t.dia_semana, t.hora, semanaVista, async (client) => {
        const oCup = await ocupacionEfectivaTurnoSemana(client, turnoIdTarget, semanaVista, alumno.sucursal_id, excludeLibIds);
        if (!oCup) {
          const err = new Error('Turno no encontrado');
          err.status = 404;
          throw err;
        }
        if (oCup.ocupacion > oCup.cupo) {
          const err = new Error('No se puede volver a tomar la clase porque ya no hay cupo.');
          err.status = 400;
          throw err;
        }
        ({ rowCount } = await client.query(
          'DELETE FROM liberaciones_semana WHERE turno_id = $1 AND alumno_id = $2 AND semana = ANY($3)',
          [turnoIdTarget, alumno.id, semanasEquivalentes(semanaVista)]
        ));
        const despues = await ocupacionEfectivaTurnoSemana(client, turnoIdTarget, semanaVista, alumno.sucursal_id);
        if (despues && despues.ocupacion > despues.cupo) {
          const err = new Error('No se puede volver a tomar la clase porque ya no hay cupo.');
          err.status = 400;
          throw err;
        }
      });
    } else {
      return res.status(400).json({ error: 'Falta turnoId o liberacionId' });
    }
    if (rowCount === 0) return res.status(404).json({ error: 'La clase no estaba liberada para esa semana.' });
    if (hayCreditoDeLiberacionSinUsar) {
      await db.query(
        'UPDATE alumnos SET clases_para_recuperar = GREATEST(0, COALESCE(clases_para_recuperar, 0) - 1) WHERE id = $1 AND sucursal_id = $2',
        [alumno.id, alumno.sucursal_id]
      );
    }
    await invalidateActividadArrastrePortal(db, alumno.id);
    res.json({ ok: true });

    const { rows: infoRest } = await db.query(
      'SELECT t.dia_semana, t.hora, t.titulo FROM turnos t WHERE t.id = $1 AND t.sucursal_id = $2',
      [turnoIdRestaurado, alumno.sucursal_id]
    );
    if (infoRest.length > 0) {
      const nombre = [alumno.apellido, alumno.nombre].filter(Boolean).join(', ');
      const dia = DIAS_SEMANA_ES[infoRest[0].dia_semana] ?? '';
      const turno = `${dia} ${infoRest[0].hora} - ${infoRest[0].titulo || 'Clase'}`;
      void db
        .query(
          'INSERT INTO notificaciones (id, sucursal_id, tipo, alumno_id, turno_id) VALUES ($1, $2, $3, $4, $5)',
          [crypto.randomUUID(), alumno.sucursal_id, 'restauro', alumno.id, turnoIdRestaurado]
        )
        .catch((err) => console.error('[restaurar-clase-semana] notificación', err));
      queuePushToSucursal(db, alumno.sucursal_id, {
        title: 'Volvió a tomar la clase',
        body: `${nombre} retomó su cupo en ${turno}`,
      });
    }
    return;
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.post('/api/alumno-portal/inscribir', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { token, dni, sucursalId, turnoId } = req.body || {};
    if (!turnoId) return res.status(400).json({ error: 'Falta turnoId' });
    const resolved = await resolveAlumnoPortal(db, {
      token: (token || '').toString().trim(),
      dni: (dni || '').toString().trim(),
      sucursalId: (sucursalId || '').toString().trim(),
    });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const alumno = resolved.alumno;
    const semanaActual = getSemanaActual();
    const { rows: turnoRows } = await db.query('SELECT id, alumno_ids, cupo, dia_semana, hora FROM turnos WHERE id = $1 AND sucursal_id = $2', [turnoId, alumno.sucursal_id]);
    if (turnoRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
    const t = turnoRows[0];
    await validarTiempoPortal(db, alumno.sucursal_id, { accion: 'anotarse', semana: semanaActual, turno: t });
    await assertTurnoNoCerradoExcepcional(db, alumno.sucursal_id, semanaActual, t);
    const ids = t.alumno_ids || [];
    if (ids.includes(alumno.id)) return res.json({ ok: true, message: 'Ya estabas inscripto' });
    const clasesPorSemana = await getActividadClasesPorSemana(db, alumno);
    if (clasesPorSemana != null) {
      const { rows: allTurnoRowsInscr } = await db.query(
        'SELECT id, alumno_ids, dia_semana, hora, titulo FROM turnos WHERE sucursal_id = $1',
        [alumno.sucursal_id]
      );
      const arrastre = await syncActividadArrastrePack(db, alumno, semanaActual, allTurnoRowsInscr, clasesPorSemana);
      const clasesFijasActivas = await getClasesFijasActivasSemana(db, alumno, semanaActual);
      if (clasesFijasActivas >= clasesPorSemana + arrastre) {
        return res.status(400).json({ error: `Este alumno tiene un plan de ${clasesPorSemana} ${clasesPorSemana === 1 ? 'clase' : 'clases'} por semana y ya alcanzó ese límite.` });
      }
    }
    await withCupoSlotLock(db, alumno.sucursal_id, t.dia_semana, t.hora, semanaActual, async (client) => {
      const { rows: freshRows } = await client.query(
        'SELECT alumno_ids, cupo FROM turnos WHERE id = $1 AND sucursal_id = $2',
        [turnoId, alumno.sucursal_id]
      );
      const idsLock = freshRows[0]?.alumno_ids || [];
      if (idsLock.includes(alumno.id)) return;
      const cupo = freshRows[0]?.cupo != null ? Number(freshRows[0].cupo) : 6;
      const ocupacionFija = await ocupacionEfectivaSlotSemana(client, alumno.sucursal_id, t.dia_semana, t.hora, semanaActual);
      if ((ocupacionFija && ocupacionFija.ocupacion >= ocupacionFija.cupo) || idsLock.length >= cupo) {
        const err = new Error('No hay cupo disponible');
        err.status = 400;
        throw err;
      }
      const nuevosIds = [...idsLock, alumno.id];
      await client.query('UPDATE turnos SET alumno_ids = $1 WHERE id = $2 AND sucursal_id = $3', [nuevosIds, turnoId, alumno.sucursal_id]);
      await client.query(
        'INSERT INTO inscripciones_turno (id, turno_id, alumno_id, semana_desde, created_at) VALUES ($1, $2, $3, $4, NOW()) ON CONFLICT DO NOTHING',
        [crypto.randomUUID(), turnoId, alumno.id, semanaActual]
      );
      const despues = await ocupacionEfectivaSlotSemana(client, alumno.sucursal_id, t.dia_semana, t.hora, semanaActual);
      if (cupoQuedoExcedido(ocupacionFija, despues)) {
        const err = new Error('No hay cupo disponible');
        err.status = 400;
        throw err;
      }
    });
    await db.query(
      'INSERT INTO notificaciones (id, sucursal_id, tipo, alumno_id, turno_id) VALUES ($1, $2, $3, $4, $5)',
      [crypto.randomUUID(), alumno.sucursal_id, 'inscribio', alumno.id, turnoId]
    );
    const { rows: info } = await db.query(
      'SELECT a.apellido, a.nombre, t.dia_semana, t.hora, t.titulo FROM alumnos a, turnos t WHERE a.id = $1 AND t.id = $2',
      [alumno.id, turnoId]
    );
    if (info.length > 0) {
      const nombre = [info[0].apellido, info[0].nombre].filter(Boolean).join(', ');
      const dia = DIAS_SEMANA_ES[info[0].dia_semana] ?? '';
      const turno = `${dia} ${info[0].hora} - ${info[0].titulo || 'Clase'}`;
      queuePushToSucursal(db, alumno.sucursal_id, {
        title: 'Nueva anotación',
        body: `${nombre} se anotó en ${turno}`,
      });
    }
    await invalidateActividadArrastrePortal(db, alumno.id);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.post('/api/alumno-portal/liberar', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { token, dni, sucursalId, turnoId } = req.body || {};
    if (!turnoId) return res.status(400).json({ error: 'Falta turnoId' });
    const resolved = await resolveAlumnoPortal(db, {
      token: (token || '').toString().trim(),
      dni: (dni || '').toString().trim(),
      sucursalId: (sucursalId || '').toString().trim(),
    });
    if (resolved.error) return res.status(resolved.error).json({ error: resolved.message });
    const alumno = resolved.alumno;
    const { rows: turnoRows } = await db.query('SELECT id, alumno_ids, dia_semana, hora FROM turnos WHERE id = $1 AND sucursal_id = $2', [turnoId, alumno.sucursal_id]);
    if (turnoRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
    await validarTiempoPortal(db, alumno.sucursal_id, { accion: 'liberar', semana: getSemanaActual(), turno: turnoRows[0] });
    const ids = (turnoRows[0].alumno_ids || []).filter((id) => id !== alumno.id);
    await db.query('UPDATE turnos SET alumno_ids = $1 WHERE id = $2 AND sucursal_id = $3', [ids, turnoId, alumno.sucursal_id]);
    await db.query(
      'INSERT INTO notificaciones (id, sucursal_id, tipo, alumno_id, turno_id) VALUES ($1, $2, $3, $4, $5)',
      [crypto.randomUUID(), alumno.sucursal_id, 'liberar', alumno.id, turnoId]
    );
    const { rows: info } = await db.query(
      'SELECT a.apellido, a.nombre, t.dia_semana, t.hora, t.titulo FROM alumnos a, turnos t WHERE a.id = $1 AND t.id = $2',
      [alumno.id, turnoId]
    );
    if (info.length > 0) {
      const nombre = [info[0].apellido, info[0].nombre].filter(Boolean).join(', ');
      const dia = DIAS_SEMANA_ES[info[0].dia_semana] ?? '';
      const turno = `${dia} ${info[0].hora} - ${info[0].titulo || 'Clase'}`;
      queuePushToSucursal(db, alumno.sucursal_id, {
        title: 'Cupo liberado',
        body: `${nombre} liberó cupo en ${turno}`,
      });
      queuePushToAlumnos(db, alumno.sucursal_id, (sub) => ({
        title: 'Cupo liberado',
        body: `${nombre} liberó cupo en ${turno}`,
        url: sub.link_token
          ? `/mi-clase?token=${encodeURIComponent(sub.link_token)}&modo=recuperar&notifTurnoId=${encodeURIComponent(turnoId)}&notifSemana=${encodeURIComponent(getSemanaActual())}&promptTomar=1`
          : `/mi-clase?modo=recuperar&notifTurnoId=${encodeURIComponent(turnoId)}&notifSemana=${encodeURIComponent(getSemanaActual())}&promptTomar=1`,
      }), { excludeAlumnoId: alumno.id });
    }
    await invalidateActividadArrastrePortal(db, alumno.id);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// --- Notificaciones (panel usuario: anotaciones y cancelaciones) ---
app.get('/api/notificaciones', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { rows } = await db.query(
      `SELECT n.id, n.tipo, n.created_at, n.leido,
        a.nombre AS alumno_nombre, a.apellido AS alumno_apellido,
        a.ficha_salud, a.ficha_salud_en,
        t.dia_semana, t.hora, t.titulo AS turno_titulo
       FROM notificaciones n
       JOIN alumnos a ON n.alumno_id = a.id
       LEFT JOIN turnos t ON n.turno_id = t.id
       WHERE n.sucursal_id = $1
       ORDER BY n.created_at DESC
       LIMIT 100`,
      [sid]
    );
    res.json(rows.map((r) => ({
      id: r.id,
      tipo: r.tipo,
      leido: !!r.leido,
      alumnoNombre: [r.alumno_apellido, r.alumno_nombre].filter(Boolean).join(', '),
      turnoDia: r.dia_semana != null ? (DIAS_SEMANA_ES[r.dia_semana] ?? `Día ${r.dia_semana}`) : '',
      turnoHora: r.hora || '',
      turnoTitulo: r.turno_titulo || (r.tipo === 'cumple' ? 'Cumpleaños' : r.tipo === 'ficha' ? 'Ficha de salud' : 'Clase'),
      detalle: r.tipo === 'ficha' ? textosAvisosFicha(fichaSaludDesdeFila(r)).join(' · ') : '',
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/notificaciones/marcar-leidas', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { todas, ids } = req.body || {};
    if (todas) {
      await db.query('UPDATE notificaciones SET leido = true WHERE sucursal_id = $1', [sid]);
    } else if (Array.isArray(ids) && ids.length > 0) {
      await db.query(
        'UPDATE notificaciones SET leido = true WHERE sucursal_id = $1 AND id = ANY($2)',
        [sid, ids]
      );
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Push al celular (Web Push) ---
async function sendPushToAudience(db, sucursalId, audience, payload, options = {}) {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    console.warn('[Push] No enviado: faltan VAPID_PUBLIC_KEY o VAPID_PRIVATE_KEY en el servidor. Configuralas en Railway (o .env).');
    return;
  }
  const excludeAlumnoId = options.excludeAlumnoId || null;
  const { rows } = await db.query(
    `SELECT ps.id, ps.endpoint, ps.p256dh, ps.auth, ps.alumno_id, a.link_token
       FROM push_subscriptions ps
       LEFT JOIN alumnos a ON a.id = ps.alumno_id
      WHERE ps.sucursal_id = $1
        AND ps.audiencia = $2
        AND ($3::text IS NULL OR ps.alumno_id IS DISTINCT FROM $3)`,
    [sucursalId, audience, excludeAlumnoId]
  );
  if (rows.length === 0) {
    console.warn('[Push] No enviado: ningún dispositivo registrado para', audience, 'en la sucursal', sucursalId);
    return;
  }
  let sent = 0;
  for (const sub of rows) {
    try {
      const payloadForSub = typeof payload === 'function' ? payload(sub) : payload;
      if (!payloadForSub) continue;
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payloadForSub),
        { TTL: 120 }
      );
      sent++;
    } catch (err) {
      if (err.statusCode === 410 || err.statusCode === 404) {
        await db.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]).catch(() => {});
        console.warn('[Push] Suscripción expirada, eliminada.');
      } else {
        console.error('[Push] Error', err.statusCode || err.message, 'endpoint:', sub.endpoint?.slice(0, 60));
      }
    }
  }
  if (sent > 0) {
    const logTitle = typeof payload === 'function' ? 'push personalizado' : payload.title;
    console.log('[Push] Enviado a', sent, 'dispositivo(s):', logTitle);
  }
}

function queuePushToAudience(db, sucursalId, audience, payload, options = {}) {
  Promise.resolve()
    .then(() => sendPushToAudience(db, sucursalId, audience, payload, options))
    .catch((err) => {
      console.error('[Push] Error async', err?.statusCode || err?.message || err);
    });
}

function queuePushToSucursal(db, sucursalId, payload) {
  queuePushToAudience(db, sucursalId, PUSH_AUDIENCE_ESTUDIO, payload);
}

function queuePushToAlumnos(db, sucursalId, payload, options = {}) {
  queuePushToAudience(db, sucursalId, PUSH_AUDIENCE_ALUMNO, payload, options);
}

/**
 * Aviso de cumpleaños ~8:00 hora Argentina.
 * Idempotente: una notificación por alumno por día.
 */
async function enviarAvisosCumpleanos() {
  const db = await getPool();
  if (!db) return;

  const { rows: clock } = await db.query(
    `SELECT
       (timezone('America/Argentina/Buenos_Aires', now()))::date AS hoy,
       EXTRACT(HOUR FROM timezone('America/Argentina/Buenos_Aires', now()))::int AS hora,
       EXTRACT(MINUTE FROM timezone('America/Argentina/Buenos_Aires', now()))::int AS minuto`
  );
  const hoy = clock[0]?.hoy;
  const hora = Number(clock[0]?.hora);
  const minuto = Number(clock[0]?.minuto);
  // Ventana 8:00–8:20 para no perder el tick si el proceso dormitó un rato
  if (!hoy || hora !== 8 || minuto > 20) return;

  const hoyStr = hoy.toISOString ? hoy.toISOString().slice(0, 10) : String(hoy).slice(0, 10);
  const { rows: cumpleaneros } = await db.query(
    `SELECT a.id, a.sucursal_id, a.nombre, a.apellido
       FROM alumnos a
      WHERE a.activo IS DISTINCT FROM false
        AND a.fecha_nacimiento IS NOT NULL
        AND to_char(a.fecha_nacimiento, 'MM-DD') = to_char($1::date, 'MM-DD')
        AND NOT EXISTS (
          SELECT 1 FROM notificaciones n
           WHERE n.alumno_id = a.id
             AND n.tipo = 'cumple'
             AND (timezone('America/Argentina/Buenos_Aires', n.created_at))::date = $1::date
        )`,
    [hoyStr]
  );
  if (!cumpleaneros.length) return;

  for (const a of cumpleaneros) {
    const nombre = [a.apellido, a.nombre].filter(Boolean).join(', ');
    try {
      await db.query(
        'INSERT INTO notificaciones (id, sucursal_id, tipo, alumno_id, turno_id) VALUES ($1, $2, $3, $4, NULL)',
        [crypto.randomUUID(), a.sucursal_id, 'cumple', a.id]
      );
      queuePushToSucursal(db, a.sucursal_id, {
        title: '🎂 Cumpleaños hoy',
        body: `${nombre} cumple años hoy. ¡Recordalo en la clase!`,
        url: '/calendario',
      });
      console.log('[Cumple]', a.sucursal_id, nombre);
    } catch (err) {
      console.error('[Cumple] Error avisando', a.id, err.message);
    }
  }
}

let cumpleJobStarted = false;
function startCumpleanosJob() {
  if (cumpleJobStarted) return;
  cumpleJobStarted = true;
  const tick = () => {
    enviarAvisosCumpleanos().catch((err) => console.error('[Cumple] job', err?.message || err));
  };
  // Primer chequeo al arrancar (por si reinicia dentro de la ventana de las 8)
  setTimeout(tick, 15_000);
  setInterval(tick, 60_000);
}

function getPushErrorMessage(err) {
  const status = err?.statusCode ? ` (${err.statusCode})` : '';
  const detail = err?.body || err?.message || 'Error desconocido';
  return `${detail}${status}`;
}

app.get('/api/push-vapid-public', (req, res) => {
  if (!VAPID_PUBLIC) return res.status(503).json({ error: 'Notificaciones push no configuradas' });
  res.json({ vapidPublicKey: VAPID_PUBLIC });
});

app.get('/api/push-status', async (req, res) => {
  try {
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(401).json({ error: 'No autorizado' });
    const db = await getPool();
    if (!db) return res.json({ configured: !!VAPID_PUBLIC, subscriptionsCount: 0 });
    const { rows } = await db.query(
      'SELECT COUNT(*) AS n FROM push_subscriptions WHERE sucursal_id = $1 AND audiencia = $2',
      [sid, PUSH_AUDIENCE_ESTUDIO]
    );
    res.json({
      configured: !!(VAPID_PUBLIC && VAPID_PRIVATE),
      subscriptionsCount: parseInt(rows[0]?.n || '0', 10),
    });
  } catch (e) {
    res.json({ configured: !!VAPID_PUBLIC, subscriptionsCount: 0 });
  }
});

app.post('/api/push-subscribe', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { subscription } = req.body || {};
    if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
      return res.status(503).json({ error: 'Faltan configurar las notificaciones push en el servidor.' });
    }
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ error: 'Suscripción inválida' });
    }
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO push_subscriptions (id, sucursal_id, audiencia, alumno_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (endpoint) DO UPDATE SET sucursal_id = $2, audiencia = $3, alumno_id = $4, p256dh = $6, auth = $7`,
      [id, sid, PUSH_AUDIENCE_ESTUDIO, null, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
    );
    try {
      await webpush.sendNotification(
        { endpoint: subscription.endpoint, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } },
        JSON.stringify({
          title: 'Notificaciones activadas',
          body: 'Listo: este dispositivo ya puede recibir avisos del estudio.',
        }),
        { TTL: 60 }
      );
    } catch (err) {
      console.error('[Push test sucursal] Error', err?.statusCode || err?.message, 'endpoint:', subscription.endpoint?.slice(0, 60));
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        await db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [subscription.endpoint]).catch(() => {});
      }
      return res.status(500).json({ error: `Se registró el dispositivo, pero falló la notificación de prueba: ${getPushErrorMessage(err)}` });
    }
    res.json({ ok: true, testSent: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Asistencias ---
app.get('/api/asistencias', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { rows } = await db.query(
      'SELECT asi.* FROM asistencias asi JOIN turnos t ON asi.turno_id = t.id WHERE t.sucursal_id = $1 ORDER BY asi.created_at DESC',
      [req.user.sucursalId]
    );
    res.json(rows.map((r) => ({
      id: r.id,
      turnoId: r.turno_id,
      alumnoId: r.alumno_id,
      estado: r.estado,
      creditoOtorgado: r.credito_otorgado === true,
      semana: canonicalizarSemana(r.semana),
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/asistencias/by-semana/:semana', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { rows } = await db.query(
      'SELECT asi.* FROM asistencias asi JOIN turnos t ON asi.turno_id = t.id WHERE asi.semana = ANY($1) AND t.sucursal_id = $2',
      [semanasEquivalentes(req.params.semana), req.user.sucursalId]
    );
    res.json(rows.map((r) => ({
      id: r.id,
      turnoId: r.turno_id,
      alumnoId: r.alumno_id,
      estado: r.estado,
      creditoOtorgado: r.credito_otorgado === true,
      semana: canonicalizarSemana(r.semana),
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/asistencias', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body;
    await db.query(
      'INSERT INTO asistencias (id, turno_id, alumno_id, estado, credito_otorgado, semana, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [b.id, b.turnoId, b.alumnoId, b.estado || null, b.creditoOtorgado === true, canonicalizarSemana(b.semana), b.createdAt || new Date().toISOString()]
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/asistencias/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    if (b.estado !== undefined) { updates.push(`estado = $${i++}`); values.push(b.estado); }
    if (b.creditoOtorgado !== undefined) { updates.push(`credito_otorgado = $${i++}`); values.push(b.creditoOtorgado === true); }
    if (updates.length === 0) return res.status(400).json({ error: 'Nada que actualizar' });
    values.push(req.params.id);
    await db.query(`UPDATE asistencias SET ${updates.join(', ')} WHERE id = $${i}`, values);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/asistencias/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    await db.query('DELETE FROM asistencias WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/asistencias/by-semana/:semana', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    await db.query('DELETE FROM asistencias WHERE semana = ANY($1)', [semanasEquivalentes(req.params.semana)]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Recuperaciones: alumnos temporales para recuperar clase (desaparecen al reiniciar semana)
app.get('/api/recuperaciones/by-semana/:semana', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { rows } = await db.query(
      `SELECT r.id, r.turno_id AS "turnoId", r.alumno_id AS "alumnoId", r.semana, r.usa_credito AS "usaCredito", r.created_at AS "createdAt"
       FROM recuperaciones r
       JOIN turnos t ON r.turno_id = t.id AND t.sucursal_id = $1
       WHERE r.semana = ANY($2)`,
      [sid, semanasEquivalentes(req.params.semana)]
    );
    res.json(rows.map((r) => ({ ...r, semana: canonicalizarSemana(r.semana) })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/liberaciones-semana/by-semana/:semana', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { rows } = await db.query(
      `SELECT l.id, l.turno_id AS "turnoId", l.alumno_id AS "alumnoId", l.semana, l.created_at AS "createdAt"
       FROM liberaciones_semana l
       JOIN turnos t ON l.turno_id = t.id AND t.sucursal_id = $1
       WHERE l.semana = ANY($2)`,
      [sid, semanasEquivalentes(req.params.semana)]
    );
    res.json(rows.map((r) => ({ ...r, semana: canonicalizarSemana(r.semana) })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/liberaciones-semana', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { turnoId, alumnoId, semana: semanaRaw } = req.body || {};
    const semana = canonicalizarSemana(semanaRaw);
    if (!turnoId || !alumnoId || !semanaRaw) {
      return res.status(400).json({ error: 'Faltan turnoId, alumnoId o semana' });
    }
    const { rows: turnoRows } = await db.query(
      'SELECT id, alumno_ids FROM turnos WHERE id = $1 AND sucursal_id = $2',
      [turnoId, sid]
    );
    if (turnoRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
    const turno = turnoRows[0];
    const ids = turno.alumno_ids || [];
    if (!ids.includes(alumnoId)) {
      return res.status(400).json({ error: 'Ese alumno no tiene esta clase fija.' });
    }
    const { rows: alumnoRows } = await db.query(
      'SELECT id FROM alumnos WHERE id = $1 AND sucursal_id = $2 LIMIT 1',
      [alumnoId, sid]
    );
    if (alumnoRows.length === 0) return res.status(404).json({ error: 'Alumno no encontrado' });
    const { rows: insRows } = await db.query(
      'SELECT semana_desde FROM inscripciones_turno WHERE turno_id = $1 AND alumno_id = $2 LIMIT 1',
      [turnoId, alumnoId]
    );
    if (insRows.length > 0 && !semanaDesdeAplica(insRows[0].semana_desde, semana)) {
      return res.status(400).json({ error: 'El alumno todavía no tiene esa clase asignada en esa semana.' });
    }
    const { rows: libRows } = await db.query(
      'SELECT id, turno_id AS "turnoId", alumno_id AS "alumnoId", semana, created_at AS "createdAt" FROM liberaciones_semana WHERE turno_id = $1 AND alumno_id = $2 AND semana = ANY($3)',
      [turnoId, alumnoId, semanasEquivalentes(semana)]
    );
    if (libRows.length > 0) return res.json(libRows[0]);
    const id = crypto.randomUUID();
    await db.query(
      'INSERT INTO liberaciones_semana (id, turno_id, alumno_id, semana, created_at) VALUES ($1, $2, $3, $4, NOW())',
      [id, turnoId, alumnoId, semana]
    );
    await db.query(
      'UPDATE alumnos SET clases_para_recuperar = COALESCE(clases_para_recuperar, 0) + 1 WHERE id = $1 AND sucursal_id = $2',
      [alumnoId, sid]
    );
    res.status(201).json({ id, turnoId, alumnoId, semana, createdAt: new Date().toISOString() });
    void invalidateActividadArrastrePortal(db, alumnoId).catch((err) => {
      console.error('[liberaciones-semana] invalidar arrastre', err);
    });
    return;
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/liberaciones-semana/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { rows: libRows } = await db.query(
      `SELECT l.id, l.turno_id, l.alumno_id, l.semana,
              a.id AS alumno_id_full, a.sucursal_id, a.actividad_id, a.clases_para_recuperar
         FROM liberaciones_semana l
         JOIN turnos t ON l.turno_id = t.id AND t.sucursal_id = $1
         JOIN alumnos a ON l.alumno_id = a.id AND a.sucursal_id = $1
        WHERE l.id = $2`,
      [sid, req.params.id]
    );
    if (libRows.length === 0) return res.status(404).json({ error: 'Liberación no encontrada' });
    const lib = libRows[0];
    const alumno = {
      id: lib.alumno_id_full,
      sucursal_id: lib.sucursal_id,
      actividad_id: lib.actividad_id,
      clases_para_recuperar: lib.clases_para_recuperar,
    };
    const semanaVista = canonicalizarSemana(lib.semana);
    const { rows: allTurnoRows } = await db.query(
      'SELECT id, alumno_ids, dia_semana, hora, titulo FROM turnos WHERE sucursal_id = $1',
      [sid]
    );
    const ctx = await getPortalRecuperacionContext(db, alumno, semanaVista, allTurnoRows);
    const recuperacionesConCreditoPorLiberacion = ctx.recuperacionesSemana.filter((r) => r.origen_credito === 'liberacion').length;
    const hayCreditoDeLiberacionSinUsar = ctx.liberacionesSemana.length > recuperacionesConCreditoPorLiberacion;
    // Desde el estudio se cancela la liberación: no aplicar el tope de pack semanal del portal (solo cupo del turno).
    const { rows: turnoLibRows } = await db.query(
      'SELECT dia_semana, hora FROM turnos WHERE id = $1 AND sucursal_id = $2',
      [lib.turno_id, sid]
    );
    if (turnoLibRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
    let rowCount = 0;
    await withCupoSlotLock(db, sid, turnoLibRows[0].dia_semana, turnoLibRows[0].hora, semanaVista, async (client) => {
      const oCup = await ocupacionEfectivaTurnoSemana(client, lib.turno_id, semanaVista, sid, [req.params.id]);
      if (!oCup) {
        const err = new Error('Turno no encontrado');
        err.status = 404;
        throw err;
      }
      if (oCup.ocupacion > oCup.cupo) {
        const err = new Error('No se puede cancelar la liberación porque ya no hay cupo en la clase.');
        err.status = 400;
        throw err;
      }
      ({ rowCount } = await client.query('DELETE FROM liberaciones_semana WHERE id = $1', [req.params.id]));
      const despues = await ocupacionEfectivaTurnoSemana(client, lib.turno_id, semanaVista, sid);
      if (despues && despues.ocupacion > despues.cupo) {
        const err = new Error('No se puede cancelar la liberación porque ya no hay cupo en la clase.');
        err.status = 400;
        throw err;
      }
    });
    if (rowCount === 0) return res.status(404).json({ error: 'Liberación no encontrada' });
    if (hayCreditoDeLiberacionSinUsar) {
      await db.query(
        'UPDATE alumnos SET clases_para_recuperar = GREATEST(0, COALESCE(clases_para_recuperar, 0) - 1) WHERE id = $1 AND sucursal_id = $2',
        [alumno.id, sid]
      );
    }
    await invalidateActividadArrastrePortal(db, alumno.id);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.post('/api/recuperaciones', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { turnoId, alumnoId, semana: semanaRaw } = req.body || {};
    const semana = canonicalizarSemana(semanaRaw);
    if (!turnoId || !alumnoId || !semanaRaw) return res.status(400).json({ error: 'Faltan turnoId, alumnoId o semana' });
    const { rows: turnoRows } = await db.query(
      'SELECT id, dia_semana, hora FROM turnos WHERE id = $1 AND sucursal_id = $2',
      [turnoId, sid]
    );
    if (turnoRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
    const slotTurnos = await getTurnosEnSlot(db, sid, turnoRows[0].dia_semana, turnoRows[0].hora);
    if (slotTurnos.length > 1) {
      await unificarTurnosDuplicadosSucursal(db, sid);
    }
    const enSlot = await getTurnosEnSlot(db, sid, turnoRows[0].dia_semana, turnoRows[0].hora);
    const sorted = [...enSlot].sort((a, b) => {
      const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (ta !== tb) return ta - tb;
      return String(a.id).localeCompare(String(b.id));
    });
    const turnoIdFinal = sorted.length ? sorted[0].id : turnoId;
    const id = crypto.randomUUID();
    // Anotación y descuento van en la misma transacción: si el alumno tiene crédito, siempre se descuenta 1.
    const resultado = await withCupoSlotLock(db, sid, turnoRows[0].dia_semana, turnoRows[0].hora, semana, async (client) => {
      const { rows: alumnoRows } = await client.query(
        'SELECT id, COALESCE(clases_para_recuperar, 0) AS saldo FROM alumnos WHERE id = $1 AND sucursal_id = $2 FOR UPDATE',
        [alumnoId, sid]
      );
      if (alumnoRows.length === 0) {
        const err = new Error('Alumno no encontrado');
        err.status = 404;
        throw err;
      }
      const saldo = Math.max(0, Number(alumnoRows[0].saldo) || 0);
      const { rows: dupRec } = await client.query(
        'SELECT id, usa_credito FROM recuperaciones WHERE alumno_id = $1 AND turno_id = $2 AND semana = ANY($3) LIMIT 1',
        [alumnoId, turnoIdFinal, semanasEquivalentes(semana)]
      );
      if (dupRec.length > 0) {
        return { id: dupRec[0].id, usaCredito: !!dupRec[0].usa_credito, clasesParaRecuperar: saldo, yaExistia: true };
      }
      const usaCredito = saldo > 0;
      let origenCredito = null;
      if (usaCredito) {
        const pack = await computePortalPackWeek(client, { id: alumnoId }, semana, []);
        origenCredito = pack.liberacionesPendientesTotales > 0 ? 'liberacion' : 'saldo';
      }
      const ocupacion = await ocupacionEfectivaSlotSemana(
        client,
        sid,
        turnoRows[0].dia_semana,
        turnoRows[0].hora,
        semana
      );
      if (ocupacion && ocupacion.ocupacion >= ocupacion.cupo) {
        const err = new Error('Esta clase ya tiene el cupo completo para esa semana.');
        err.status = 400;
        throw err;
      }
      await client.query(
        'INSERT INTO recuperaciones (id, turno_id, alumno_id, semana, usa_credito, origen_credito, created_at) VALUES ($1, $2, $3, $4, $5, $6, NOW())',
        [id, turnoIdFinal, alumnoId, semana, usaCredito, origenCredito]
      );
      if (usaCredito) {
        await client.query(
          'UPDATE alumnos SET clases_para_recuperar = GREATEST(0, COALESCE(clases_para_recuperar, 0) - 1) WHERE id = $1 AND sucursal_id = $2',
          [alumnoId, sid]
        );
      }
      const despues = await ocupacionEfectivaSlotSemana(
        client,
        sid,
        turnoRows[0].dia_semana,
        turnoRows[0].hora,
        semana
      );
      if (cupoQuedoExcedido(ocupacion, despues)) {
        const err = new Error('Esta clase ya tiene el cupo completo para esa semana.');
        err.status = 400;
        throw err;
      }
      return { id, usaCredito, clasesParaRecuperar: usaCredito ? saldo - 1 : saldo, yaExistia: false };
    });
    const { yaExistia, ...datos } = resultado;
    if (!yaExistia) await invalidateActividadArrastrePortal(db, alumnoId);
    res.status(yaExistia ? 200 : 201).json({ ...datos, turnoId: turnoIdFinal, alumnoId, semana, createdAt: new Date().toISOString() });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.delete('/api/recuperaciones/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { rows: delRows } = await db.query(
      'DELETE FROM recuperaciones r USING turnos t WHERE r.turno_id = t.id AND t.sucursal_id = $1 AND r.id = $2 RETURNING r.alumno_id AS alumno_id',
      [sid, req.params.id]
    );
    if (delRows.length === 0) return res.status(404).json({ error: 'Recuperación no encontrada' });
    await invalidateActividadArrastrePortal(db, delRows[0].alumno_id);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/recuperaciones/by-semana/:semana', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { rows: affectedRows } = await db.query(
      `SELECT DISTINCT r.alumno_id FROM recuperaciones r
       JOIN turnos t ON r.turno_id = t.id AND t.sucursal_id = $1
       WHERE r.semana = ANY($2)`,
      [sid, semanasEquivalentes(req.params.semana)]
    );
    await db.query(
      'DELETE FROM recuperaciones r USING turnos t WHERE r.turno_id = t.id AND t.sucursal_id = $1 AND r.semana = ANY($2)',
      [sid, semanasEquivalentes(req.params.semana)]
    );
    for (const row of affectedRows) {
      await invalidateActividadArrastrePortal(db, row.alumno_id);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Inscripciones turno: alumno en turno desde qué semana (semanas anteriores no lo muestran)
app.get('/api/inscripciones-turno', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { rows } = await db.query(
      `SELECT i.id, i.turno_id AS "turnoId", i.alumno_id AS "alumnoId", i.semana_desde AS "semanaDesde",
              COALESCE(i.a_prueba, false) AS "aPrueba", i.created_at AS "createdAt"
       FROM inscripciones_turno i
       JOIN turnos t ON i.turno_id = t.id AND t.sucursal_id = $1`,
      [sid]
    );
    res.json(rows.map((r) => ({ ...r, semanaDesde: canonicalizarSemana(r.semanaDesde) })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/inscripciones-turno', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    const { turnoId, alumnoId, semanaDesde: semanaDesdeRaw, aPrueba } = req.body || {};
    const semanaDesde = canonicalizarSemana(semanaDesdeRaw);
    if (!turnoId || !alumnoId || !semanaDesdeRaw) return res.status(400).json({ error: 'Faltan turnoId, alumnoId o semanaDesde' });
    const { rows: turnoRows } = await db.query(
      'SELECT id, dia_semana, hora, alumno_ids FROM turnos WHERE id = $1 AND sucursal_id = $2',
      [turnoId, sid]
    );
    if (turnoRows.length === 0) return res.status(404).json({ error: 'Turno no encontrado' });
    const esPrueba = aPrueba === true;
    const id = crypto.randomUUID();
    let inscripcionId = id;
    await withCupoSlotLock(db, sid, turnoRows[0].dia_semana, turnoRows[0].hora, semanaDesde, async (client) => {
      const { rows: exist } = await client.query(
        'SELECT id FROM inscripciones_turno WHERE turno_id = $1 AND alumno_id = $2 LIMIT 1',
        [turnoId, alumnoId]
      );
      if (exist.length > 0) {
        inscripcionId = exist[0].id;
        if (esPrueba) {
          await client.query('UPDATE inscripciones_turno SET a_prueba = true WHERE id = $1', [exist[0].id]);
        }
        return;
      }
      const ocupacionAntes = await ocupacionEfectivaSlotSemana(
        client,
        sid,
        turnoRows[0].dia_semana,
        turnoRows[0].hora,
        semanaDesde
      );
      inscripcionId = await asegurarInscripcionTurno(client, turnoId, alumnoId, semanaDesde, esPrueba);
      const ocupacionDespues = await ocupacionEfectivaSlotSemana(
        client,
        sid,
        turnoRows[0].dia_semana,
        turnoRows[0].hora,
        semanaDesde
      );
      if (cupoQuedoExcedido(ocupacionAntes, ocupacionDespues)) {
        const err = new Error('Esta clase ya tiene el cupo completo para esa semana.');
        err.status = 400;
        throw err;
      }
    });
    res.status(201).json({ id: inscripcionId, turnoId, alumnoId, semanaDesde, aPrueba: esPrueba, createdAt: new Date().toISOString() });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.delete('/api/inscripciones-turno/:turnoId/:alumnoId', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    await db.query(
      'DELETE FROM inscripciones_turno i USING turnos t WHERE i.turno_id = t.id AND t.sucursal_id = $1 AND i.turno_id = $2 AND i.alumno_id = $3',
      [sid, req.params.turnoId, req.params.alumnoId]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Auth login (contra la BDD)
app.post('/api/auth/login', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ ok: false, error: 'Base de datos no configurada' });
    const { usuario, password } = req.body || {};
    if (!usuario || !password) return res.status(400).json({ ok: false, error: 'Faltan usuario o contraseña' });
    const u = usuario.trim();
    const adminUserEnv = (process.env.ADMIN_USER || 'adminF').trim();
    const isAdminUser = u === adminUserEnv;
    const { rows: adminRows } = await queryWithRetry(db, 'SELECT id, clave_hash FROM admin WHERE usuario = $1', [u]);
    if (adminRows.length > 0) {
      const valid = await bcrypt.compare(password, adminRows[0].clave_hash);
      if (!valid) return res.status(401).json({ ok: false, error: 'Usuario o contraseña incorrectos' });
      const token = jwt.sign({ role: 'admin', sub: adminRows[0].id }, JWT_SECRET, { expiresIn: '7d' });
      return res.json({ ok: true, token, role: 'admin' });
    }
    if (isAdminUser) {
      return res.status(401).json({
        ok: false,
        error: 'Cuenta admin no configurada en la base de datos. Ejecutá: npm run db:schema (con DATABASE_URL). Para actualizar usuario/contraseña: npm run admin:update (con ADMIN_USER y ADMIN_PASSWORD).',
      });
    }
    const { rows: sucRows } = await queryWithRetry(
      db,
      `SELECT id, nombre_lugar, usuario, clave_hash, foto_perfil, activa, fecha_vencimiento_cuenta, planificacion_habilitada
         FROM sucursales
        WHERE LOWER(TRIM(usuario)) = LOWER(TRIM($1))
        LIMIT 1`,
      [u]
    );
    if (sucRows.length === 0) return res.status(401).json({ ok: false, error: 'Usuario o contraseña incorrectos' });
    const valid = await bcrypt.compare(password, sucRows[0].clave_hash);
    if (!valid) return res.status(401).json({ ok: false, error: 'Usuario o contraseña incorrectos' });
    const s = sucRows[0];
    if (s.activa === false) {
      return res.status(403).json({
        ok: false,
        error: 'Cuenta desactivada por falta de pago. Contactá al administrador para regularizar.',
      });
    }
    if (s.fecha_vencimiento_cuenta && new Date(s.fecha_vencimiento_cuenta) < new Date()) {
      return res.status(403).json({
        ok: false,
        error: 'Cuenta desactivada por falta de pago. Contactá al administrador para regularizar.',
      });
    }
    const token = jwt.sign(
      { role: 'sucursal', sub: s.id, sucursalId: s.id },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    return res.json({
      ok: true,
      token,
      role: 'sucursal',
      sucursalId: s.id,
      sucursalNombre: s.nombre_lugar,
      fotoPerfil: s.foto_perfil || null,
      planificacionHabilitada: s.planificacion_habilitada === true,
    });
  } catch (e) {
    console.error('[auth/login]', e);
    const status = isDbConnectionError(e) ? 503 : 500;
    res.status(status).json({ ok: false, error: mapDbErrorForClient(e) });
  }
});

// Seed de prueba (10 actividades, 100 alumnos, turnos) — para ejecutar en Railway
const SEED_ACTIVIDADES = [
  { nombre: 'Pilates Mat', precio: 25000 },
  { nombre: 'Pilates Reformer', precio: 32000 },
  { nombre: 'Pilates con Aro', precio: 28000 },
  { nombre: 'Estiramiento', precio: 18000 },
  { nombre: 'Pilates Suelo', precio: 22000 },
  { nombre: 'Pilates Integrativo', precio: 30000 },
  { nombre: 'Pilates Prenatal', precio: 28000 },
  { nombre: 'Pilates para Adultos Mayores', precio: 20000 },
  { nombre: 'Pilates Avanzado', precio: 35000 },
  { nombre: 'Pilates Inicial', precio: 20000 },
];
const SEED_NOMBRES = ['Francisco', 'María', 'Juan', 'Ana', 'Carlos', 'Lucía', 'Martín', 'Sofía', 'Diego', 'Valentina', 'Javier', 'Camila', 'Luis', 'Victoria', 'Pablo', 'Emma', 'Andrés', 'Miguel', 'Ricardo', 'Fernando', 'Gonzalo', 'Emilio', 'Alejandro', 'Daniel', 'Gabriel', 'Héctor', 'Ignacio', 'Nicolás'];
const SEED_APELLIDOS = ['García', 'Rodríguez', 'Martínez', 'López', 'González', 'Pérez', 'Fernández', 'Gómez', 'Díaz', 'Torres', 'Ruiz', 'Hernández', 'Sánchez', 'Romero', 'Flores', 'Acosta', 'Benítez', 'Silva', 'Mendoza', 'Castro', 'Vargas', 'Ríos', 'Suárez', 'Molina', 'Ortiz', 'Núñez', 'Cabrera', 'Ramos', 'Vega', 'Luna'];
const SEED_HORARIOS = ['07:00', '08:00', '09:00', '10:00', '11:00', '12:00', '16:00', '17:00', '18:00', '19:00', '20:00'];

function seedRandomItem(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}
function seedRandomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

app.post('/api/seed-demo', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sid = req.user?.sucursalId;
    if (!sid) return res.status(403).json({ error: 'Tenés que estar logueado como sucursal para cargar datos de prueba' });
    const client = await db.connect();
    try {
      const actividadIds = [];
      for (let i = 0; i < SEED_ACTIVIDADES.length; i++) {
        const id = `act-demo-${crypto.randomUUID().slice(0, 8)}-${i + 1}`;
        await client.query(
          'INSERT INTO actividades (id, sucursal_id, nombre, precio) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET nombre = $3, precio = $4',
          [id, sid, SEED_ACTIVIDADES[i].nombre, SEED_ACTIVIDADES[i].precio]
        );
        actividadIds.push(id);
      }
      let { rows: profs } = await client.query('SELECT id FROM profesores WHERE sucursal_id = $1 LIMIT 2', [sid]);
      const profesorIds = profs.map((r) => r.id);
      if (profesorIds.length < 2) {
        const [nombres, apellidos] = [['Laura', 'Pedro'], ['Pilates', 'Instructor']];
        for (let i = profesorIds.length; i < 2; i++) {
          const id = crypto.randomUUID();
          await client.query('INSERT INTO profesores (id, sucursal_id, nombre, apellido) VALUES ($1, $2, $3, $4)', [id, sid, nombres[i], apellidos[i]]);
          profesorIds.push(id);
        }
      }
      for (let i = 0; i < 100; i++) {
        const id = crypto.randomUUID();
        const dni = `90${String(i).padStart(6, '0')}`;
        const nombre = seedRandomItem(SEED_NOMBRES);
        const apellido = seedRandomItem(SEED_APELLIDOS);
        const telefono = `223${String(seedRandomInt(1000000, 9999999))}`;
        const email = `demo${i}+${nombre.toLowerCase()}@prueba.com`;
        const actividadId = seedRandomItem(actividadIds);
        const f = new Date();
        f.setDate(f.getDate() + seedRandomInt(-10, 30));
        const fechaVencStr = f.toISOString().slice(0, 10);
        const dniUnico = `90-${sid.slice(0, 6)}-${String(i).padStart(4, '0')}`;
        await client.query(
          'INSERT INTO alumnos (id, sucursal_id, nombre, apellido, dni, telefono, email, fecha_vencimiento_cuota, actividad_id, clases_asistidas, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, NOW())',
          [id, sid, nombre, apellido, dniUnico, telefono, email, fechaVencStr, actividadId]
        );
      }
      const { rows: alumnosRows } = await client.query("SELECT id FROM alumnos WHERE sucursal_id = $1 AND dni LIKE '90-%'", [sid]);
      const idsParaTurnos = alumnosRows.map((r) => r.id);
      let turnosCreados = 0;
      for (let dia = 0; dia < 6; dia++) {
        for (const hora of SEED_HORARIOS) {
          const turnoId = crypto.randomUUID();
          const profesorId = seedRandomItem(profesorIds);
          const cantidad = idsParaTurnos.length === 0 ? 0 : seedRandomInt(3, Math.min(10, idsParaTurnos.length));
          const shuffled = [...idsParaTurnos].sort(() => Math.random() - 0.5);
          const asignados = cantidad === 0 ? [] : shuffled.slice(0, cantidad);
          await client.query(
            'INSERT INTO turnos (id, sucursal_id, dia_semana, hora, titulo, profesor_id, alumno_ids, cupo, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 6, NOW())',
            [turnoId, sid, dia, hora, `Clase ${hora}`, profesorId, asignados]
          );
          turnosCreados++;
        }
      }
      res.json({
        ok: true,
        actividades: actividadIds.length,
        alumnos: idsParaTurnos.length,
        turnos: turnosCreados,
        mensaje: 'Seed de prueba listo. Recargá la app.',
      });
    } finally {
      client.release();
    }
  } catch (e) {
    console.error('Error seed-demo:', e);
    res.status(500).json({ error: e.message, ok: false });
  }
});

// --- Admin: sucursales ---
app.get('/api/admin/sucursales', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const { rows } = await db.query(
      `SELECT s.id, s.nombre_lugar, s.usuario, s.foto_perfil, s.pago_mensual, s.fecha_vencimiento_cuenta, s.activa,
        s.planificacion_habilitada,
        s.hora_inicio_manana, s.hora_fin_manana, s.hora_inicio_tarde, s.hora_fin_tarde,
        s.horas_antes_anotarse_clase, s.horas_antes_liberar_clase,
        s.minutos_antes_liberar_clase, s.minutos_antes_anotarse_clase, s.created_at,
        (SELECT COUNT(*) FROM alumnos a WHERE a.sucursal_id = s.id) AS cantidad_alumnos,
        (SELECT COUNT(*) FROM actividades ac WHERE ac.sucursal_id = s.id) AS cantidad_actividades,
        (SELECT COUNT(*) FROM profesores p WHERE p.sucursal_id = s.id) AS cantidad_profesores
       FROM sucursales s ORDER BY s.created_at DESC`
    );
    res.json(rows.map((r) => {
      const pl = sucursalPlazosPortalMinutosDesdeRow(r);
      return {
      id: r.id,
      nombreLugar: r.nombre_lugar,
      usuario: r.usuario,
      fotoPerfil: r.foto_perfil,
      pagoMensual: r.pago_mensual != null ? Number(r.pago_mensual) : null,
      fechaVencimientoCuenta: r.fecha_vencimiento_cuenta ? r.fecha_vencimiento_cuenta.toISOString().slice(0, 10) : null,
      activa: r.activa !== false,
      planificacionHabilitada: r.planificacion_habilitada === true,
      horaInicioManana: r.hora_inicio_manana || '07:00',
      horaFinManana: r.hora_fin_manana || '12:00',
      horaInicioTarde: r.hora_inicio_tarde || '16:00',
      horaFinTarde: r.hora_fin_tarde || '21:00',
      minutosAntesAnotarseClase: pl.minutosAntesAnotarseClase,
      minutosAntesLiberarClase: pl.minutosAntesLiberarClase,
      createdAt: r.created_at?.toISOString?.() ?? r.created_at,
      cantidadAlumnos: Number(r.cantidad_alumnos ?? 0),
      cantidadActividades: Number(r.cantidad_actividades ?? 0),
      cantidadProfesores: Number(r.cantidad_profesores ?? 0),
    };
    }));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/sucursales', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body;
    const id = crypto.randomUUID();
    const hash = await bcrypt.hash(b.password || '1234', 10);
    await db.query(
      `INSERT INTO sucursales (id, nombre_lugar, usuario, clave_hash, foto_perfil, pago_mensual, fecha_vencimiento_cuenta, activa)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true)`,
      [
        id,
        (b.nombreLugar || b.nombre_lugar || '').trim(),
        (b.usuario || '').trim(),
        hash,
        b.fotoPerfil || b.foto_perfil || null,
        b.pagoMensual != null ? b.pagoMensual : null,
        b.fechaVencimientoCuenta || null,
      ]
    );
    res.status(201).json({ ok: true, id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/admin/sucursales/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const b = req.body;
    const updates = [];
    const values = [];
    let i = 1;
    if (b.nombreLugar !== undefined) { updates.push(`nombre_lugar = $${i++}`); values.push(b.nombreLugar); }
    if (b.usuario !== undefined) { updates.push(`usuario = $${i++}`); values.push(b.usuario); }
    if (b.password !== undefined && b.password.trim() !== '') {
      const hash = await bcrypt.hash(b.password, 10);
      updates.push(`clave_hash = $${i++}`);
      values.push(hash);
    }
    if (b.fotoPerfil !== undefined) { updates.push(`foto_perfil = $${i++}`); values.push(b.fotoPerfil); }
    if (b.pagoMensual !== undefined) { updates.push(`pago_mensual = $${i++}`); values.push(b.pagoMensual === '' || b.pagoMensual == null ? null : Number(b.pagoMensual)); }
    if (b.fechaVencimientoCuenta !== undefined) { updates.push(`fecha_vencimiento_cuenta = $${i++}`); values.push(b.fechaVencimientoCuenta || null); }
    if (typeof b.activa === 'boolean') { updates.push(`activa = $${i++}`); values.push(b.activa); }
    if (b.horaInicioManana !== undefined) { updates.push(`hora_inicio_manana = $${i++}`); values.push(b.horaInicioManana || '07:00'); }
    if (b.horaFinManana !== undefined) { updates.push(`hora_fin_manana = $${i++}`); values.push(b.horaFinManana || '12:00'); }
    if (b.horaInicioTarde !== undefined) { updates.push(`hora_inicio_tarde = $${i++}`); values.push(b.horaInicioTarde || '16:00'); }
    if (b.horaFinTarde !== undefined) { updates.push(`hora_fin_tarde = $${i++}`); values.push(b.horaFinTarde || '21:00'); }
    if (b.minutosAntesAnotarseClase !== undefined) { updates.push(`minutos_antes_anotarse_clase = $${i++}`); values.push(Math.max(0, parseInt(b.minutosAntesAnotarseClase, 10) || 0)); }
    if (b.minutosAntesLiberarClase !== undefined) { updates.push(`minutos_antes_liberar_clase = $${i++}`); values.push(Math.max(0, parseInt(b.minutosAntesLiberarClase, 10) || 0)); }
    if (typeof b.planificacionHabilitada === 'boolean') { updates.push(`planificacion_habilitada = $${i++}`); values.push(b.planificacionHabilitada); }
    if (updates.length === 0) return res.status(400).json({ error: 'Nada que actualizar' });
    values.push(req.params.id);
    await db.query(`UPDATE sucursales SET ${updates.join(', ')} WHERE id = $${i}`, values);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Healthcheck de Railway: debe responder 200 siempre que el proceso esté vivo (sin depender de Postgres).
app.get('/health', (req, res) => {
  res.json({ ok: true });
});

// Health (comprueba si hay DATABASE_URL y conexión; no usar como healthcheck de deploy)
app.get('/api/health', async (req, res) => {
  const payload = { ok: true, db: false };
  try {
    const db = await getPool();
    if (!db) {
      payload.error = 'Sin DATABASE_URL';
      return res.json(payload);
    }
    await queryWithRetry(db, 'SELECT 1 AS ok', [], { retries: 1, timeoutMs: 8000 });
    payload.db = true;
    res.json(payload);
  } catch (e) {
    console.error('[health]', e);
    payload.error = mapDbErrorForClient(e);
    res.json(payload);
  }
});

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getRequestOrigin(req) {
  return `${req.protocol}://${req.get('host')}`;
}

async function resolveSucursalBrandForPublicRequest(db, req) {
  if (!db) return null;
  const sucursalId = (req.query.sucursalId || '').toString().trim();
  const token = (req.query.token || '').toString().trim();

  if (sucursalId) {
    const { rows } = await db.query(
      'SELECT id, nombre_lugar, foto_perfil FROM sucursales WHERE id = $1 LIMIT 1',
      [sucursalId]
    );
    return rows[0] || null;
  }

  if (token) {
    const { rows } = await db.query(
      `SELECT s.id, s.nombre_lugar, s.foto_perfil
         FROM alumnos a
         JOIN sucursales s ON s.id = a.sucursal_id
        WHERE a.link_token = $1
          AND a.activo IS DISTINCT FROM false
        LIMIT 1`,
      [token]
    );
    return rows[0] || null;
  }

  return null;
}

function getPublicLogoUrl(req, sucursalId) {
  const origin = getRequestOrigin(req);
  if (!sucursalId) return `${origin}/fitgest.png`;
  return `${origin}/api/public/sucursal-logo/${encodeURIComponent(sucursalId)}`;
}

function buildShareMeta(req, sucursal) {
  const origin = getRequestOrigin(req);
  const currentUrl = `${origin}${req.originalUrl}`;
  const esRegistro = req.path === '/registro';
  const esPortalAlumno = req.path === '/mi-clase';
  const nombre = sucursal?.nombre_lugar || (esPortalAlumno ? 'Savia' : 'FitGest');
  const title = esRegistro
    ? `${nombre} - Inscripción`
    : esPortalAlumno
      ? `${nombre} - Tu Clase`
      : `${nombre} - Sistema de Gestión`;
  const description = esRegistro
    ? `Inscripción online de ${nombre}. Completá tus datos y te contactamos.`
    : esPortalAlumno
      ? `Portal de alumnos de ${nombre}. Entrá a Tu Clase y gestioná tus clases y recuperaciones.`
      : `Sistema de gestión de ${nombre}.`;
  const image = sucursal?.id
    ? getPublicLogoUrl(req, sucursal.id)
    : esPortalAlumno
      ? `${origin}/savia.png`
      : getPublicLogoUrl(req, null);
  return {
    title,
    description,
    image,
    url: currentUrl,
    // Nombre corto del ícono en iOS (Agregar a Inicio)
    appleTitle: esPortalAlumno
      ? (nombre.length > 12 ? nombre.slice(0, 12) : nombre)
      : nombre,
  };
}

function injectShareMetaIntoHtml(html, meta) {
  const cleaned = html
    .replace(/<title>.*?<\/title>/i, `<title>${escapeHtml(meta.title)}</title>`)
    .replace(/<meta name="apple-mobile-web-app-title" content=".*?" \/>/i, `<meta name="apple-mobile-web-app-title" content="${escapeHtml(meta.appleTitle)}" />`)
    .replace(/<link rel="apple-touch-icon" href=".*?" \/>/i, `<link rel="apple-touch-icon" href="${escapeHtml(meta.image)}" />`);

  const injected = `
    <meta property="og:type" content="website" />
    <meta property="og:title" content="${escapeHtml(meta.title)}" />
    <meta property="og:description" content="${escapeHtml(meta.description)}" />
    <meta property="og:image" content="${escapeHtml(meta.image)}" />
    <meta property="og:url" content="${escapeHtml(meta.url)}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapeHtml(meta.title)}" />
    <meta name="twitter:description" content="${escapeHtml(meta.description)}" />
    <meta name="twitter:image" content="${escapeHtml(meta.image)}" />
  `;
  return cleaned.replace('</head>', `${injected}\n</head>`);
}

// Manifest PWA dinámico: dos apps en el mismo origen (alumno vs estudio)
app.get('/api/manifest.webmanifest', async (req, res) => {
  const portalRaw = (req.query.portal || '').toString().trim().toLowerCase();
  const esPortalAlumno = portalRaw === 'alumno';
  const modo = (req.query.modo || 'recuperar').toString().trim() || 'recuperar';
  const sidQuery = (req.query.sucursalId || '').toString().trim();
  const origin = getRequestOrigin(req);

  const buildPayload = (name, brandKey) => {
    let startUrl;
    let appId;
    let appName;
    let shortName;
    let description;
    // Íconos estáticos 192/512 (Chrome Android exige tamaños reales; el logo de API falla en el celu).
    const icon192 = brandKey === 'savia'
      ? `${origin}/savia-192.png`
      : `${origin}/fitgest-192.png`;
    const icon512 = brandKey === 'savia'
      ? `${origin}/savia-512.png`
      : `${origin}/fitgest-512.png`;

    if (esPortalAlumno) {
      const q = new URLSearchParams({ modo, portal: 'alumno' });
      if (sidQuery) q.set('sucursalId', sidQuery);
      const token = (req.query.token || '').toString().trim();
      if (token) q.set('token', token);
      startUrl = `${origin}/mi-clase?${q.toString()}`;
      appId = `${origin}/pwa/alumno${sidQuery ? `/${sidQuery}` : ''}`;
      appName = `${name} · Tu clase`;
      shortName = name.length > 12 ? `${name.slice(0, 11)}…` : name;
      description = 'Recuperar y liberar clases';
    } else {
      startUrl = sidQuery
        ? `${origin}/login?portal=estudio&sucursalId=${encodeURIComponent(sidQuery)}`
        : `${origin}/login?portal=estudio`;
      appId = `${origin}/pwa/estudio${sidQuery ? `/${sidQuery}` : ''}`;
      appName = `${name} · Gestión`;
      shortName = name.length > 12 ? `${name.slice(0, 11)}…` : name;
      description = 'Sistema de gestión del estudio';
    }

    return {
      id: appId,
      name: appName,
      short_name: shortName,
      description,
      theme_color: brandKey === 'savia' ? '#8F664C' : '#0f172a',
      background_color: brandKey === 'savia' ? '#F7F1EA' : '#0f172a',
      display: 'standalone',
      orientation: 'portrait',
      scope: `${origin}/`,
      start_url: startUrl,
      icons: [
        { src: icon192, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: icon512, sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: icon512, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    };
  };

  try {
    const db = await getPool();
    const sucursal = await resolveSucursalBrandForPublicRequest(db, req);
    const brand = (req.query.brand || '').toString().trim().toLowerCase().replace(/\s+/g, '');
    const nombre = (sucursal?.nombre_lugar || '').trim();
    const esSavia = /savia/i.test(nombre) || esPortalAlumno;
    const fallbackName = brand === 'fitgest'
      ? 'FitGest'
      : brand
        ? brand.charAt(0).toUpperCase() + brand.slice(1)
        : (esPortalAlumno ? 'Savia' : 'FitGest');
    const name = nombre || fallbackName;
    const brandKey = esSavia || /savia/i.test(name) ? 'savia' : 'fitgest';

    res.set('Content-Type', 'application/manifest+json');
    res.set('Cache-Control', 'no-store');
    res.json(buildPayload(name, brandKey));
  } catch (e) {
    console.error(e);
    res.set('Content-Type', 'application/manifest+json');
    res.set('Cache-Control', 'no-store');
    res.json(buildPayload(esPortalAlumno ? 'Savia' : 'FitGest', esPortalAlumno ? 'savia' : 'fitgest'));
  }
});

app.get('/api/public/sucursal-brand', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.status(503).json({ error: 'Base de datos no configurada' });
    const sucursal = await resolveSucursalBrandForPublicRequest(db, req);
    if (!sucursal) return res.status(404).json({ error: 'Sucursal no encontrada' });
    res.set('Cache-Control', 'no-store');
    res.json({
      id: sucursal.id,
      nombreLugar: sucursal.nombre_lugar,
      logoUrl: getPublicLogoUrl(req, sucursal.id),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/public/sucursal-logo/:id', async (req, res) => {
  try {
    const db = await getPool();
    if (!db) return res.redirect('/fitgest.png');
    const { rows } = await db.query(
      'SELECT foto_perfil FROM sucursales WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    const foto = rows[0]?.foto_perfil || '';
    if (!foto) return res.redirect('/fitgest.png');

    if (foto.startsWith('data:')) {
      const match = foto.match(/^data:([^;]+);base64,(.+)$/);
      if (!match) return res.redirect('/fitgest.png');
      const [, mime, base64] = match;
      res.set('Content-Type', mime);
      res.set('Cache-Control', 'no-store');
      return res.send(Buffer.from(base64, 'base64'));
    }

    if (/^https?:\/\//i.test(foto)) {
      return res.redirect(foto);
    }

    if (foto.startsWith('/')) {
      return res.redirect(foto);
    }

    return res.redirect('/fitgest.png');
  } catch (e) {
    console.error(e);
    res.redirect('/fitgest.png');
  }
});

/** Transporter reutilizable para avisos de leads (landing prueba gratis). */
let leadMailTransporter = null;
function getLeadMailTransporter() {
  if (leadMailTransporter) return leadMailTransporter;
  if (process.env.SMTP_URL) {
    leadMailTransporter = nodemailer.createTransport(process.env.SMTP_URL);
    return leadMailTransporter;
  }
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (user && pass) {
    leadMailTransporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user, pass },
    });
    return leadMailTransporter;
  }
  return null;
}

/** Solicitud pública desde la landing: envía un mail (p. ej. a fransalvatierra16@gmail.com). Requiere SMTP en el servidor. */
app.post('/api/public/solicitud-prueba', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim();
    const telefono = String(req.body?.telefono || '').trim();
    if (!email || !telefono) {
      return res.status(400).json({ error: 'Completá email y teléfono.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Email inválido.' });
    }
    const to = (process.env.LEADS_NOTIFY_EMAIL || 'fransalvatierra16@gmail.com').trim();
    const transport = getLeadMailTransporter();
    if (!transport) {
      console.warn('[solicitud-prueba] Sin SMTP configurado:', { email, telefono, to });
      return res.status(503).json({
        error:
          'El envío de correo no está configurado. En Railway agregá GMAIL_USER y GMAIL_APP_PASSWORD (contraseña de aplicación de Gmail) o SMTP_URL.',
      });
    }
    const fromAddr = (process.env.SMTP_FROM || process.env.GMAIL_USER || '').trim();
    if (!fromAddr) {
      return res.status(503).json({ error: 'Falta GMAIL_USER o SMTP_FROM para enviar.' });
    }
    const brand = (process.env.APP_BRAND || process.env.VITE_APP_NAME || 'FitGest').toString().trim() || 'FitGest';
    await transport.sendMail({
      from: `"${brand} — prueba gratis" <${fromAddr}>`,
      to,
      replyTo: email,
      subject: `Prueba gratis — ${email}`,
      text: `Nueva solicitud de prueba gratis (${brand})\n\nEmail: ${email}\nTeléfono: ${telefono}\n\nPodés responder a este correo para escribirle al interesado (Reply-To: ${email}).`,
      html: `<p>Nueva solicitud de <strong>prueba gratis</strong> (${escapeHtml(brand)})</p><p><b>Email:</b> ${escapeHtml(email)}<br/><b>Teléfono:</b> ${escapeHtml(telefono)}</p><p><small>Reply-To: el interesado.</small></p>`,
    });
    res.json({ ok: true });
  } catch (e) {
    console.error('[solicitud-prueba]', e);
    res.status(500).json({ error: e.message || 'No se pudo enviar el correo.' });
  }
});
// Registrar rutas del chatbot
app.use("/api/chatbot", chatbotRouter);




// Servir frontend estático (después de build)
const distPath = join(__dirname, '..', 'dist');
if (existsSync(distPath)) {
  const manualPath = join(distPath, 'docs', 'MANUAL-USO-APP.md');
  app.get('/docs/MANUAL-USO-APP.md', (req, res) => {
    if (!existsSync(manualPath)) {
      res.status(404).type('text/plain; charset=utf-8').send('Manual no encontrado en el deploy. Verificá que exista public/docs/MANUAL-USO-APP.md y que npm run build se ejecute en Railway.');
      return;
    }
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.sendFile(manualPath);
  });
  app.use(express.static(distPath, { index: false }));
  app.get('*', async (req, res) => {
    try {
      const db = await getPool();
      const sucursal = await resolveSucursalBrandForPublicRequest(db, req);
      const baseHtml = readFileSync(join(distPath, 'index.html'), 'utf8');
      const html = injectShareMetaIntoHtml(baseHtml, buildShareMeta(req, sucursal));
      res.set('Cache-Control', 'no-store');
      res.send(html);
    } catch (e) {
      console.error(e);
      res.sendFile(join(distPath, 'index.html'), (err) => {
        if (err) res.status(500).send('Error cargando la aplicación.');
      });
    }
  });
} else {
  app.get('*', (req, res) => res.send('Frontend no generado. Ejecutá "npm run build" antes de iniciar.'));
}

// Arranque: escuchar en 0.0.0.0 para que el proxy de Railway pueda conectar
function main() {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Servidor escuchando en 0.0.0.0:${PORT}`);
    console.log('Base de datos:', getDatabaseUrl() ? 'URL definida' : 'NO DEFINIDA (agregá DATABASE_URL en Railway)');
    initSchema()
      .then(() => startCumpleanosJob())
      .catch((err) => console.error('Error al inicializar esquema:', err.message));
  });
  server.on('error', (err) => {
    console.error('Error al iniciar servidor:', err);
    process.exit(1);
  });
}

main();
