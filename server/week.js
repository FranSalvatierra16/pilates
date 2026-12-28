/** Semanas YYYY-WW: el ID canónico es el de la semana cuyo lunes cae en ese año. */

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseSemana(raw) {
  const m = String(raw || '')
    .trim()
    .match(/^(\d{4})-(\d{1,2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const w = Number(m[2]);
  if (!Number.isFinite(y) || !Number.isFinite(w) || w < 1 || w > 53) return null;
  return { y, w };
}

export function getFechaFromSemanaYDia(semana, diaSemana) {
  const parsed = parseSemana(semana);
  if (!parsed || Number.isNaN(Number(diaSemana))) return '';
  const { y, w } = parsed;
  const jan1 = new Date(y, 0, 1);
  const dayOfJan1 = jan1.getDay();
  const mondayOffset = dayOfJan1 === 0 ? 6 : dayOfJan1 - 1;
  const mondayWeek1 = new Date(y, 0, 1 - mondayOffset);
  const d = new Date(mondayWeek1);
  d.setDate(d.getDate() + (w - 1) * 7 + Number(diaSemana));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function getSemanaFromDate(fecha) {
  const d = fecha instanceof Date ? new Date(fecha.getTime()) : new Date(fecha);
  if (Number.isNaN(d.getTime())) return null;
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
  return `${y}-${pad2(semanas)}`;
}

export function getSemanaActual() {
  return getSemanaFromDate(new Date());
}

export function canonicalizarSemana(raw) {
  const parsed = parseSemana(raw);
  if (!parsed) {
    const fallback = String(raw || '').trim();
    return fallback || getSemanaActual();
  }
  const lunes = getFechaFromSemanaYDia(`${parsed.y}-${pad2(parsed.w)}`, 0);
  if (!lunes) return `${parsed.y}-${pad2(parsed.w)}`;
  const [yy, mm, dd] = lunes.split('-').map(Number);
  return getSemanaFromDate(new Date(yy, mm - 1, dd)) || `${parsed.y}-${pad2(parsed.w)}`;
}

export function semanasEquivalentes(raw) {
  const canon = canonicalizarSemana(raw);
  const lunes = getFechaFromSemanaYDia(canon, 0);
  const out = new Set([canon]);
  const parsed = parseSemana(raw);
  if (parsed) out.add(`${parsed.y}-${pad2(parsed.w)}`);
  if (!lunes) return [...out];
  const y = Number(lunes.slice(0, 4));
  for (const cand of [`${y}-52`, `${y}-53`, `${y + 1}-01`, `${y + 1}-02`]) {
    if (getFechaFromSemanaYDia(cand, 0) === lunes) out.add(cand);
  }
  return [...out];
}

export function compararSemanas(a, b) {
  const fa = getFechaFromSemanaYDia(canonicalizarSemana(a), 0);
  const fb = getFechaFromSemanaYDia(canonicalizarSemana(b), 0);
  if (fa === fb) return 0;
  return fa < fb ? -1 : 1;
}

export function semanaDesdeAplica(semanaDesde, semanaVista) {
  if (!semanaDesde) return true;
  return compararSemanas(semanaDesde, semanaVista) <= 0;
}

export function semanaPortalAnterior(s) {
  const lunes = getFechaFromSemanaYDia(canonicalizarSemana(s), 0);
  if (!lunes) return s;
  const [y, m, d] = lunes.split('-').map(Number);
  const prev = new Date(y, m - 1, d);
  prev.setDate(prev.getDate() - 7);
  return getSemanaFromDate(prev);
}

export function semanaPortalSiguiente(s) {
  const lunes = getFechaFromSemanaYDia(canonicalizarSemana(s), 0);
  if (!lunes) return s;
  const [y, m, d] = lunes.split('-').map(Number);
  const next = new Date(y, m - 1, d);
  next.setDate(next.getDate() + 7);
  return getSemanaFromDate(next);
}

export async function canonicalizarSemanasEnDb(db) {
  const pares = [
    ['recuperaciones', 'semana'],
    ['liberaciones_semana', 'semana'],
    ['asistencias', 'semana'],
    ['inscripciones_turno', 'semana_desde'],
  ];
  for (const [tabla, col] of pares) {
    const { rows } = await db.query(`SELECT DISTINCT ${col} AS semana FROM ${tabla} WHERE ${col} IS NOT NULL`);
    for (const row of rows) {
      const actual = String(row.semana || '').trim();
      const canon = canonicalizarSemana(actual);
      if (!actual || !canon || actual === canon) continue;
      if (tabla === 'liberaciones_semana') {
        await db.query(
          `DELETE FROM liberaciones_semana a
            USING liberaciones_semana b
            WHERE a.semana = $1 AND b.semana = $2
              AND a.turno_id = b.turno_id AND a.alumno_id = b.alumno_id`,
          [actual, canon]
        );
      }
      await db.query(`UPDATE ${tabla} SET ${col} = $1 WHERE ${col} = $2`, [canon, actual]);
    }
  }
}
