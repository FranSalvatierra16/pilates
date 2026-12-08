import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Calendar, Clock, ExternalLink, Loader2, MapPin, Waves } from 'lucide-react';
import EventoCountdown, { eventoInscripcionesAbiertasCliente } from '../components/EventoCountdown';

const getBase = () => (import.meta.env.VITE_API_URL ?? '').replace(/\/$/, '');

type EventoPublico = {
  titulo: string;
  subtitulo: string;
  descripcion: string;
  eslogan: string;
  fechaLabel: string;
  hora: string;
  lugar: string;
  senaMonto: number;
  senaLink: string;
  imagenUrl: string;
  cierreInscripcionesAt?: string;
  cierreInscripcionesLabel?: string;
  inscripcionesAbiertas?: boolean;
  anotado?: boolean;
  senaPagada?: boolean;
};

export default function EventoInvitar() {
  const [searchParams] = useSearchParams();
  const sucursalId = (searchParams.get('sucursalId') || '').trim();
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [nombreLugar, setNombreLugar] = useState('Savia');
  const [evento, setEvento] = useState<EventoPublico | null>(null);
  const [listo, setListo] = useState(false);
  const [form, setForm] = useState({ nombre: '', apellido: '', dni: '' });

  useEffect(() => {
    if (!sucursalId) {
      setError('Este link está incompleto. Pedile al estudio uno nuevo.');
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `${getBase()}/api/public/evento-cierre?sucursalId=${encodeURIComponent(sucursalId)}`
        );
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error || 'No se pudo cargar el evento.');
        if (cancelled) return;
        setNombreLugar(json.nombreLugar || 'Savia');
        setEvento(json.evento || null);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'No se pudo cargar el evento.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sucursalId]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sucursalId || !evento) return;
    if (
      !eventoInscripcionesAbiertasCliente(evento.cierreInscripcionesAt, evento.inscripcionesAbiertas)
    ) {
      setError(
        `Las anotaciones cerraron el ${evento.cierreInscripcionesLabel || 'viernes 11/12 a las 12:00'}.`
      );
      return;
    }
    setError('');
    setSending(true);
    try {
      const res = await fetch(`${getBase()}/api/public/evento-cierre/invitar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sucursalId,
          nombre: form.nombre.trim(),
          apellido: form.apellido.trim(),
          dni: form.dni.replace(/\D/g, ''),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.error || 'No se pudo anotar. Intentá de nuevo.');
        return;
      }
      if (json.evento) setEvento(json.evento);
      setListo(true);
    } catch {
      setError('Error de conexión. Revisá tu internet e intentá de nuevo.');
    } finally {
      setSending(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-[100dvh] portal-savia-shell font-savia flex items-center justify-center p-4">
        <div className="inline-flex items-center gap-2 text-savia-muted text-sm">
          <Loader2 className="w-4 h-4 animate-spin" />
          Cargando evento…
        </div>
      </div>
    );
  }

  if (error && !evento) {
    return (
      <div className="min-h-[100dvh] portal-savia-shell font-savia flex items-center justify-center p-4">
        <div className="w-full max-w-md rounded-3xl border border-savia-sandSoft bg-white/90 p-6 text-center">
          <p className="text-sm text-red-800">{error}</p>
        </div>
      </div>
    );
  }

  if (!evento) return null;

  return (
    <div className="min-h-[100dvh] portal-savia-shell font-savia">
      <div className="max-w-lg mx-auto px-4 pb-10 safe-top pt-4 sm:pt-6">
        <article className="overflow-hidden rounded-3xl border border-savia-sandSoft bg-white/90 shadow-sm">
          <div className="relative">
            <img
              src={evento.imagenUrl}
              alt={evento.titulo}
              className="w-full max-h-[22rem] object-cover object-top"
            />
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-savia-ink/80 via-savia-ink/25 to-transparent px-5 pb-5 pt-16 text-white">
              <p className="text-xs uppercase tracking-[0.16em] text-white/80">{nombreLugar}</p>
              <p className="mt-1 font-saviaDisplay text-[1.55rem] leading-tight tracking-tight">
                {evento.titulo}
              </p>
              <p className="mt-1 text-sm italic text-white/90">{evento.subtitulo}</p>
            </div>
          </div>

          <div className="space-y-4 p-5">
            <p className="text-sm leading-relaxed text-savia-ink">{evento.descripcion}</p>
            <ul className="space-y-2.5 text-sm text-savia-ink">
              <li className="flex items-center gap-2.5">
                <Calendar className="w-4 h-4 text-savia-terra flex-shrink-0" />
                {evento.fechaLabel}
              </li>
              <li className="flex items-center gap-2.5">
                <Clock className="w-4 h-4 text-savia-terra flex-shrink-0" />
                {evento.hora} hs
              </li>
              <li className="flex items-center gap-2.5">
                <MapPin className="w-4 h-4 text-savia-terra flex-shrink-0" />
                {evento.lugar}
              </li>
            </ul>

            <div className="rounded-2xl bg-savia-creamDeep/70 px-4 py-3 text-center text-sm text-savia-ink">
              {evento.eslogan}
            </div>

            {evento.cierreInscripcionesAt ? (
              <EventoCountdown
                cierreAt={evento.cierreInscripcionesAt}
                cierreLabel={evento.cierreInscripcionesLabel || 'Viernes 11/12 a las 12:00'}
              />
            ) : null}

            <div className="rounded-2xl border border-savia-sandSoft bg-savia-cream/60 px-4 py-3">
              <p className="text-xs font-semibold uppercase tracking-wide text-savia-muted">
                Costo del evento
              </p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-savia-ink">
                ${evento.senaMonto.toLocaleString('es-AR')}
              </p>
              <p className="mt-1 text-xs text-savia-muted">
                Pagá primero con Mercado Pago. Después completá tus datos para anotarte.
              </p>
            </div>

            {listo ? (
              <div className="space-y-3">
                <div className="rounded-2xl bg-savia-oliveSoft px-4 py-3 text-sm font-medium text-savia-oliveDeep">
                  ¡Listo! Ya estás anotada al evento.
                </div>
                {evento.senaLink ? (
                  <a
                    href={evento.senaLink}
                    target="_blank"
                    rel="noreferrer"
                    className="w-full inline-flex items-center justify-center gap-2 rounded-full bg-savia-terra px-5 py-3.5 text-sm font-semibold text-white"
                  >
                    <ExternalLink className="w-4 h-4" />
                    Pagar ${evento.senaMonto.toLocaleString('es-AR')}
                  </a>
                ) : (
                  <p className="text-xs text-center text-savia-muted">
                    El estudio te va a pasar el link de pago.
                  </p>
                )}
              </div>
            ) : eventoInscripcionesAbiertasCliente(
                evento.cierreInscripcionesAt,
                evento.inscripcionesAbiertas
              ) ? (
              <form onSubmit={handleSubmit} className="space-y-3">
                <p className="text-sm font-semibold text-savia-ink pt-1">Datos para anotarte</p>
                <div>
                  <label className="block text-xs font-medium text-savia-muted mb-1">Nombre</label>
                  <input
                    type="text"
                    required
                    value={form.nombre}
                    onChange={(e) => setForm((f) => ({ ...f, nombre: e.target.value }))}
                    className="w-full px-4 py-3 rounded-xl border border-savia-sand bg-savia-cream/60 text-savia-ink focus:ring-2 focus:ring-savia-terra/40 focus:border-savia-terra focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-savia-muted mb-1">Apellido</label>
                  <input
                    type="text"
                    required
                    value={form.apellido}
                    onChange={(e) => setForm((f) => ({ ...f, apellido: e.target.value }))}
                    className="w-full px-4 py-3 rounded-xl border border-savia-sand bg-savia-cream/60 text-savia-ink focus:ring-2 focus:ring-savia-terra/40 focus:border-savia-terra focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-savia-muted mb-1">DNI</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    required
                    value={form.dni}
                    onChange={(e) => setForm((f) => ({ ...f, dni: e.target.value.replace(/\D/g, '') }))}
                    className="w-full px-4 py-3 rounded-xl border border-savia-sand bg-savia-cream/60 text-savia-ink focus:ring-2 focus:ring-savia-terra/40 focus:border-savia-terra focus:outline-none"
                    placeholder="Solo números"
                  />
                </div>

                {error ? <p className="text-sm text-red-800">{error}</p> : null}

                {evento.senaLink ? (
                  <a
                    href={evento.senaLink}
                    target="_blank"
                    rel="noreferrer"
                    className="w-full inline-flex items-center justify-center gap-2 rounded-full bg-savia-terra px-5 py-3.5 text-sm font-semibold text-white"
                  >
                    <ExternalLink className="w-4 h-4" />
                    Pagar ${evento.senaMonto.toLocaleString('es-AR')}
                  </a>
                ) : null}

                <button
                  type="submit"
                  disabled={sending || form.dni.length < 6}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-full border border-savia-sand bg-white px-5 py-3.5 text-sm font-semibold text-savia-ink disabled:opacity-60"
                >
                  {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Waves className="w-4 h-4" />}
                  {sending ? 'Anotándote…' : 'Ya pagué · Anotarme'}
                </button>
              </form>
            ) : (
              <div className="rounded-2xl px-4 py-3 text-sm font-medium bg-amber-50 text-amber-950">
                Ya no se puede anotar. El cupo online cerró el{' '}
                {evento.cierreInscripcionesLabel || 'viernes 11/12 a las 12:00'}.
              </div>
            )}
          </div>
        </article>
      </div>
    </div>
  );
}
