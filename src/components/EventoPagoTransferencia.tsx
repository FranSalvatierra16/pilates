type Props = {
  monto: number;
  alias?: string;
  nombre?: string;
  cvu?: string;
  className?: string;
};

export default function EventoPagoTransferencia({
  monto,
  alias = 'savia.evento',
  nombre = 'Lucila Ailen Spada',
  cvu = '0000003100087405537283',
  className = '',
}: Props) {
  return (
    <div className={`rounded-2xl border border-savia-sandSoft bg-savia-cream/60 px-4 py-3 ${className}`}>
      <p className="text-xs font-semibold uppercase tracking-wide text-savia-muted">Transferí ${monto.toLocaleString('es-AR')}</p>
      <div className="mt-2 space-y-1.5 text-sm text-savia-ink">
        <p>
          <span className="text-savia-muted">Alias: </span>
          <span className="font-semibold select-all">{alias}</span>
        </p>
        <p>
          <span className="text-savia-muted">Nombre: </span>
          <span className="font-semibold">{nombre}</span>
        </p>
        {cvu ? (
          <p className="text-xs text-savia-muted break-all">
            CVU: <span className="select-all text-savia-ink/90">{cvu}</span>
          </p>
        ) : null}
      </div>
      <p className="mt-2 text-xs text-savia-muted">
        Transferí el costo del evento y después anótate. El estudio confirma el pago.
      </p>
    </div>
  );
}
