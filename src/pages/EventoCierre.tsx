import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  Check,
  Clock,
  Copy,
  Loader2,
  MapPin,
  MessageCircle,
  Plus,
  Search,
  Trash2,
  Waves,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../components/ToastProvider';
import EventoCountdown from '../components/EventoCountdown';
import { urlWhatsApp } from '../utils/whatsapp';

const getApiBase = () => (import.meta.env.VITE_API_URL ?? '').replace(/\/$/, '');

type EventoInfo = {
  id: string;
  titulo: string;
  subtitulo: string;
  descripcion: string;
  eslogan: string;
  fecha: string;
  fechaLabel: string;
  hora: string;
  lugar: string;
  senaMonto: number;
  senaLink: string;
  imagenUrl: string;
  cierreInscripcionesAt?: string;
  cierreInscripcionesLabel?: string;
  inscripcionesAbiertas?: boolean;
  invitePath?: string;
  pruebaAlumno?: boolean;
  visibleSoloDnis?: string[];
};

type Anotado = {
  id: string;
  alumnoId: string;
  nombre: string;
  apellido: string;
  dni: string;
  telefono: string;
  senaPagada: boolean;
  anotadoPor: string;
  createdAt: string;
};

type Invitado = {
  id: string;
  nombre: string;
  apellido: string;
  dni: string;
  senaPagada: boolean;
  createdAt: string;
};

type Falta = {
  id: string;
  nombre: string;
  apellido: string;
  dni: string;
  telefono: string;
};

type Tab = 'alumnos' | 'invitados' | 'faltan';

