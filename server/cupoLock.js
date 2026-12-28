import { canonicalizarSemana } from './week.js';

/**
 * Serializa altas/restauraciones del mismo horario y semana.
 * El callback recibe el mismo client del lock: chequeo y escritura quedan en una transacción.
 */
export async function withCupoSlotLock(db, sucursalId, diaSemana, hora, semana, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const key = `cupo:${sucursalId}:${Number(diaSemana)}:${String(hora || '').slice(0, 5)}:${canonicalizarSemana(semana)}`;
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw e;
  } finally {
    client.release();
  }
}

export function cupoQuedoExcedido(antes, despues) {
  if (!despues) return false;
  return despues.ocupacion > despues.cupo && despues.ocupacion > (antes?.ocupacion ?? 0);
}
