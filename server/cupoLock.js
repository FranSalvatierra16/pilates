import { canonicalizarSemana } from './week.js';

/**
 * Serializa altas/restauraciones del mismo horario y semana para que el cupo no se pase.
 * El lock vive en una transacción propia; el chequeo y la escritura siguen en el pool.
 */
export async function withCupoSlotLock(db, sucursalId, diaSemana, hora, semana, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const key = `cupo:${sucursalId}:${Number(diaSemana)}:${String(hora || '').slice(0, 5)}:${canonicalizarSemana(semana)}`;
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
    const result = await fn();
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