export default function EventoCierre() {
  const { sucursalNombre, sucursalId, token } = useAuth();
  const toast = useToast();
  const esSavia = /savia/i.test(sucursalNombre || '');
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState('');
  const [evento, setEvento] = useState<EventoInfo | null>(null);
  const [anotados, setAnotados] = useState<Anotado[]>([]);
  const [invitados, setInvitados] = useState<Invitado[]>([]);
  const [faltan, setFaltan] = useState<Falta[]>([]);
  const [contadores, setContadores] = useState({
    anotados: 0,
    alumnos: 0,
    invitados: 0,
    senaPagada: 0,
    alumnosPagaron: 0,
    invitadosPagaron: 0,
    faltan: 0,
  });
  const [tab, setTab] = useState<Tab>('alumnos');
  const [busqueda, setBusqueda] = useState('');
  const [senaLinkEdit, setSenaLinkEdit] = useState('');
  const [guardandoLink, setGuardandoLink] = useState(false);
  const [agregarAbierto, setAgregarAbierto] = useState(false);
  const [agregarBusqueda, setAgregarBusqueda] = useState('');
  const [agregarSena, setAgregarSena] = useState(false);

  const headers = useMemo(() => {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }, [token]);

  const inviteUrl = useMemo(() => {
    const path =
      evento?.invitePath ||
      (sucursalId ? `/evento-invitar?sucursalId=${encodeURIComponent(sucursalId)}` : '');
    if (!path) return '';
    if (typeof window === 'undefined') return path;
    return `${window.location.origin}${path}`;
  }, [evento?.invitePath, sucursalId]);

  const cargar = useCallback(async () => {
    setCargando(true);
    setError('');
    try {
      const res = await fetch(`${getApiBase()}/api/evento-cierre`, { headers });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'No se pudo cargar el evento.');
      setEvento(json.evento);
      setAnotados(json.anotados || []);
      setInvitados(json.invitados || []);
      setFaltan(json.faltan || []);
      setContadores(
        json.contadores || {
          anotados: 0,
          alumnos: 0,
          invitados: 0,
          senaPagada: 0,
          alumnosPagaron: 0,
          invitadosPagaron: 0,
          faltan: 0,
        }
      );
      setSenaLinkEdit(json.evento?.senaLink || '');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo cargar el evento.');
      setEvento(null);
    } finally {
      setCargando(false);
    }
  }, [headers]);

  useEffect(() => {
    if (!esSavia) return;
    void cargar();
  }, [esSavia, cargar]);

  const filtrar = <T extends { nombre: string; apellido: string; dni: string }>(lista: T[]) => {
    const q = busqueda.trim().toLowerCase();
    if (!q) return lista;
    return lista.filter(
      (a) =>
        a.nombre.toLowerCase().includes(q) ||
        a.apellido.toLowerCase().includes(q) ||
        a.dni.includes(q)
    );
  };

  const anotadosFiltrados = filtrar(anotados);
  const invitadosFiltrados = filtrar(invitados);
  const faltanFiltrados = filtrar(faltan);

  const candidatosAgregar = useMemo(() => {
    const q = agregarBusqueda.trim().toLowerCase();
    if (!q) return faltan.slice(0, 12);
    return faltan
      .filter(
        (a) =>
          a.nombre.toLowerCase().includes(q) ||
          a.apellido.toLowerCase().includes(q) ||
          a.dni.includes(q)
      )
      .slice(0, 20);
  }, [faltan, agregarBusqueda]);

  const copiarInvite = async () => {
    if (!inviteUrl) {
      toast.error('No hay link de invitados todavía.');
      return;
    }
    try {
      await navigator.clipboard.writeText(inviteUrl);
      toast.success('Link de invitados copiado.');
    } catch {
      toast.error('No se pudo copiar. Copialo a mano del cuadro.');
    }
  };

  const guardarLink = async () => {
    setGuardandoLink(true);
    try {
      const res = await fetch(`${getApiBase()}/api/evento-cierre`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ senaLink: senaLinkEdit.trim() }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'No se pudo guardar el link.');
      toast.success('Link de pago guardado.');
      setEvento((prev) => (prev ? { ...prev, senaLink: senaLinkEdit.trim() } : prev));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo guardar.');
    } finally {
      setGuardandoLink(false);
    }
  };

  const toggleSenaAlumno = async (item: Anotado) => {
    const next = !item.senaPagada;
    setAnotados((prev) => prev.map((a) => (a.id === item.id ? { ...a, senaPagada: next } : a)));
    setContadores((c) => ({
      ...c,
      senaPagada: c.senaPagada + (next ? 1 : -1),
      alumnosPagaron: c.alumnosPagaron + (next ? 1 : -1),
    }));
    try {
      const res = await fetch(`${getApiBase()}/api/evento-cierre/inscripciones/${item.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ senaPagada: next }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || 'No se pudo actualizar.');
      }
    } catch (e) {
      setAnotados((prev) => prev.map((a) => (a.id === item.id ? { ...a, senaPagada: item.senaPagada } : a)));
      setContadores((c) => ({
        ...c,
        senaPagada: c.senaPagada + (next ? -1 : 1),
        alumnosPagaron: c.alumnosPagaron + (next ? -1 : 1),
      }));
      toast.error(e instanceof Error ? e.message : 'No se pudo actualizar el pago.');
    }
  };

  const toggleSenaInvitado = async (item: Invitado) => {
    const next = !item.senaPagada;
    setInvitados((prev) => prev.map((a) => (a.id === item.id ? { ...a, senaPagada: next } : a)));
    setContadores((c) => ({
      ...c,
      senaPagada: c.senaPagada + (next ? 1 : -1),
      invitadosPagaron: c.invitadosPagaron + (next ? 1 : -1),
    }));
    try {
      const res = await fetch(`${getApiBase()}/api/evento-cierre/invitados/${item.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ senaPagada: next }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || 'No se pudo actualizar.');
      }
    } catch (e) {
      setInvitados((prev) => prev.map((a) => (a.id === item.id ? { ...a, senaPagada: item.senaPagada } : a)));
      setContadores((c) => ({
        ...c,
        senaPagada: c.senaPagada + (next ? -1 : 1),
        invitadosPagaron: c.invitadosPagaron + (next ? -1 : 1),
      }));
      toast.error(e instanceof Error ? e.message : 'No se pudo actualizar el pago.');
    }
  };

  const sacarAlumno = async (item: Anotado) => {
    const ok = await toast.confirm(`¿Sacá a ${item.nombre} ${item.apellido} de la lista del evento?`, {
      title: 'Quitar inscripción',
      confirmText: 'Quitar',
    });
    if (!ok) return;
    try {
      const res = await fetch(`${getApiBase()}/api/evento-cierre/inscripciones/${item.id}`, {
        method: 'DELETE',
        headers,
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || 'No se pudo quitar.');
      }
      toast.success('Quitado de la lista.');
      await cargar();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo quitar.');
    }
  };

  const sacarInvitado = async (item: Invitado) => {
    const ok = await toast.confirm(`¿Sacá a ${item.nombre} ${item.apellido} de los invitados?`, {
      title: 'Quitar invitado',
      confirmText: 'Quitar',
    });
    if (!ok) return;
    try {
      const res = await fetch(`${getApiBase()}/api/evento-cierre/invitados/${item.id}`, {
        method: 'DELETE',
        headers,
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || 'No se pudo quitar.');
      }
      toast.success('Invitado quitado.');
      await cargar();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo quitar.');
    }
  };

  const inscribir = async (alumnoId: string) => {
    try {
      const res = await fetch(`${getApiBase()}/api/evento-cierre/inscribir`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ alumnoId, senaPagada: agregarSena }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'No se pudo anotar.');
      toast.success('Alumno anotado al evento.');
      setAgregarAbierto(false);
      setAgregarBusqueda('');
      setAgregarSena(false);
      await cargar();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo anotar.');
    }
  };

  const mensajeInvitar = (persona: { nombre: string; apellido: string }) => {
    const nombre = [persona.nombre, persona.apellido].filter(Boolean).join(' ') || 'Hola';
    const marca = (sucursalNombre || 'Savia').trim();
    const link = (evento?.senaLink || '').trim();
    return (
      `Hola ${nombre}! Te escribimos de ${marca}.\n\n` +
      `Te invitamos a la clase de cierre de fin de año en la playa 🌊\n` +
      `${evento?.fechaLabel || 'Sábado 12/12'} · ${evento?.hora || '08:00'} hs · ${evento?.lugar || 'Playa Varese'}\n` +
      `Pilates Mat + desayuno compartido.\n\n` +
      `El costo del evento es $${(evento?.senaMonto || 6000).toLocaleString('es-AR')}. Pagá primero y después anótate desde Tu clase` +
      (link ? `:\n${link}\n\n` : '.\n\n') +
      `Podés anotarte hasta el ${evento?.cierreInscripcionesLabel || 'viernes 11/12 a las 12:00'}.\n\n` +
      `¡Te esperamos!`
    );
  };

  if (!esSavia) {
    return (
      <div className="card text-sm text-gray-600">
        Este evento es solo para Savia.
      </div>
    );
  }

  if (cargando) {
    return (
      <div className="card flex items-center gap-3 text-sm font-savia">
        <Loader2 className="w-5 h-5 animate-spin text-savia-olive" />
        Cargando evento…
      </div>
    );
  }

  if (error || !evento) {
    return <div className="card text-sm text-red-800">{error || 'No hay evento.'}</div>;
  }

  return (
    <div className="pb-8 font-savia">
      <div className="page-title-wrap mb-2">
        <span className="page-title-accent" aria-hidden />
        <h1 className="page-title">Evento playa</h1>
      </div>
      <p className="text-sm text-savia-muted mb-5">
        Lista de alumnos, invitados de afuera, pagos y quienes faltan.
      </p>

      {evento.pruebaAlumno && (
        <div className="mb-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          Todavía en prueba: en la app del alumno solo lo ve el DNI{' '}
          <strong>{(evento.visibleSoloDnis || []).join(', ') || '—'}</strong>. El link de invitados
          externos sí funciona para cualquiera.
        </div>
      )}

      <section className="card overflow-hidden mb-5 p-0">
        <div className="relative">
          <img
            src={evento.imagenUrl}
            alt={evento.titulo}
            className="w-full max-h-56 object-cover object-center"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-savia-ink/70 via-transparent to-transparent" />
          <div className="absolute bottom-0 left-0 right-0 p-4 text-white">
            <p className="font-saviaDisplay text-2xl leading-tight">{evento.titulo}</p>
            <p className="text-sm opacity-90 italic">{evento.subtitulo}</p>
          </div>
        </div>
        <div className="p-4 space-y-2 text-sm text-savia-ink">
          <p className="flex items-center gap-2">
            <Calendar className="w-4 h-4 text-savia-terra" /> {evento.fechaLabel}
          </p>
          <p className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-savia-terra" /> {evento.hora} hs
          </p>
          <p className="flex items-center gap-2">
            <MapPin className="w-4 h-4 text-savia-terra" /> {evento.lugar}
          </p>
          <p className="text-savia-muted">{evento.descripcion}</p>
          <p className="font-semibold tabular-nums">
            Costo: ${evento.senaMonto.toLocaleString('es-AR')}
          </p>
        </div>
      </section>

      {evento.cierreInscripcionesAt ? (
        <div className="mb-5">
          <EventoCountdown
            cierreAt={evento.cierreInscripcionesAt}
            cierreLabel={evento.cierreInscripcionesLabel || 'Viernes 11/12 a las 12:00'}
          />
        </div>
      ) : null}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
        {[
          { label: 'Alumnos', value: contadores.alumnos },
          { label: 'Invitados', value: contadores.invitados },
          { label: 'Pagaron', value: contadores.senaPagada },
          { label: 'Faltan', value: contadores.faltan },
        ].map((c) => (
          <div key={c.label} className="card text-center py-3">
            <p className="text-2xl font-semibold tabular-nums text-savia-ink">{c.value}</p>
            <p className="text-xs text-savia-muted mt-0.5">{c.label}</p>
          </div>
        ))}
      </div>

      <div className="card mb-5 space-y-3">
        <h2 className="text-sm font-semibold text-savia-ink">Link para gente de afuera</h2>
        <p className="text-xs text-savia-muted">
          Compartilo por WhatsApp. Se anotan con nombre, apellido y DNI (sin ser alumnos).
        </p>
        <input type="text" readOnly value={inviteUrl} className="input-field text-xs" />
        <button type="button" onClick={() => void copiarInvite()} className="btn-primary inline-flex items-center gap-2">
          <Copy className="w-4 h-4" />
          Copiar link de invitados
        </button>
      </div>

      <div className="card mb-5 space-y-3">
        <h2 className="text-sm font-semibold text-savia-ink">Link de pago (Mercado Pago)</h2>
        <p className="text-xs text-savia-muted">
          Pegá el link del costo del evento (${evento.senaMonto.toLocaleString('es-AR')}, el que no te cobra comisión).
        </p>
        <input
          type="url"
          value={senaLinkEdit}
          onChange={(e) => setSenaLinkEdit(e.target.value)}
          placeholder="https://mpago.la/…"
          className="input-field"
        />
        <button
          type="button"
          onClick={() => void guardarLink()}
          disabled={guardandoLink}
          className="btn-primary disabled:opacity-50"
        >
          {guardandoLink ? 'Guardando…' : 'Guardar link'}
        </button>
      </div>

      <div className="flex flex-wrap gap-2 mb-4">
        <button
          type="button"
          onClick={() => setTab('alumnos')}
          className={`px-3 py-1.5 rounded-full text-sm font-medium ${
            tab === 'alumnos' ? 'bg-savia-olive text-white' : 'bg-savia-creamDeep text-savia-ink'
          }`}
        >
          Alumnos ({contadores.alumnos})
        </button>
        <button
          type="button"
          onClick={() => setTab('invitados')}
          className={`px-3 py-1.5 rounded-full text-sm font-medium ${
            tab === 'invitados' ? 'bg-savia-terra text-white' : 'bg-savia-creamDeep text-savia-ink'
          }`}
        >
          Invitados ({contadores.invitados})
        </button>
        <button
          type="button"
          onClick={() => setTab('faltan')}
          className={`px-3 py-1.5 rounded-full text-sm font-medium ${
            tab === 'faltan' ? 'bg-savia-ink text-savia-cream' : 'bg-savia-creamDeep text-savia-ink'
          }`}
        >
          Faltan ({contadores.faltan})
        </button>
        <button
          type="button"
          onClick={() => setAgregarAbierto((v) => !v)}
          className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-medium bg-savia-ink text-savia-cream"
        >
          <Plus className="w-3.5 h-3.5" />
          Agregar
        </button>
      </div>

      {agregarAbierto && (
        <div className="card mb-4 space-y-3">
          <h3 className="text-sm font-semibold text-savia-ink">Agregar alumno a mano</h3>
          <input
            type="text"
            value={agregarBusqueda}
            onChange={(e) => setAgregarBusqueda(e.target.value)}
            placeholder="Buscar por nombre o DNI…"
            className="input-field"
          />
          <label className="flex items-center gap-2 text-sm text-savia-ink">
            <input
              type="checkbox"
              checked={agregarSena}
              onChange={(e) => setAgregarSena(e.target.checked)}
              className="rounded border-savia-sand"
            />
            Ya pagó
          </label>
          <ul className="space-y-2 max-h-60 overflow-y-auto">
            {candidatosAgregar.length === 0 ? (
              <li className="text-sm text-savia-muted">No hay alumnos para agregar con esa búsqueda.</li>
            ) : (
              candidatosAgregar.map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-3">
                  <span className="text-sm text-savia-ink truncate">
                    {a.apellido}, {a.nombre}
                    <span className="text-savia-muted"> · {a.dni}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void inscribir(a.id)}
                    className="text-xs font-semibold rounded-full bg-savia-olive text-white px-3 py-1.5 flex-shrink-0"
                  >
                    Anotar
                  </button>
                </li>
              ))
            )}
          </ul>
        </div>
      )}

      <div className="relative mb-4">
        <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-savia-muted" />
        <input
          type="text"
          value={busqueda}
          onChange={(e) => setBusqueda(e.target.value)}
          placeholder="Buscar en la lista…"
          className="input-field pl-9"
        />
      </div>

      {tab === 'alumnos' ? (
        <ul className="space-y-2">
          {anotadosFiltrados.length === 0 ? (
            <li className="card text-sm text-savia-muted">Todavía no hay alumnos anotados.</li>
          ) : (
            anotadosFiltrados.map((a) => (
              <li key={a.id} className="card flex flex-col sm:flex-row sm:items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-savia-ink">
                    {a.apellido}, {a.nombre}
                  </p>
                  <p className="text-xs text-savia-muted">
                    DNI {a.dni}
                    {a.anotadoPor === 'estudio' ? ' · agregado por el estudio' : ' · se anotó solo'}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void toggleSenaAlumno(a)}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold ${
                      a.senaPagada
                        ? 'bg-savia-oliveSoft text-savia-oliveDeep'
                        : 'bg-amber-100 text-amber-900'
                    }`}
                  >
                    {a.senaPagada ? <Check className="w-3.5 h-3.5" /> : null}
                    {a.senaPagada ? 'Pagó' : 'Pago pendiente'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void sacarAlumno(a)}
                    className="rounded-full p-2 text-savia-muted hover:bg-savia-creamDeep"
                    title="Quitar"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </li>
            ))
          )}
        </ul>
      ) : tab === 'invitados' ? (
        <ul className="space-y-2">
          {invitadosFiltrados.length === 0 ? (
            <li className="card text-sm text-savia-muted">Todavía no hay invitados de afuera.</li>
          ) : (
            invitadosFiltrados.map((a) => (
              <li key={a.id} className="card flex flex-col sm:flex-row sm:items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-savia-ink">
                    {a.apellido}, {a.nombre}
                  </p>
                  <p className="text-xs text-savia-muted">DNI {a.dni} · invitado externo</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void toggleSenaInvitado(a)}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold ${
                      a.senaPagada
                        ? 'bg-savia-oliveSoft text-savia-oliveDeep'
                        : 'bg-amber-100 text-amber-900'
                    }`}
                  >
                    {a.senaPagada ? <Check className="w-3.5 h-3.5" /> : null}
                    {a.senaPagada ? 'Pagó' : 'Pago pendiente'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void sacarInvitado(a)}
                    className="rounded-full p-2 text-savia-muted hover:bg-savia-creamDeep"
                    title="Quitar"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </li>
            ))
          )}
        </ul>
      ) : (
        <ul className="space-y-2">
          {faltanFiltrados.length === 0 ? (
            <li className="card text-sm text-savia-muted">Todos los alumnos activos ya están anotados.</li>
          ) : (
            faltanFiltrados.map((a) => {
              const wa = urlWhatsApp(a.telefono, mensajeInvitar(a));
              return (
                <li key={a.id} className="card flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-savia-ink truncate">
                      {a.apellido}, {a.nombre}
                    </p>
                    <p className="text-xs text-savia-muted">DNI {a.dni}</p>
                  </div>
                  {wa ? (
                    <a
                      href={wa}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white flex-shrink-0"
                    >
                      <MessageCircle className="w-3.5 h-3.5" />
                      WhatsApp
                    </a>
                  ) : (
                    <span className="text-xs text-amber-800 flex-shrink-0">Sin teléfono</span>
                  )}
                </li>
              );
            })
          )}
        </ul>
      )}

      <p className="mt-6 text-center text-xs text-savia-muted flex items-center justify-center gap-1.5">
        <Waves className="w-3.5 h-3.5" />
        {evento.eslogan}
      </p>
    </div>
  );
}
