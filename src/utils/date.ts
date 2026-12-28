import { format, parseISO, isBefore, isAfter, isSameDay, addMonths } from 'date-fns';

function parseSemana(raw: string): { y: number; w: number } | null {
  const m = String(raw || '')
    .trim()
    .match(/^(\d{4})-(\d{1,2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const w = Number(m[2]);
  if (!Number.isFinite(y) || !Number.isFinite(w) || w < 1 || w > 53) return null;
  return { y, w };
}

/** Semana actual (YYYY-WW), alineada al lunes de esa semana. */
export function getSemanaActual(): string {
  return getSemanaFromDate(new Date());
}

/** ID canónico: misma semana = mismo código, aunque cruce de año (2027-01 → 2026-53). */
export function canonicalizarSemana(raw: string): string {
  const parsed = parseSemana(raw);
  if (!parsed) return String(raw || '').trim() || getSemanaActual();
  const lunes = getFechaFromSemanaYDia(`${parsed.y}-${String(parsed.w).padStart(2, '0')}`, 0);
  const [yy, mm, dd] = lunes.split('-').map(Number);
  return getSemanaFromDate(new Date(yy, (mm ?? 1) - 1, dd ?? 1));
}

export function compararSemanas(a: string, b: string): number {
  const fa = getFechaFromSemanaYDia(canonicalizarSemana(a), 0);
  const fb = getFechaFromSemanaYDia(canonicalizarSemana(b), 0);
  if (fa === fb) return 0;
  return fa < fb ? -1 : 1;
}

export function semanaDesdeAplica(semanaDesde: string | undefined | null, semanaVista: string): boolean {
  if (!semanaDesde) return true;
  return compararSemanas(semanaDesde, semanaVista) <= 0;
}

export function getSemanaAnterior(semana: string): string {
  const lunes = getFechaFromSemanaYDia(canonicalizarSemana(semana), 0);
  const [y, m, d] = lunes.split('-').map(Number);
  const prev = new Date(y, (m ?? 1) - 1, d ?? 1);
  prev.setDate(prev.getDate() - 7);
  return getSemanaFromDate(prev);
}

export function getSemanaSiguiente(semana: string): string {
  const lunes = getFechaFromSemanaYDia(canonicalizarSemana(semana), 0);
  const [y, m, d] = lunes.split('-').map(Number);
  const next = new Date(y, (m ?? 1) - 1, d ?? 1);
  next.setDate(next.getDate() + 7);
  return getSemanaFromDate(next);
}

export function getRangoSemana(semana: string): string {
  const [y, w] = semana.split('-').map(Number);
  const jan1 = new Date(y, 0, 1);
  const dayOfJan1 = jan1.getDay();
  const mondayOffset = dayOfJan1 === 0 ? 6 : dayOfJan1 - 1;
  const mondayWeek1 = new Date(y, 0, 1 - mondayOffset);
  const lunes = new Date(mondayWeek1);
  lunes.setDate(lunes.getDate() + (w - 1) * 7);
  const domingo = new Date(lunes);
  domingo.setDate(domingo.getDate() + 6);
  return `${lunes.getDate()} ${lunes.toLocaleDateString('es-AR', { month: 'short' })} - ${domingo.getDate()} ${domingo.toLocaleDateString('es-AR', { month: 'short' })} ${domingo.getFullYear()}`;
}

/** Dado una fecha, devuelve la semana (YYYY-WW) que la contiene */
export function getSemanaFromDate(fecha: Date): string {
  const d = new Date(fecha);
  d.setHours(0, 0, 0, 0);
  const day = d.getDay();
  const diff = day === 0 ? 6 : day - 1;
  const lunes = new Date(d);
  lunes.setDate(lunes.getDate() - diff);
  const y = lunes.getFullYear();
  const jan1 = new Date(y, 0, 1);
  const dayOfJan1 = jan1.getDay();
  const mondayOffset = dayOfJan1 === 0 ? 6 : dayOfJan1 - 1;
  const mondayWeek1 = new Date(y, 0, 1 - mondayOffset);
  const semanas = Math.floor((lunes.getTime() - mondayWeek1.getTime()) / (7 * 24 * 60 * 60 * 1000)) + 1;
  return `${y}-${semanas.toString().padStart(2, '0')}`;
}

/** Parsea YYYY-MM-DD como fecha local (evita problemas de timezone con new Date(string)) */
export function parseFechaLocal(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

/** Calcula la fecha exacta (YYYY-MM-DD) a partir de semana (YYYY-WW) y diaSemana (0=Lun, 5=Sáb) */
export function getFechaFromSemanaYDia(semana: string, diaSemana: number): string {
  const [y, w] = semana.split('-').map(Number);
  const jan1 = new Date(y, 0, 1);
  const dayOfJan1 = jan1.getDay();
  const mondayOffset = dayOfJan1 === 0 ? 6 : dayOfJan1 - 1;
  const mondayWeek1 = new Date(y, 0, 1 - mondayOffset);
  const d = new Date(mondayWeek1);
  d.setDate(d.getDate() + (w - 1) * 7 + diaSemana);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Lunes a domingo de esta semana, en YYYY-MM-DD (hora local). */
export function fechasSemanaActual(): string[] {
  const hoy = new Date();
  const js = hoy.getDay();
  const offsetLunes = js === 0 ? -6 : 1 - js;
  const lunes = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() + offsetLunes);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(lunes.getFullYear(), lunes.getMonth(), lunes.getDate() + i);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  });
}

/** Hoy en YYYY-MM-DD (medianoche local). */
export function hoyISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Fecha inicial para planificación (Lun–Sáb). Si hoy es domingo, se usa el lunes siguiente.
 */
export function fechaDefaultPlanificacionStudio(): string {
  const d = new Date();
  if (d.getDay() === 0) {
    d.setDate(d.getDate() + 1);
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Columna del calendario (0=Lunes … 5=Sábado) desde YYYY-MM-DD. Domingo se mapea a 0 (lunes).
 */
export function getDiaSemanaCalendarioDesdeISO(iso: string): number {
  const d = parseFechaLocal(iso);
  let js = d.getDay();
  if (js === 0) js = 1;
  return js - 1;
}

export const formatDate = (dateString: string): string => {
  if (!dateString || dateString.trim() === '') {
    return '-';
  }
  try {
    const date = parseISO(dateString);
    return format(date, 'dd/MM/yyyy');
  } catch {
    return dateString;
  }
};

/** Fecha y hora para UI (ISO o YYYY-MM-DD). */
export const formatDateTime = (isoOrDate: string): string => {
  if (!isoOrDate || !isoOrDate.trim()) return '-';
  try {
    const s = isoOrDate.includes('T') ? isoOrDate : `${isoOrDate.slice(0, 10)}T12:00:00`;
    return format(parseISO(s), 'dd/MM/yyyy HH:mm');
  } catch {
    return isoOrDate;
  }
};

/** HH:mm actual (24 h) al registrar un movimiento o cierre. */
export const horaActualInput = (): string => {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** Muestra una hora guardada como HH:mm en 24 h. */
export const formatHora24 = (hora?: string | null): string => {
  if (!hora || !String(hora).trim()) return '12:00';
  const m = String(hora).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return '12:00';
  const h = Math.min(23, Math.max(0, parseInt(m[1], 10)));
  const min = Math.min(59, Math.max(0, parseInt(m[2], 10)));
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
};

export const isCuotaVencida = (fechaVencimiento: string): boolean => {
  try {
    const vencimiento = parseISO(fechaVencimiento);
    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);
    vencimiento.setHours(0, 0, 0, 0);
    return isBefore(vencimiento, hoy);
  } catch {
    return false;
  }
};

export const isCuotaPorVencer = (fechaVencimiento: string, dias: number = 3): boolean => {
  try {
    const vencimiento = parseISO(fechaVencimiento);
    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);
    const limite = new Date(hoy);
    limite.setDate(limite.getDate() + dias);
    vencimiento.setHours(0, 0, 0, 0);
    return isAfter(vencimiento, hoy) && isBefore(vencimiento, limite);
  } catch {
    return false;
  }
};

export const isCuotaVenceHoy = (fechaVencimiento: string): boolean => {
  try {
    const vencimiento = parseISO(fechaVencimiento);
    const hoy = new Date();
    return isSameDay(vencimiento, hoy);
  } catch {
    return false;
  }
};

/** Compara mes/día de nacimiento con una fecha (YYYY-MM-DD). Ignora el año. */
export function esCumpleanosEnFecha(fechaNacimiento: string | undefined | null, fechaDia: string): boolean {
  const nac = (fechaNacimiento || '').trim();
  const dia = (fechaDia || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(nac) || !/^\d{4}-\d{2}-\d{2}$/.test(dia)) return false;
  return nac.slice(5) === dia.slice(5);
}

export const calcularFechaVencimiento = (fechaPago: string): string => {
  try {
    const fecha = parseISO(fechaPago);
    const fechaVencimiento = addMonths(fecha, 1);
    return format(fechaVencimiento, 'yyyy-MM-dd');
  } catch {
    // Fallback si hay error
    const fecha = new Date(fechaPago);
    fecha.setMonth(fecha.getMonth() + 1);
    return format(fecha, 'yyyy-MM-dd');
  }
};

