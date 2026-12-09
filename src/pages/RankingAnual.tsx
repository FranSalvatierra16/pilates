import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Medal, Search, Trophy } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

const getApiBase = () => (import.meta.env.VITE_API_URL ?? '').replace(/\/$/, '');

type RankingItem = {
  posicion: number;
  alumnoId: string;
  nombre: string;
  apellido: string;
  dni: string;
  asistencias: number;
  faltas: number;
  porcentaje: number;
};

const MEDALS = ['🥇', '🥈', '🥉'];

export default function RankingAnual() {
  const { sucursalNombre, token } = useAuth();
  const esSavia = /savia/i.test(sucursalNombre || '');
  const anio = 2026;
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState('');
  const [ranking, setRanking] = useState<RankingItem[]>([]);
  const [contadores, setContadores] = useState({
    alumnosConAsistencia: 0,
    topAsistencias: 0,
    totalAsistencias: 0,
  });
  const [busqueda, setBusqueda] = useState('');

  const headers = useMemo(() => {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }, [token]);

  const cargar = useCallback(async () => {
    setCargando(true);
    setError('');
    try {
      const res = await fetch(`${getApiBase()}/api/ranking-anual?anio=${anio}`, { headers });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'No se pudo cargar el ranking.');
      setRanking(json.ranking || []);
      setContadores(
        json.contadores || { alumnosConAsistencia: 0, topAsistencias: 0, totalAsistencias: 0 }
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo cargar el ranking.');
      setRanking([]);
    } finally {
      setCargando(false);
    }
  }, [headers, anio]);

  useEffect(() => {
    if (!esSavia) return;
    void cargar();
  }, [esSavia, cargar]);

  const filtrados = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    if (!q) return ranking;
    return ranking.filter(
      (a) =>
        a.nombre.toLowerCase().includes(q) ||
        a.apellido.toLowerCase().includes(q) ||
        a.dni.includes(q)
    );
  }, [ranking, busqueda]);

  if (!esSavia) {
    return <div className="card text-sm text-gray-600">El ranking anual es solo para Savia.</div>;
  }

  if (cargando) {
    return (
      <div className="card flex items-center gap-3 text-sm font-savia">
        <Loader2 className="w-5 h-5 animate-spin text-savia-olive" />
        Cargando ranking…
      </div>
    );
  }

  if (error) {
    return <div className="card text-sm text-red-800">{error}</div>;
  }

  return (
    <div className="pb-8 font-savia">
      <div className="page-title-wrap mb-2">
        <span className="page-title-accent" aria-hidden />
        <h1 className="page-title">Ranking {anio}</h1>
      </div>
      <p className="text-sm text-savia-muted mb-5">
        Top de quienes más asistieron a clase este año.
      </p>

      <div className="grid grid-cols-3 gap-3 mb-5">
        {[
          { label: 'En el top', value: contadores.alumnosConAsistencia },
          { label: 'Máximo', value: contadores.topAsistencias },
          { label: 'Clases ok', value: contadores.totalAsistencias },
        ].map((c) => (
          <div key={c.label} className="card text-center py-3">
            <p className="text-2xl font-semibold tabular-nums text-savia-ink">{c.value}</p>
            <p className="text-xs text-savia-muted mt-0.5">{c.label}</p>
          </div>
        ))}
      </div>

      {ranking.slice(0, 3).length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-5">
          {ranking.slice(0, 3).map((a) => (
            <div
              key={a.alumnoId}
              className={`card text-center ${
                a.posicion === 1 ? 'ring-2 ring-savia-terra/40' : ''
              }`}
            >
              <p className="text-2xl leading-none">{MEDALS[a.posicion - 1] || '🏅'}</p>
              <p className="mt-2 text-sm font-semibold text-savia-ink truncate">
                {a.apellido}, {a.nombre}
              </p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-savia-terra">
                {a.asistencias}
              </p>
              <p className="text-xs text-savia-muted">asistencias</p>
            </div>
          ))}
        </div>
      )}

      <div className="relative mb-4">
        <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-savia-muted" />
        <input
          type="text"
          value={busqueda}
          onChange={(e) => setBusqueda(e.target.value)}
          placeholder="Buscar alumna…"
          className="input-field pl-9"
        />
      </div>

      <ul className="space-y-2">
        {filtrados.length === 0 ? (
          <li className="card text-sm text-savia-muted">Todavía no hay asistencias cargadas este año.</li>
        ) : (
          filtrados.map((a) => (
            <li key={a.alumnoId} className="card flex items-center gap-3">
              <div
                className={`w-10 h-10 rounded-full flex items-center justify-center text-sm font-semibold flex-shrink-0 ${
                  a.posicion <= 3
                    ? 'bg-savia-terra text-white'
                    : 'bg-savia-creamDeep text-savia-ink'
                }`}
              >
                {a.posicion <= 3 ? (
                  a.posicion === 1 ? (
                    <Trophy className="w-4 h-4" />
                  ) : (
                    <Medal className="w-4 h-4" />
                  )
                ) : (
                  a.posicion
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-savia-ink truncate">
                  {a.apellido}, {a.nombre}
                </p>
                <p className="text-xs text-savia-muted">
                  {a.faltas} falta{a.faltas === 1 ? '' : 's'} · {a.porcentaje}% asistencia
                </p>
              </div>
              <div className="text-right flex-shrink-0">
                <p className="text-lg font-semibold tabular-nums text-savia-ink">{a.asistencias}</p>
                <p className="text-[10px] uppercase tracking-wide text-savia-muted">clases</p>
              </div>
            </li>
          ))
        )}
      </ul>
    </div>
  );
}
