import { useEffect, useMemo, useState } from 'react';

type Props = {
  cierreAt: string;
  cierreLabel: string;
  className?: string;
};

function partesRestantes(ms: number) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const dias = Math.floor(totalSec / 86400);
  const horas = Math.floor((totalSec % 86400) / 3600);
  const minutos = Math.floor((totalSec % 3600) / 60);
  const segundos = totalSec % 60;
  return { dias, horas, minutos, segundos, totalSec };
}

export default function EventoCountdown({ cierreAt, cierreLabel, className = '' }: Props) {
  const cierreMs = useMemo(() => new Date(cierreAt).getTime(), [cierreAt]);
  const [ahora, setAhora] = useState(() => Date.now());

  useEffect(() => {
    if (!Number.isFinite(cierreMs)) return;
    const id = window.setInterval(() => setAhora(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [cierreMs]);

  if (!Number.isFinite(cierreMs)) return null;

  const restante = cierreMs - ahora;
  const cerrado = restante <= 0;
  const p = partesRestantes(restante);

  if (cerrado) {
    return (
      <div className={`rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950 ${className}`}>
        <p className="font-semibold">Inscripciones cerradas</p>
        <p className="mt-1 text-xs opacity-90">Se podía anotar hasta el {cierreLabel}.</p>
      </div>
    );
  }

  const celdas = [
    { label: 'días', value: p.dias },
    { label: 'hs', value: p.horas },
    { label: 'min', value: p.minutos },
    { label: 'seg', value: p.segundos },
  ];

  return (
    <div className={`rounded-2xl border border-savia-sandSoft bg-savia-cream/70 px-4 py-3 ${className}`}>
      <p className="text-xs font-semibold uppercase tracking-wide text-savia-muted">
        Anotate hasta el {cierreLabel}
      </p>
      <div className="mt-2.5 grid grid-cols-4 gap-2">
        {celdas.map((c) => (
          <div key={c.label} className="rounded-xl bg-white/80 px-1.5 py-2 text-center border border-savia-sandSoft/80">
            <p className="text-lg font-semibold tabular-nums text-savia-ink leading-none">
              {String(c.value).padStart(2, '0')}
            </p>
            <p className="mt-1 text-[10px] uppercase tracking-wide text-savia-muted">{c.label}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

export function eventoInscripcionesAbiertasCliente(cierreAt?: string, flag?: boolean) {
  if (typeof flag === 'boolean' && !flag) return false;
  if (!cierreAt) return flag !== false;
  const ms = new Date(cierreAt).getTime();
  if (!Number.isFinite(ms)) return flag !== false;
  return Date.now() < ms;
}
