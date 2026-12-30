import { useState, useEffect, useLayoutEffect, useRef, useMemo } from 'react';
import { Plus, X, UserPlus, Search, Check, XCircle, ChevronDown, ChevronUp, ChevronLeft, ChevronRight, Trash2, Move, Save, GraduationCap, Users, Settings, RefreshCw, Star, MessageCircle, FileText, Mail, Share2, StickyNote, Sparkles, MoreVertical, Cake, Ban, Lock, HeartPulse } from 'lucide-react';
import { Turno, Alumno, Actividad, DIAS_SEMANA, Asistencia, EstadisticasAsistencia, Profesor, Recuperacion, LiberacionSemana, InscripcionTurno, ReemplazoProfeFecha } from '../types';
import { storage } from '../utils/storage';
import { storageHybrid } from '../utils/storage-hybrid';
import { storageApi } from '../utils/storage-api';
import { formatDate, isCuotaVencida, isCuotaPorVencer, isCuotaVenceHoy, getFechaFromSemanaYDia, esCumpleanosEnFecha, hoyISO, getSemanaActual, getSemanaAnterior, getSemanaSiguiente, getRangoSemana, getSemanaFromDate, canonicalizarSemana, semanaDesdeAplica } from '../utils/date';
import { avisosFicha } from '../data/fichaSalud';
import { useToast } from '../components/ToastProvider';
import { useAuth } from '../contexts/AuthContext';

// Horarios por defecto (modo local); en API se cargan desde la sucursal
const horariosManana_DEFAULT = ['07:00', '08:00', '09:00', '10:00', '11:00', '12:00'];
const horariosTarde_DEFAULT = ['16:00', '17:00', '18:00', '19:00', '20:00', '21:00'];
const HORAS = Array.from({ length: 24 }, (_, i) => i.toString().padStart(2, '0') + ':00');
const HORARIOS_NO_DISPONIBLES_VACIOS: Record<number, string[]> = {
  0: [],
  1: [],
  2: [],
  3: [],
  4: [],
  5: [],
  6: [],
};

const generarHorasDesdeHasta = (inicio: string, fin: string): string[] => {
  const [hI, mI] = (inicio || '07:00').split(':').map(Number);
  const [hF, mF] = (fin || '12:00').split(':').map(Number);
  let min = hI * 60 + mI;
  const end = hF * 60 + mF;
  const out: string[] = [];
  while (min <= end) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    out.push(`${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`);
    min += 60;
  }
  return out;
};

const normalizarHorariosNoDisponibles = (
  raw?: Record<number | string, string[]>,
  horasValidas?: string[]
): Record<number, string[]> => {
  const out: Record<number, string[]> = { ...HORARIOS_NO_DISPONIBLES_VACIOS };
  const horasPermitidas = horasValidas ? new Set(horasValidas) : null;
  if (!raw) return out;
  for (let dia = 0; dia <= 6; dia++) {
    const lista = raw[dia] ?? raw[String(dia)];
    if (!Array.isArray(lista)) continue;
    out[dia] = Array.from(new Set(
      lista.filter((hora) => !horasPermitidas || horasPermitidas.has(hora))
    )).sort((a, b) => a.localeCompare(b));
  }
  return out;
};

type ReporteTurnoItem = {
  id: string;
  fecha: string;
  diaSemana: number;
  diaLabel: string;
  hora: string;
  titulo: string;
  profesor: string;
  cupo: number;
  ocupacion: number;
  fijas: number;
  recuperaciones: number;
  libres: number;
  llena: boolean;
};

type ReporteDiaItem = {
  fecha: string;
  titulo: string;
  turnos: ReporteTurnoItem[];
};

type ReporteVistaPrevia = {
  desde: string;
  hasta: string;
  totalClases: number;
  totalFijas: number;
  totalRecuperaciones: number;
  totalLlenas: number;
  totalLibres: number;
  dias: ReporteDiaItem[];
};

const getFechasEntre = (desde: string, hasta: string) => {
  const start = new Date(`${desde}T00:00:00`);
  const end = new Date(`${hasta}T00:00:00`);
  const fechas: string[] = [];
  const current = new Date(start);
  while (current <= end) {
    const iso = new Date(current.getTime() - current.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    fechas.push(iso);
    current.setDate(current.getDate() + 1);
  }
  return fechas;
};

const useApi = () => import.meta.env.VITE_USE_API === 'true' || (import.meta.env.VITE_USE_API !== 'false' && import.meta.env.PROD);

// Función para obtener el número de semana (YYYY-WW)
const Calendario = () => {
  const toast = useToast();
  const [horariosManana, setHorariosManana] = useState<string[]>(horariosManana_DEFAULT);
  const [horariosTarde, setHorariosTarde] = useState<string[]>(horariosTarde_DEFAULT);
  const [turnos, setTurnos] = useState<Turno[]>([]);
  const [alumnos, setAlumnos] = useState<Alumno[]>([]);
  const [actividades, setActividades] = useState<Actividad[]>([]);
  const [alumnosFiltrados, setAlumnosFiltrados] = useState<Alumno[]>([]);
  const [profesores, setProfesores] = useState<Profesor[]>([]);
  const [asistencias, setAsistencias] = useState<Asistencia[]>([]);
  const [semanaVista, setSemanaVista] = useState(() => canonicalizarSemana(getSemanaActual()));
  const semanaVistaRef = useRef(semanaVista);
  semanaVistaRef.current = semanaVista;
  const [filtroBusqueda, setFiltroBusqueda] = useState('');
  const [showModal, setShowModal] = useState(false);
  const [showModalEditarTurno, setShowModalEditarTurno] = useState(false);
  const [showEstadisticas, setShowEstadisticas] = useState(false);
  const [showPopupAlumno, setShowPopupAlumno] = useState<{
    alumno: Alumno;
    turnoId: string;
    diaSemana: number;
    hora: string;
    isRecuperacion?: boolean;
    liberadaSemana?: boolean;
    liberacionId?: string;
    recuperacionId?: string;
    aPrueba?: boolean;
    position: { x: number; y: number };
  } | null>(null);
  const [showMoverAlumno, setShowMoverAlumno] = useState(false);
  const [savingLiberacionSemana, setSavingLiberacionSemana] = useState(false);
  const [turnoSeleccionado, setTurnoSeleccionado] = useState<{ diaSemana: number; hora: string } | null>(null);
  const [turnoParaEditar, setTurnoParaEditar] = useState<Turno | null>(null);
  const [alumnoSeleccionado, setAlumnoSeleccionado] = useState('');
  /** Solo si se marca: recuperación temporal; si no, alta como clase fija (comportamiento por defecto) */
  const [marcarSoloRecuperacion, setMarcarSoloRecuperacion] = useState(false);
  const [recuperaciones, setRecuperaciones] = useState<Recuperacion[]>([]);
  const [liberacionesSemana, setLiberacionesSemana] = useState<LiberacionSemana[]>([]);
  const [inscripciones, setInscripciones] = useState<InscripcionTurno[]>([]);
  const CUPO_DEFAULT = 6;
  const parseCupo = (value: string, fallback = CUPO_DEFAULT) => {
    const parsed = parseInt(value, 10);
    if (Number.isNaN(parsed)) return fallback;
    return Math.max(1, parsed);
  };
  const [formDataTurno, setFormDataTurno] = useState({
    titulo: '',
    profesorId: '',
    cupo: CUPO_DEFAULT,
    destacado: false,
    bloquearRecuperar: false,
  });
  const [cupoTurnoInput, setCupoTurnoInput] = useState(String(CUPO_DEFAULT));
  const [reemplazosProfe, setReemplazosProfe] = useState<Record<string, ReemplazoProfeFecha>>({});
  const [fechaEditarTurno, setFechaEditarTurno] = useState('');
  const REEMPLAZO_VACIO = { activo: false, sinClase: false, profesorId: '', reemplazaProfesorId: '', motivo: '' };
  const [reemplazoForm, setReemplazoForm] = useState(REEMPLAZO_VACIO);
  const [showModalAumentarCupo, setShowModalAumentarCupo] = useState(false);
  const [guardandoCupoGlobal, setGuardandoCupoGlobal] = useState(false);
  const [showModalCompartirDisponibles, setShowModalCompartirDisponibles] = useState(false);
  const [showModalHorarios, setShowModalHorarios] = useState(false);
  const [horaInicioManana, setHoraInicioManana] = useState('07:00');
  const [horaFinManana, setHoraFinManana] = useState('12:00');
  const [horaInicioTarde, setHoraInicioTarde] = useState('16:00');
  const [horaFinTarde, setHoraFinTarde] = useState('21:00');
  const [horariosNoDisponiblesPorDia, setHorariosNoDisponiblesPorDia] = useState<Record<number, string[]>>(
    HORARIOS_NO_DISPONIBLES_VACIOS
  );
  const [horariosSaving, setHorariosSaving] = useState(false);
  const [horariosError, setHorariosError] = useState('');
  const [horariosSaved, setHorariosSaved] = useState(false);
  const [cupoGlobal, setCupoGlobal] = useState(CUPO_DEFAULT);
  const [cupoGlobalInput, setCupoGlobalInput] = useState(String(CUPO_DEFAULT));
  const [formCompartirDisponibles, setFormCompartirDisponibles] = useState({
    diasSeleccionados: [] as number[],
    horaDesde: '',
    horaHasta: '',
    mostrarLugares: true,
  });
  const [mensajeDisponibles, setMensajeDisponibles] = useState('');
  /** Aviso interno: turnos del mensaje que tienen gente recuperando (no se incluye en WhatsApp). */
  const [avisoRecuperacionesDisponibles, setAvisoRecuperacionesDisponibles] = useState<
    { dia: string; hora: string; cantidad: number; ocupacion: number; cupo: number; llena: boolean }[]
  >([]);
  const [generandoDisponibles, setGenerandoDisponibles] = useState(false);
  const [turnoDestino, setTurnoDestino] = useState<{ diaSemana: number; hora: string } | null>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const [exportandoPdf, setExportandoPdf] = useState(false);
  const [showModalReporte, setShowModalReporte] = useState(false);
  const [reporteDesde, setReporteDesde] = useState(getFechaFromSemanaYDia(getSemanaActual(), 0));
  const [reporteHasta, setReporteHasta] = useState(getFechaFromSemanaYDia(getSemanaActual(), 5));
  const [generandoVistaReporte, setGenerandoVistaReporte] = useState(false);
  const [reportePreview, setReportePreview] = useState<ReporteVistaPrevia | null>(null);

  const { planificacionHabilitada } = useAuth();
  const [notasPlanifPorFecha, setNotasPlanifPorFecha] = useState<Record<string, string>>({});
  const [modalNotaFecha, setModalNotaFecha] = useState<string | null>(null);
  const [draftNotaTexto, setDraftNotaTexto] = useState('');
  const [guardandoNotaPlanif, setGuardandoNotaPlanif] = useState(false);
  /** Tamaño/posición del viewport visible (teclado móvil). */
  const [notaPlanifViewport, setNotaPlanifViewport] = useState<{ h: number; top: number } | null>(null);
  const notaPlanifTextareaRef = useRef<HTMLTextAreaElement>(null);
  const unificarTurnosOnce = useRef(false);

  type CierreDiaCal = { cerrarTodo: boolean; horasCerradas: string[] };
  const [cierresPorFecha, setCierresPorFecha] = useState<Record<string, CierreDiaCal>>({});
  const [cierreMenuFecha, setCierreMenuFecha] = useState<string | null>(null);
  const [modalCierreHorasFecha, setModalCierreHorasFecha] = useState<string | null>(null);
  const [horasSeleccionadasCierre, setHorasSeleccionadasCierre] = useState<Record<string, boolean>>({});
  const [guardandoCierreCal, setGuardandoCierreCal] = useState(false);
  type CierrePendiente = { fecha: string; cerrarTodo: boolean; horas: string[]; alumnosAfectados: number };
  const [cierrePendiente, setCierrePendiente] = useState<CierrePendiente | null>(null);

  const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' && window.innerWidth < 640);
  const [selectedDiaMobile, setSelectedDiaMobile] = useState<number | null>(null);
  const [selectedBloqueMobile, setSelectedBloqueMobile] = useState<'todos' | 'manana' | 'tarde'>('todos');
  const horariosMananaModal = useMemo(
    () => generarHorasDesdeHasta(horaInicioManana, horaFinManana),
    [horaInicioManana, horaFinManana]
  );
  const horariosTardeModal = useMemo(
    () => generarHorasDesdeHasta(horaInicioTarde, horaFinTarde),
    [horaInicioTarde, horaFinTarde]
  );
  const todasLasHorasModal = useMemo(
    () => Array.from(new Set([...horariosMananaModal, ...horariosTardeModal])).sort((a, b) => a.localeCompare(b)),
    [horariosMananaModal, horariosTardeModal]
  );

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 640px)');
    const fn = () => setIsMobile(mq.matches);
    fn();
    mq.addEventListener('change', fn);
    return () => mq.removeEventListener('change', fn);
  }, []);

  useEffect(() => {
    (async () => {
      if (useApi()) {
        try {
          const h = await storageApi.sucursal.getHorarios();
          setHorariosManana(h.manana?.length ? h.manana : horariosManana_DEFAULT);
          setHorariosTarde(h.tarde?.length ? h.tarde : horariosTarde_DEFAULT);
          setHorariosNoDisponiblesPorDia(normalizarHorariosNoDisponibles(h.horariosNoDisponiblesPorDia, [...(h.manana || []), ...(h.tarde || [])]));
        } catch {
          setHorariosManana(horariosManana_DEFAULT);
          setHorariosTarde(horariosTarde_DEFAULT);
          setHorariosNoDisponiblesPorDia(HORARIOS_NO_DISPONIBLES_VACIOS);
        }
      }
      await loadTurnos();
      await loadAlumnos();
      await loadActividades();
      await loadProfesores();
      await loadAsistencias();
      await loadRecuperaciones();
      await loadLiberacionesSemana();
      await loadInscripciones();
      await loadCierresCalendario();
      await loadReemplazosProfe();
    })();
  }, [semanaVista]);

  useEffect(() => {
    if (!planificacionHabilitada) {
      setNotasPlanifPorFecha({});
      return;
    }
    const desde = getFechaFromSemanaYDia(semanaVista, 0);
    const hasta = getFechaFromSemanaYDia(semanaVista, 5);
    let cancelled = false;
    void (async () => {
      try {
        const notas = await storageHybrid.planificacion.getCalendarioNotasRango(desde, hasta);
        if (!cancelled) setNotasPlanifPorFecha(notas);
      } catch {
        if (!cancelled) setNotasPlanifPorFecha({});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [planificacionHabilitada, semanaVista]);

  useEffect(() => {
    if (!cierreMenuFecha) return;
    const fn = (e: MouseEvent) => {
      const el = (e.target as HTMLElement)?.closest?.('[data-cierre-menu-root="1"]');
      const fechaAttr = el?.getAttribute('data-cierre-fecha');
      if (fechaAttr === cierreMenuFecha) return;
      setCierreMenuFecha(null);
    };
    document.addEventListener('mousedown', fn);
    return () => document.removeEventListener('mousedown', fn);
  }, [cierreMenuFecha]);

  /** Modal nota: seguir visualViewport para que el teclado no tape el texto (iOS / Android). */
  useLayoutEffect(() => {
    if (!modalNotaFecha) {
      setNotaPlanifViewport(null);
      return;
    }
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) {
      setNotaPlanifViewport({ h: window.innerHeight, top: 0 });
      return;
    }
    const sync = () => {
      setNotaPlanifViewport({ h: vv.height, top: vv.offsetTop });
    };
    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
    };
  }, [modalNotaFecha]);

  useEffect(() => {
    if (showModalHorarios && useApi()) {
      storageApi.sucursal.getHorarios().then((data) => {
        setHoraInicioManana(data.horaInicioManana || '07:00');
        setHoraFinManana(data.horaFinManana || '12:00');
        setHoraInicioTarde(data.horaInicioTarde || '16:00');
        setHoraFinTarde(data.horaFinTarde || '21:00');
        setHorariosNoDisponiblesPorDia(
          normalizarHorariosNoDisponibles(data.horariosNoDisponiblesPorDia, [...(data.manana || []), ...(data.tarde || [])])
        );
      }).catch(() => {});
    }
  }, [showModalHorarios]);

  const loadTurnos = async () => {
    try {
      const data = await storageHybrid.turnos.getAll();
      setTurnos(data);
    } catch (error) {
      console.error('Error loading turnos:', error);
      setTurnos(storage.turnos.getAll());
    }
  };

  const loadAlumnos = async () => {
    try {
      const data = await storageHybrid.alumnos.getAll();
      setAlumnos(data);
      setAlumnosFiltrados(data);
    } catch (error) {
      console.error('Error loading alumnos:', error);
      const alumnosLocal = storage.alumnos.getAll().filter((a) => a.activo !== false);
      setAlumnos(alumnosLocal);
      setAlumnosFiltrados(alumnosLocal);
    }
  };

  const loadActividades = async () => {
    try {
      const data = await storageHybrid.actividades.getAll();
      setActividades(data);
    } catch (error) {
      console.error('Error loading actividades:', error);
      setActividades(storage.actividades.getAll());
    }
  };

  const loadProfesores = async () => {
    const data = await storageHybrid.profesores.getAll();
    setProfesores(data);
  };

  const loadAsistencias = async () => {
    const semana = semanaVista;
    const asistenciasSemana = await storageHybrid.asistencias.getBySemana(semana);
    if (canonicalizarSemana(semanaVistaRef.current) !== canonicalizarSemana(semana)) return;
    setAsistencias(asistenciasSemana);
  };

  const loadRecuperaciones = async () => {
    const semana = semanaVista;
    try {
      const data = await storageHybrid.recuperaciones.getBySemana(semana);
      if (canonicalizarSemana(semanaVistaRef.current) !== canonicalizarSemana(semana)) return;
      setRecuperaciones(data);
    } catch {
      toast.error('No se pudieron cargar las recuperaciones. Recargá el calendario antes de anotar.');
    }
  };

  const loadLiberacionesSemana = async () => {
    const semana = semanaVista;
    try {
      const data = await storageHybrid.liberacionesSemana.getBySemana(semana);
      if (canonicalizarSemana(semanaVistaRef.current) !== canonicalizarSemana(semana)) return;
      setLiberacionesSemana(data);
    } catch {
      toast.error('No se pudieron cargar las liberaciones. Recargá el calendario antes de anotar.');
    }
  };

  const loadInscripciones = async () => {
    try {
      const data = await storageHybrid.inscripcionesTurno.getAll();
      setInscripciones(data);
    } catch {
      toast.error('No se pudieron cargar las inscripciones. Recargá el calendario antes de anotar.');
    }
  };

  const loadReemplazosProfe = async () => {
    if (!useApi()) {
      setReemplazosProfe({});
      return;
    }
    try {
      const rows = await storageApi.horasProfes.getReemplazos(
        getFechaFromSemanaYDia(semanaVista, 0),
        getFechaFromSemanaYDia(semanaVista, 5)
      );
      const map: Record<string, ReemplazoProfeFecha> = {};
      for (const r of rows) map[`${r.fecha}|${r.hora}`] = r;
      setReemplazosProfe(map);
    } catch {
      setReemplazosProfe({});
    }
  };

  const nombreProfesor = (id: string | null | undefined) => {
    const p = id ? profesores.find((x) => x.id === id) : null;
    return p ? `${p.nombre} ${p.apellido}`.trim() : '';
  };

  const renderProfeCelda = (turno: Turno | undefined, fecha: string, hora: string, compacto: boolean) => {
    const r = reemplazosProfe[`${fecha}|${hora}`];
    const base = compacto ? 'text-xs truncate' : '';
    if (r?.sinClase) {
      return <div className={`${base} text-gray-500 line-through`}>Sin clase este día{r.motivo ? ` · ${r.motivo}` : ''}</div>;
    }
    if (r?.profesorId && r.planificado) {
      return <div className={`${base} text-gray-600`}>Prof: {nombreProfesor(r.profesorId)}</div>;
    }
    if (r?.profesorId) {
      const reemplazado = nombreProfesor(r.reemplazaProfesorId || turno?.profesorId);
      return (
        <div className={`${base} text-blue-700`} title={r.motivo || undefined}>
          <span className="font-medium">Prof: {nombreProfesor(r.profesorId)}</span>
          {reemplazado && r.profesorId !== (r.reemplazaProfesorId || turno?.profesorId) && (
            <span className="text-blue-600/80"> (x {reemplazado})</span>
          )}
        </div>
      );
    }
    const fija = nombreProfesor(turno?.profesorId);
    return fija ? <div className={`${base} text-gray-600`}>Prof: {fija}</div> : null;
  };

  const loadCierresCalendario = async () => {
    if (!useApi()) {
      setCierresPorFecha({});
      return;
    }
    const desde = getFechaFromSemanaYDia(semanaVista, 0);
    const hasta = getFechaFromSemanaYDia(semanaVista, 5);
    try {
      const rows = await storageApi.sucursal.getCierresCalendarioRango(desde, hasta);
      const map: Record<string, CierreDiaCal> = {};
      for (const r of rows) {
        map[r.fecha] = { cerrarTodo: !!r.cerrarTodo, horasCerradas: r.horasCerradas ?? [] };
      }
      setCierresPorFecha(map);
    } catch {
      setCierresPorFecha({});
    }
  };

  useEffect(() => {
    if (!useApi() || unificarTurnosOnce.current) return;
    unificarTurnosOnce.current = true;
    void (async () => {
      try {
        const r = await storageHybrid.turnos.unificarDuplicados();
        if (r.turnosUnificados > 0) {
          toast.success(
            r.turnosUnificados === 1
              ? 'Se corrigió 1 horario duplicado en el calendario.'
              : `Se corrigieron ${r.turnosUnificados} horarios duplicados en el calendario.`
          );
          await loadTurnos();
          await loadRecuperaciones();
          await loadInscripciones();
        }
      } catch {
        /* no bloquear calendario */
      }
    })();
  }, []);

  // Días de la semana: 0 = Lunes, 1 = Martes, ..., 5 = Sábado (sin domingo)
  const diasSemana = [0, 1, 2, 3, 4, 5];

  const abrirModalNotaPlanif = (fecha: string) => {
    setModalNotaFecha(fecha);
    setDraftNotaTexto(notasPlanifPorFecha[fecha] || '');
  };
  const cerrarModalNotaPlanif = () => {
    setModalNotaFecha(null);
    setDraftNotaTexto('');
  };
  const guardarNotaPlanif = async () => {
    if (!modalNotaFecha) return;
    setGuardandoNotaPlanif(true);
    try {
      await storageHybrid.planificacion.putCalendarioNota(modalNotaFecha, draftNotaTexto);
      setNotasPlanifPorFecha((prev) => {
        const next = { ...prev };
        if (!draftNotaTexto.trim()) delete next[modalNotaFecha];
        else next[modalNotaFecha] = draftNotaTexto;
        return next;
      });
      toast.success('Nota guardada');
      cerrarModalNotaPlanif();
    } catch {
      toast.error('No se pudo guardar la nota');
    } finally {
      setGuardandoNotaPlanif(false);
    }
  };

  // Etiquetas dinámicas según horarios de la sucursal (ej. Nes 9–13h, Savia 7–12h)
  const labelManana = horariosManana.length ? `${horariosManana[0]} - ${horariosManana[horariosManana.length - 1]}` : 'Mañana';
  const labelTarde = horariosTarde.length ? `${horariosTarde[0]} - ${horariosTarde[horariosTarde.length - 1]}` : 'Tarde';
  const labelMananaShort = horariosManana.length
    ? `${parseInt(horariosManana[0].split(':')[0], 10)}–${parseInt(horariosManana[horariosManana.length - 1].split(':')[0], 10)}h`
    : '7–12h';
  const labelTardeShort = horariosTarde.length
    ? `${parseInt(horariosTarde[0].split(':')[0], 10)}–${parseInt(horariosTarde[horariosTarde.length - 1].split(':')[0], 10)}h`
    : '16–21h';
  const todasLasHoras = useMemo(
    () => Array.from(new Set([...horariosManana, ...horariosTarde])).sort((a, b) => a.localeCompare(b)),
    [horariosManana, horariosTarde]
  );

  const isHorarioDisponibleEnDia = (diaSemana: number, hora: string) => {
    return !(horariosNoDisponiblesPorDia[diaSemana] || []).includes(hora);
  };

  const isCeldaOperativaPorFecha = (diaSemana: number, hora: string, fechaIso: string) => {
    if (!isHorarioDisponibleEnDia(diaSemana, hora)) return false;
    const ex = cierresPorFecha[fechaIso];
    if (!ex) return true;
    if (ex.cerrarTodo) return false;
    return !(ex.horasCerradas || []).includes(hora);
  };

  const esHoraCerradaPorCierre = (fechaIso: string, hora: string) => {
    const ex = cierresPorFecha[fechaIso];
    if (!ex) return false;
    return ex.cerrarTodo || (ex.horasCerradas || []).includes(hora);
  };

  const renderVeloCerrado = (redondeado: boolean) => (
    <div
      className={`absolute inset-0 z-[25] pointer-events-none flex items-center justify-center ${redondeado ? 'rounded-xl' : ''}`}
      style={{
        backgroundColor: 'rgba(203, 213, 225, 0.7)',
        backgroundImage: 'repeating-linear-gradient(135deg, rgba(100, 116, 139, 0.18) 0 6px, transparent 6px 12px)',
      }}
    >
      <span className="inline-flex items-center gap-1 rounded-full bg-slate-700/90 text-white px-2 py-0.5 text-[10px] sm:text-[11px] font-bold uppercase tracking-wide shadow">
        <Lock className="w-3 h-3" />
        Cerrado
      </span>
    </div>
  );

  const abrirModalReducirHorarios = (fechaIso: string) => {
    setCierreMenuFecha(null);
    const ex = cierresPorFecha[fechaIso];
    const init: Record<string, boolean> = {};
    if (ex && !ex.cerrarTodo) {
      for (const h of ex.horasCerradas || []) init[h] = true;
    }
    setHorasSeleccionadasCierre(init);
    setModalCierreHorasFecha(fechaIso);
  };

  const guardarCierreHorasParcial = async () => {
    if (!modalCierreHorasFecha) return;
    const horas = Object.keys(horasSeleccionadasCierre).filter((h) => horasSeleccionadasCierre[h]);
    if (horas.length === 0) {
      toast.warning('Marcá al menos un horario a cerrar.');
      return;
    }
    await prepararCierre(modalCierreHorasFecha, false, horas.sort((a, b) => a.localeCompare(b)));
  };

  const confirmarCerrarDiaCompleto = async (fechaIso: string) => {
    setCierreMenuFecha(null);
    await prepararCierre(fechaIso, true, []);
  };

  const prepararCierre = async (fecha: string, cerrarTodo: boolean, horas: string[]) => {
    setGuardandoCierreCal(true);
    try {
      const r = await storageApi.sucursal.putCierreCalendario({
        fecha,
        semana: semanaVista,
        cerrarTodo,
        horasCerradas: horas,
        soloContar: true,
      });
      const pendiente = { fecha, cerrarTodo, horas, alumnosAfectados: r.alumnosAfectados ?? 0 };
      if (!cerrarTodo && pendiente.alumnosAfectados === 0) {
        await ejecutarCierre(pendiente, false);
        return;
      }
      setCierrePendiente(pendiente);
    } catch {
      toast.error('No se pudo preparar el cierre.');
    } finally {
      setGuardandoCierreCal(false);
    }
  };

  const ejecutarCierre = async (pendiente: CierrePendiente, darCreditos: boolean) => {
    setGuardandoCierreCal(true);
    try {
      const r = await storageApi.sucursal.putCierreCalendario({
        fecha: pendiente.fecha,
        semana: semanaVista,
        cerrarTodo: pendiente.cerrarTodo,
        horasCerradas: pendiente.horas,
        darCreditos,
      });
      await loadCierresCalendario();
      await loadAlumnos();
      setCierrePendiente(null);
      setModalCierreHorasFecha(null);
      const que = pendiente.cerrarTodo ? 'Día cerrado' : 'Horarios cerrados';
      const otorgados = r.creditosOtorgados ?? 0;
      if (darCreditos && otorgados > 0) {
        toast.success(`${que}. Se dio crédito a ${otorgados} ${otorgados === 1 ? 'alumno' : 'alumnos'}.`);
      } else if (pendiente.alumnosAfectados > 0) {
        toast.success(`${que} sin dar créditos.`);
      } else {
        toast.success(`${que}.`);
      }
    } catch {
      toast.error('No se pudo guardar el cierre.');
    } finally {
      setGuardandoCierreCal(false);
    }
  };

  const quitarCierreExcepcional = async (fechaIso: string) => {
    setCierreMenuFecha(null);
    const ok = await toast.confirm(
      '¿Quitar el cierre excepcional de este día? No se descuentan créditos ya otorgados.',
      { title: 'Quitar cierre', confirmText: 'Quitar' }
    );
    if (!ok) return;
    setGuardandoCierreCal(true);
    try {
      await storageApi.sucursal.deleteCierreCalendario(fechaIso);
      await loadCierresCalendario();
      toast.success('Cierre quitado.');
    } catch {
      toast.error('No se pudo quitar el cierre.');
    } finally {
      setGuardandoCierreCal(false);
    }
  };

  const toggleHorarioNoDisponible = (diaSemana: number, hora: string) => {
    setHorariosNoDisponiblesPorDia((prev) => {
      const actuales = prev[diaSemana] || [];
      const siguiente = actuales.includes(hora)
        ? actuales.filter((item) => item !== hora)
        : [...actuales, hora].sort((a, b) => a.localeCompare(b));
      return {
        ...prev,
        [diaSemana]: siguiente,
      };
    });
  };

  /** Todos los turnos del mismo día y hora (p. ej. duplicados en DB). El calendario debe fusionarlos. */
  const getTurnosDelSlot = (diaSemana: number, hora: string): Turno[] =>
    turnos
      .filter((t) => t.diaSemana === diaSemana && t.hora === hora)
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));

  /** Cupo mostrado en la celda: duplicados mismo día/hora → un solo aula; si un registro quedó en 6 y otro en 5, se muestra el más restrictivo (min). */
  const cupoDelSlot = (diaSemana: number, hora: string): number => {
    const ts = getTurnosDelSlot(diaSemana, hora);
    if (ts.length === 0) return CUPO_DEFAULT;
    return Math.min(...ts.map((t) => t.cupo ?? CUPO_DEFAULT));
  };

  /** Primer turno del slot (metadatos título/profesor); alumnos se listan con getAlumnosDelSlot. */
  const getTurnoRepresentativoDelSlot = (diaSemana: number, hora: string): Turno | undefined =>
    getTurnosDelSlot(diaSemana, hora)[0];

  type AlumnoEnTurno = {
    alumno: Alumno;
    isRecuperacion: boolean;
    liberadaSemana?: boolean;
    liberacionId?: string;
    recuperacionId?: string;
    usaCredito?: boolean;
    aPrueba?: boolean;
    /** Turno real en DB (cupos, liberaciones, asistencia) cuando hay varios turnos en el mismo horario */
    sourceTurnoId?: string;
  };
  const buscarLiberacionSemana = (turnoId: string, alumnoId: string, semana = semanaVista) =>
    liberacionesSemana.find((item) => item.turnoId === turnoId && item.alumnoId === alumnoId && canonicalizarSemana(item.semana) === canonicalizarSemana(semana));

  const contarOcupacionTurno = (items: AlumnoEnTurno[]) =>
    items.filter((item) => item.isRecuperacion || !item.liberadaSemana).length;

  const contarFijasActivasTurno = (items: AlumnoEnTurno[]) =>
    items.filter((item) => !item.isRecuperacion && !item.liberadaSemana).length;

  const libresFijasEnSlot = (diaSemana: number, hora: string) => {
    if (!getTurnoRepresentativoDelSlot(diaSemana, hora)) return 0;
    const cupo = cupoDelSlot(diaSemana, hora);
    const fijasActivas = contarFijasActivasTurno(getAlumnosDelSlot(diaSemana, hora));
    return Math.max(0, cupo - fijasActivas);
  };

  const getAlumnosDelTurno = (turno: Turno | undefined): AlumnoEnTurno[] => {
    if (!turno) return [];
    // Solo mostrar alumnos cuya inscripción tiene semanaDesde <= semanaVista (semanas anteriores no los muestran)
    const regulares: AlumnoEnTurno[] = turno.alumnoIds
      .filter(id => {
        const ins = inscripciones.find(i => i.turnoId === turno.id && i.alumnoId === id);
        return semanaDesdeAplica(ins?.semanaDesde, semanaVista);
      })
      .map(id => alumnos.find(a => a.id === id))
      .filter((a): a is Alumno => a !== undefined)
      .map((a) => {
        const liberacion = buscarLiberacionSemana(turno.id, a.id);
        const ins = inscripciones.find((i) => i.turnoId === turno.id && i.alumnoId === a.id);
        return {
          alumno: a,
          isRecuperacion: false,
          liberadaSemana: !!liberacion,
          liberacionId: liberacion?.id,
          aPrueba: !!ins?.aPrueba || !!a.aPrueba,
          sourceTurnoId: turno.id,
        };
      });
    const recs: AlumnoEnTurno[] = recuperaciones
      .filter(r => r.turnoId === turno.id && canonicalizarSemana(r.semana) === canonicalizarSemana(semanaVista))
      .map(r => {
        const a = alumnos.find(x => x.id === r.alumnoId);
        return a ? { alumno: a, isRecuperacion: true, recuperacionId: r.id, usaCredito: r.usaCredito, sourceTurnoId: turno.id } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    return [...regulares, ...recs];
  };

  /** Une alumnos de todos los turnos del mismo día/hora (evita que solo se vea el primero de la DB). */
  const getAlumnosDelSlot = (diaSemana: number, hora: string): AlumnoEnTurno[] => {
    const ts = getTurnosDelSlot(diaSemana, hora);
    const byAlumno = new Map<string, AlumnoEnTurno>();
    const recs: AlumnoEnTurno[] = [];
    const seenRecIds = new Set<string>();
    for (const t of ts) {
      for (const item of getAlumnosDelTurno(t)) {
        if (item.isRecuperacion && item.recuperacionId) {
          if (seenRecIds.has(item.recuperacionId)) continue;
          seenRecIds.add(item.recuperacionId);
          recs.push(item);
          continue;
        }
        const aid = item.alumno.id;
        const prev = byAlumno.get(aid);
        if (!prev) {
          byAlumno.set(aid, item);
          continue;
        }
        const better =
          !item.liberadaSemana && prev.liberadaSemana
            ? item
            : prev.liberadaSemana && !item.liberadaSemana
              ? prev
              : item;
        byAlumno.set(aid, better);
      }
    }
    return [...byAlumno.values(), ...recs];
  };

  /** Para agregar fijo o recuperación: turno del slot solo si el horario completo (todos los duplicados fusionados) tiene cupo libre. */
  const elegirTurnoConCupoEnSlot = (diaSemana: number, hora: string): Turno | undefined => {
    const ts = getTurnosDelSlot(diaSemana, hora);
    if (ts.length === 0) return undefined;
    const cupoSlot = cupoDelSlot(diaSemana, hora);
    const occSlot = contarOcupacionTurno(getAlumnosDelSlot(diaSemana, hora));
    if (occSlot >= cupoSlot) return undefined;
    return ts[0];
  };

  const turnosDuplicadosEnSlot = (diaSemana: number, hora: string) => getTurnosDelSlot(diaSemana, hora).length;

  const avisoCupoDuplicadosSlot = (diaSemana: number, hora: string, ocupacion: number, cupo: number) => {
    const n = turnosDuplicadosEnSlot(diaSemana, hora);
    if (n <= 1 || ocupacion <= cupo) return null;
    return (
      <p className="text-xs text-red-800 font-medium mt-1 leading-snug">
        Hay {n} clases cargadas a las {hora} (mismo día). Recargá el calendario para unificarlas automáticamente o sacá recuperaciones de más.
      </p>
    );
  };

  const resumenCuposSemana = diasSemana.reduce(
    (acc, diaSemana) => {
      const fecha = getFechaFromSemanaYDia(semanaVista, diaSemana);
      for (const hora of todasLasHoras) {
        if (!isCeldaOperativaPorFecha(diaSemana, hora, fecha)) continue;
        if (!getTurnoRepresentativoDelSlot(diaSemana, hora)) continue;
        acc.total += cupoDelSlot(diaSemana, hora);
        acc.libres += libresFijasEnSlot(diaSemana, hora);
      }
      return acc;
    },
    { libres: 0, total: 0 }
  );
  const cuposLibresSemana = resumenCuposSemana.libres;
  const cuposTotalesSemana = resumenCuposSemana.total;

  const hoyIso = hoyISO();
  const cumpleanosHoy = useMemo(
    () =>
      alumnos.filter(
        (a) => a.activo !== false && esCumpleanosEnFecha(a.fechaNacimiento, hoyIso)
      ),
    [alumnos, hoyIso]
  );

  const diaTieneCumple = (diaSemana: number) => {
    const fecha = getFechaFromSemanaYDia(semanaVista, diaSemana);
    return alumnos.some((a) => a.activo !== false && esCumpleanosEnFecha(a.fechaNacimiento, fecha));
  };

  const getActividadDelAlumno = (alumnoId: string) => {
    const alumno = alumnos.find((a) => a.id === alumnoId);
    if (!alumno?.actividadId) return undefined;
    return actividades.find((a) => a.id === alumno.actividadId);
  };

  const getClasesUsadasSemanaAlumno = (alumnoId: string) => {
    const clasesFijas = turnos.filter((t) => {
      if (!t.alumnoIds.includes(alumnoId)) return false;
      const ins = inscripciones.find((i) => i.turnoId === t.id && i.alumnoId === alumnoId);
      if (ins && !semanaDesdeAplica(ins.semanaDesde, semanaVista)) return false;
      return !buscarLiberacionSemana(t.id, alumnoId);
    }).length;
    const clasesRecuperacion = recuperaciones.filter((r) => r.alumnoId === alumnoId && canonicalizarSemana(r.semana) === canonicalizarSemana(semanaVista)).length;
    return clasesFijas + clasesRecuperacion;
  };

  const abrirModalCompartirDisponibles = () => {
    setFormCompartirDisponibles({
      diasSeleccionados: [],
      horaDesde: '',
      horaHasta: '',
      mostrarLugares: true,
    });
    setMensajeDisponibles('');
    setAvisoRecuperacionesDisponibles([]);
    setShowModalCompartirDisponibles(true);
  };

  const toggleDiaCompartir = (dia: number) => {
    setFormCompartirDisponibles((prev) => {
      const yaEsta = prev.diasSeleccionados.includes(dia);
      return {
        ...prev,
        diasSeleccionados: yaEsta
          ? prev.diasSeleccionados.filter((d) => d !== dia)
          : [...prev.diasSeleccionados, dia].sort((a, b) => a - b),
      };
    });
  };

  const generarMensajeTurnosDisponibles = async () => {
    const { diasSeleccionados, horaDesde, horaHasta, mostrarLugares } = formCompartirDisponibles;
    if (diasSeleccionados.length === 0) {
      toast.warning('Elegí al menos un día para generar el mensaje.');
      return;
    }
    if (horaDesde && horaHasta && horaHasta < horaDesde) {
      toast.warning('La hora hasta no puede ser anterior a la hora desde.');
      return;
    }

    setGenerandoDisponibles(true);
    try {
      const diasCortos = ['Lun', 'Mar', 'Mie', 'Jue', 'Vie', 'Sab'];
      const avisosRecup: {
        dia: string;
        hora: string;
        cantidad: number;
        ocupacion: number;
        cupo: number;
        llena: boolean;
      }[] = [];

      const lineasPorDia = diasSeleccionados.map((diaSemana) => {
        const turnosDelDia = todasLasHoras
          .filter((hora) => !horaDesde || hora >= horaDesde)
          .filter((hora) => !horaHasta || hora <= horaHasta)
          .filter((hora) => isCeldaOperativaPorFecha(diaSemana, hora, getFechaFromSemanaYDia(semanaVista, diaSemana)))
          .map((hora) => getTurnoRepresentativoDelSlot(diaSemana, hora))
          .filter((turno): turno is Turno => turno !== undefined)
          .map((turno) => {
            const alumnasSlot = getAlumnosDelSlot(diaSemana, turno.hora);
            // Para compartir disponibilidad "estable", los liberados semanales se consideran ocupados.
            // Las recuperaciones no restan del cupo publicado, pero avisamos si hay alguna.
            const alumnasFijasBase = alumnasSlot.filter((item) => !item.isRecuperacion).length;
            const recuperando = alumnasSlot.filter((item) => item.isRecuperacion).length;
            const cupo = cupoDelSlot(diaSemana, turno.hora);
            const ocupacionReal = alumnasFijasBase + recuperando;
            const disponibles = Math.max(0, cupo - alumnasFijasBase);
            if (recuperando > 0 && disponibles > 0) {
              avisosRecup.push({
                dia: diasCortos[diaSemana],
                hora: turno.hora,
                cantidad: recuperando,
                ocupacion: ocupacionReal,
                cupo,
                llena: ocupacionReal >= cupo,
              });
            }
            return {
              hora: turno.hora,
              titulo: turno.titulo?.trim() || 'Clase',
              disponibles,
            };
          })
          .filter((turno) => turno.disponibles > 0);

        return {
          diaSemana,
          turnos: turnosDelDia,
        };
      }).filter((item) => item.turnos.length > 0);

      const cuerpo = lineasPorDia.map(({ diaSemana, turnos }) => {
        const detalleTurnos = turnos.map((turno) =>
          mostrarLugares
            ? `${turno.hora} (${turno.disponibles})`
            : `${turno.hora}`
        );
        return `${diasCortos[diaSemana]}: ${detalleTurnos.join(' | ')}`;
      });

      const mensaje = lineasPorDia.length > 0
        ? cuerpo.join('\n').trim()
        : 'Sin lugares.';

      setMensajeDisponibles(mensaje);
      setAvisoRecuperacionesDisponibles(avisosRecup);
    } finally {
      setGenerandoDisponibles(false);
    }
  };

  const copiarMensajeDisponibles = async () => {
    if (!mensajeDisponibles.trim()) {
      toast.warning('Primero generá el mensaje.');
      return;
    }
    try {
      await navigator.clipboard.writeText(mensajeDisponibles);
      toast.success('Mensaje copiado.');
    } catch {
      toast.error('No se pudo copiar el mensaje.');
    }
  };

  const abrirWhatsAppDisponibles = () => {
    if (!mensajeDisponibles.trim()) {
      toast.warning('Primero generá el mensaje.');
      return;
    }
    window.open(`https://wa.me/?text=${encodeURIComponent(mensajeDisponibles)}`, '_blank', 'noopener,noreferrer');
  };

  const handleAgregarAlumno = (diaSemana: number, hora: string, fechaIso?: string) => {
    if (fechaIso) {
      if (!isCeldaOperativaPorFecha(diaSemana, hora, fechaIso)) {
        toast.warning('Ese día u horario está cerrado o no disponible.');
        return;
      }
    } else if (!isHorarioDisponibleEnDia(diaSemana, hora)) {
      toast.warning('Ese horario está marcado como no disponible para ese día.');
      return;
    }
    setTurnoSeleccionado({ diaSemana, hora });
    setAlumnoSeleccionado('');
    setMarcarSoloRecuperacion(false);
    setFiltroBusqueda('');
    setAlumnosFiltrados(alumnos);
    setShowModal(true);
  };

  const handleEditarTurno = (diaSemana: number, hora: string) => {
    const turno = getTurnoRepresentativoDelSlot(diaSemana, hora);
    const fecha = getFechaFromSemanaYDia(semanaVista, diaSemana);
    const r = reemplazosProfe[`${fecha}|${hora}`];
    setFechaEditarTurno(fecha);
    const profeSemana = r?.planificado && !r.sinClase ? r.profesorId : null;
    setReemplazoForm(
      r && !r.planificado
        ? {
            activo: true,
            sinClase: r.sinClase,
            profesorId: r.profesorId || '',
            reemplazaProfesorId: r.reemplazaProfesorId || turno?.profesorId || '',
            motivo: r.motivo || '',
          }
        : { ...REEMPLAZO_VACIO, reemplazaProfesorId: profeSemana || turno?.profesorId || '' }
    );
    if (turno) {
      setTurnoParaEditar(turno);
      setFormDataTurno({
        titulo: turno.titulo || '',
        profesorId: turno.profesorId || '',
        cupo: turno.cupo ?? CUPO_DEFAULT,
        destacado: turno.destacado ?? false,
        bloquearRecuperar: turno.bloquearRecuperar ?? false,
      });
      setCupoTurnoInput(String(turno.cupo ?? CUPO_DEFAULT));
    } else {
      setTurnoParaEditar({
        id: Date.now().toString(),
        diaSemana,
        hora,
        titulo: '',
        profesorId: '',
        alumnoIds: [],
        cupo: CUPO_DEFAULT,
        createdAt: new Date().toISOString(),
      });
      setFormDataTurno({
        titulo: '',
        profesorId: '',
        cupo: CUPO_DEFAULT,
        destacado: false,
        bloquearRecuperar: false,
      });
      setCupoTurnoInput(String(CUPO_DEFAULT));
    }
    setShowModalEditarTurno(true);
  };

  const handleCerrarModal = () => {
    setShowModal(false);
    setTurnoSeleccionado(null);
    setAlumnoSeleccionado('');
    setMarcarSoloRecuperacion(false);
    setFiltroBusqueda('');
  };

  useEffect(() => {
    // Filtrar alumnos cuando cambia el filtro de búsqueda
    if (!filtroBusqueda.trim()) {
      setAlumnosFiltrados(alumnos);
    } else {
      const busqueda = filtroBusqueda.toLowerCase().trim();
      const filtrados = alumnos.filter(alumno => 
        alumno.nombre.toLowerCase().includes(busqueda) ||
        alumno.apellido.toLowerCase().includes(busqueda) ||
        alumno.dni.includes(busqueda) ||
        `${alumno.nombre} ${alumno.apellido}`.toLowerCase().includes(busqueda)
      );
      setAlumnosFiltrados(filtrados);
    }
  }, [filtroBusqueda, alumnos]);

  const handleGuardarAlumno = async () => {
    if (!turnoSeleccionado || !alumnoSeleccionado) return;

    try {
      const fechaTurnoSel = getFechaFromSemanaYDia(semanaVista, turnoSeleccionado.diaSemana);
      if (!isCeldaOperativaPorFecha(turnoSeleccionado.diaSemana, turnoSeleccionado.hora, fechaTurnoSel)) {
        toast.warning('Ese día u horario está cerrado o no disponible.');
        return;
      }
      const turnoSeleccion = turnoSeleccionado;
      const alumnoActual = alumnos.find((a) => a.id === alumnoSeleccionado);
      if (!alumnoActual) {
        toast.warning('No se encontró el alumno seleccionado.');
        return;
      }
      const alumnosVisiblesEnTurno = getAlumnosDelSlot(turnoSeleccion.diaSemana, turnoSeleccion.hora);
      const cupo = cupoDelSlot(turnoSeleccion.diaSemana, turnoSeleccion.hora);
      const turnosEnSlot = getTurnosDelSlot(turnoSeleccion.diaSemana, turnoSeleccion.hora);
      const turnoDestinoFijo = elegirTurnoConCupoEnSlot(turnoSeleccion.diaSemana, turnoSeleccion.hora);
      const recsEnTurno = alumnosVisiblesEnTurno.filter((a) => a.isRecuperacion);
      const totalEnTurno = contarOcupacionTurno(alumnosVisiblesEnTurno);

      if (marcarSoloRecuperacion) {
        const yaRecuperacion = recsEnTurno.some((r) => r.alumno.id === alumnoSeleccionado);
        if (yaRecuperacion) {
          handleCerrarModal();
          return;
        }
        if (totalEnTurno >= cupo) {
          toast.warning('Esta clase ya tiene el cupo completo.');
          return;
        }
        const fechaCuota = (alumnoActual.fechaVencimientoCuota || '').trim();
        if (fechaCuota && isCuotaVencida(fechaCuota)) {
          const okCuota = await toast.confirm(
            `${alumnoActual.nombre} ${alumnoActual.apellido} tiene la cuota vencida (${formatDate(fechaCuota)}). ¿La anotás igual para recuperar?`,
            {
              title: 'Cuota vencida',
              confirmText: 'Anotar igual',
              cancelText: 'Cancelar',
              tone: 'danger',
            }
          );
          if (!okCuota) return;
        }
        const actividad = getActividadDelAlumno(alumnoSeleccionado);
        const limiteSemanal = actividad?.clasesPorSemana ?? null;
        const clasesUsadasSemana = getClasesUsadasSemanaAlumno(alumnoSeleccionado);
        let clasesParaRecuperar = alumnoActual.clasesParaRecuperar || 0;
        const planCompleto = limiteSemanal != null && clasesUsadasSemana >= limiteSemanal;
        if (planCompleto && clasesParaRecuperar <= 0) {
          const ok = await toast.confirm(
            `${alumnoActual.nombre} ${alumnoActual.apellido} no tiene clases para recuperar. ¿Le agregás 1 y la anotás igual?`,
            {
              title: 'Sin clases para recuperar',
              confirmText: 'Agregar 1 y anotar',
              cancelText: 'Cancelar',
            }
          );
          if (!ok) return;
          clasesParaRecuperar = 1;
          await storageHybrid.alumnos.update(alumnoSeleccionado, { clasesParaRecuperar: 1 });
          setAlumnos((prev) =>
            prev.map((a) => (a.id === alumnoSeleccionado ? { ...a, clasesParaRecuperar: 1 } : a))
          );
        }
        const usaCredito = clasesParaRecuperar > 0;
        const rec: Recuperacion = {
          id: Date.now().toString(),
          turnoId: turnoDestinoFijo?.id ?? '',
          alumnoId: alumnoSeleccionado,
          semana: semanaVista,
          usaCredito,
          createdAt: new Date().toISOString(),
        };
        if (turnosEnSlot.length === 0) {
          const nuevoTurno: Turno = {
            id: Date.now().toString(),
            diaSemana: turnoSeleccionado.diaSemana,
            hora: turnoSeleccionado.hora,
            titulo: '',
            profesorId: '',
            alumnoIds: [],
            cupo: CUPO_DEFAULT,
            createdAt: new Date().toISOString(),
          };
          await storageHybrid.turnos.add(nuevoTurno);
          rec.turnoId = nuevoTurno.id;
        }
        const guardada = await storageHybrid.recuperaciones.add(rec);
        if (!guardada && usaCredito) {
          // Modo local: con API el descuento lo hace el servidor junto con la anotación.
          await storageHybrid.alumnos.update(alumnoSeleccionado, {
            clasesParaRecuperar: Math.max(0, clasesParaRecuperar - 1),
          });
        }
        const desconto = guardada ? guardada.usaCredito : usaCredito;
        const saldoFinal = guardada ? guardada.clasesParaRecuperar : Math.max(0, clasesParaRecuperar - 1);
        toast.success(
          desconto
            ? `Anotada para recuperar. Se descontó 1 crédito, le quedan ${saldoFinal}.`
            : 'Anotada para recuperar. No tenía créditos, no se descontó nada.'
        );
      } else {
        if (turnosEnSlot.length > 0) {
          if (totalEnTurno >= cupo) {
            toast.warning('Esta clase ya tiene el cupo completo. Aumentá el cupo desde el ícono de editar (título/profesor) o desde «Editar cupo» abajo del calendario.');
            return;
          }
          const destino = turnoDestinoFijo;
          if (!destino) {
            toast.warning('Esta clase ya tiene el cupo completo.');
            return;
          }
          if (!destino.alumnoIds.includes(alumnoSeleccionado)) {
            await storageHybrid.turnos.update(destino.id, {
              alumnoIds: [...destino.alumnoIds, alumnoSeleccionado],
              semana: semanaVista,
              semanaDesde: semanaVista,
              aPrueba: !!alumnoActual.aPrueba,
            });
            await storageHybrid.inscripcionesTurno.add({
              id: Date.now().toString(),
              turnoId: destino.id,
              alumnoId: alumnoSeleccionado,
              semanaDesde: semanaVista,
              aPrueba: !!alumnoActual.aPrueba,
              createdAt: new Date().toISOString(),
            });
          }
        } else {
          const nuevoTurno: Turno = {
            id: Date.now().toString(),
            diaSemana: turnoSeleccionado.diaSemana,
            hora: turnoSeleccionado.hora,
            titulo: '',
            profesorId: '',
            alumnoIds: [alumnoSeleccionado],
            cupo: CUPO_DEFAULT,
            createdAt: new Date().toISOString(),
          };
          await storageHybrid.turnos.add({
            ...nuevoTurno,
            semana: semanaVista,
            semanaDesde: semanaVista,
            aPrueba: !!alumnoActual.aPrueba,
          });
          await storageHybrid.inscripcionesTurno.add({
            id: (Date.now() + 1).toString(),
            turnoId: nuevoTurno.id,
            alumnoId: alumnoSeleccionado,
            semanaDesde: semanaVista,
            aPrueba: !!alumnoActual.aPrueba,
            createdAt: new Date().toISOString(),
          });
        }
      }

      await loadTurnos();
      await loadAlumnos();
      await loadInscripciones();
      await loadRecuperaciones();
      handleCerrarModal();
    } catch (error) {
      console.error('Error guardando turno:', error);
      toast.error('Error al guardar el turno. Por favor intentá nuevamente.');
    }
  };

  const handleGuardarEdicionTurno = async () => {
    if (!turnoParaEditar) return;
    if (reemplazoForm.activo && !reemplazoForm.sinClase && !reemplazoForm.profesorId) {
      toast.warning('Elegí qué profe da la clase ese día, o desactivá el reemplazo.');
      return;
    }

    try {
      const cupo = parseCupo(cupoTurnoInput, formDataTurno.cupo);
      const yaEnDb = turnos.some((t) => t.id === turnoParaEditar.id);

      if (yaEnDb) {
        await storageHybrid.turnos.update(turnoParaEditar.id, {
          titulo: formDataTurno.titulo,
          profesorId: formDataTurno.profesorId,
          cupo,
          destacado: formDataTurno.destacado,
          bloquearRecuperar: formDataTurno.bloquearRecuperar,
        });
      } else {
        await storageHybrid.turnos.add({
          ...turnoParaEditar,
          titulo: formDataTurno.titulo,
          profesorId: formDataTurno.profesorId,
          cupo,
          destacado: formDataTurno.destacado,
          bloquearRecuperar: formDataTurno.bloquearRecuperar,
        });
      }

      if (useApi() && fechaEditarTurno) {
        const hora = turnoParaEditar.hora;
        const previo = reemplazosProfe[`${fechaEditarTurno}|${hora}`];
        const teniaReemplazo = !!previo && !previo.planificado;
        if (reemplazoForm.activo && reemplazoForm.sinClase) {
          await storageApi.horasProfes.setClase({ fecha: fechaEditarTurno, hora, sinClase: true, motivo: reemplazoForm.motivo });
        } else if (reemplazoForm.activo && reemplazoForm.profesorId) {
          await storageApi.horasProfes.setClase({
            fecha: fechaEditarTurno,
            hora,
            profesorId: reemplazoForm.profesorId,
            reemplazaProfesorId: reemplazoForm.reemplazaProfesorId || formDataTurno.profesorId || null,
            motivo: reemplazoForm.motivo,
          });
        } else if (teniaReemplazo) {
          await storageApi.horasProfes.setClase({ fecha: fechaEditarTurno, hora, restablecer: true });
        }
        await loadReemplazosProfe();
      }

      await loadTurnos();
      setShowModalEditarTurno(false);
      setTurnoParaEditar(null);
    } catch (error) {
      console.error('Error actualizando turno:', error);
      toast.error('Error al actualizar el turno. Por favor intentá nuevamente.');
    }
  };

  const handleEliminarAlumno = async (turnoId: string, alumnoId: string, recuperacionId?: string) => {
    try {
      if (recuperacionId) {
        const recuperacion = recuperaciones.find((r) => r.id === recuperacionId);
        await storageHybrid.recuperaciones.delete(recuperacionId);
        if (recuperacion?.usaCredito) {
          const alumno = alumnos.find((a) => a.id === alumnoId);
          if (alumno) {
            await storageHybrid.alumnos.update(alumnoId, {
              clasesParaRecuperar: (alumno.clasesParaRecuperar || 0) + 1,
            });
          }
        }
        await loadAlumnos();
        await loadRecuperaciones();
      } else {
        const turno = turnos.find(t => t.id === turnoId);
        if (!turno) return;
        const nuevosAlumnoIds = turno.alumnoIds.filter(id => id !== alumnoId);
        await storageHybrid.turnos.update(turnoId, { alumnoIds: nuevosAlumnoIds });
        await storageHybrid.inscripcionesTurno.deleteByTurnoYAlumno(turnoId, alumnoId);
        await loadTurnos();
        await loadInscripciones();
      }
      setShowPopupAlumno(null);
    } catch (error) {
      console.error('Error eliminando alumno del turno:', error);
      toast.error('Error al eliminar el alumno del turno. Por favor intentá nuevamente.');
    }
  };

  const handleMoverAlumno = async () => {
    if (!showPopupAlumno || !turnoDestino) return;
    if (showPopupAlumno.isRecuperacion) return; // No mover recuperaciones

    try {
      const alumnoIdMover = showPopupAlumno.alumno.id;
      const conservarPrueba = !!showPopupAlumno.aPrueba || !!alumnos.find((x) => x.id === alumnoIdMover)?.aPrueba;
      const turnoDestinoExistente = elegirTurnoConCupoEnSlot(turnoDestino.diaSemana, turnoDestino.hora);
      if (!turnoDestinoExistente && getTurnoRepresentativoDelSlot(turnoDestino.diaSemana, turnoDestino.hora)) {
        toast.warning('Esta clase ya tiene el cupo completo.');
        return;
      }

      // Eliminar del turno original
      await handleEliminarAlumno(showPopupAlumno.turnoId, alumnoIdMover);
      
      // Agregar al turno destino
      
      if (turnoDestinoExistente) {
        // Si el turno ya existe, agregar el alumno si no está
        if (!turnoDestinoExistente.alumnoIds.includes(alumnoIdMover)) {
          await storageHybrid.turnos.update(turnoDestinoExistente.id, {
            alumnoIds: [...turnoDestinoExistente.alumnoIds, alumnoIdMover],
            semana: semanaVista,
            semanaDesde: semanaVista,
            aPrueba: conservarPrueba,
          });
          await storageHybrid.inscripcionesTurno.add({
            id: Date.now().toString(),
            turnoId: turnoDestinoExistente.id,
            alumnoId: alumnoIdMover,
            semanaDesde: semanaVista,
            aPrueba: conservarPrueba,
            createdAt: new Date().toISOString(),
          });
        }
      } else {
        // Crear nuevo turno (sin copiar título ni profesor del turno original)
        const nuevoTurno: Turno = {
          id: Date.now().toString(),
          diaSemana: turnoDestino.diaSemana,
          hora: turnoDestino.hora,
          titulo: '',
          profesorId: '',
          alumnoIds: [alumnoIdMover],
          createdAt: new Date().toISOString(),
        };
        await storageHybrid.turnos.add({
          ...nuevoTurno,
          semana: semanaVista,
          semanaDesde: semanaVista,
          aPrueba: conservarPrueba,
        });
        await storageHybrid.inscripcionesTurno.add({
          id: (Date.now() + 1).toString(),
          turnoId: nuevoTurno.id,
          alumnoId: alumnoIdMover,
          semanaDesde: semanaVista,
          aPrueba: conservarPrueba,
          createdAt: new Date().toISOString(),
        });
      }

      await loadTurnos();
      await loadInscripciones();
      setShowPopupAlumno(null);
      setShowMoverAlumno(false);
      setTurnoDestino(null);
    } catch (error) {
      console.error('Error moviendo alumno:', error);
      toast.error('Error al mover el alumno. Por favor intentá nuevamente.');
    }
  };

  const handleLiberarClaseSemana = async () => {
    if (!showPopupAlumno || showPopupAlumno.isRecuperacion || showPopupAlumno.liberadaSemana) return;
    const ok = await toast.confirm(
      `¿Querés liberar el cupo semanal de ${showPopupAlumno.alumno.nombre} ${showPopupAlumno.alumno.apellido} en ${DIAS_SEMANA[showPopupAlumno.diaSemana]} ${showPopupAlumno.hora}?`,
      { title: 'Liberar cupo semanal', confirmText: 'Liberar', cancelText: 'Cancelar' }
    );
    if (!ok) return;
    try {
      setSavingLiberacionSemana(true);
      const liberacion = await storageHybrid.liberacionesSemana.add({
        id: `${Date.now()}`,
        turnoId: showPopupAlumno.turnoId,
        alumnoId: showPopupAlumno.alumno.id,
        semana: semanaVista,
        createdAt: new Date().toISOString(),
      });
      setLiberacionesSemana((prev) => {
        if (prev.some((item) => item.id === liberacion.id)) return prev;
        if (
          prev.some(
            (item) =>
              item.turnoId === liberacion.turnoId &&
              item.alumnoId === liberacion.alumnoId &&
              item.semana === liberacion.semana
          )
        ) {
          return prev;
        }
        return [...prev, liberacion];
      });
      setAlumnos((prev) =>
        prev.map((a) =>
          a.id === showPopupAlumno.alumno.id
            ? { ...a, clasesParaRecuperar: (a.clasesParaRecuperar || 0) + 1 }
            : a
        )
      );
      setAlumnosFiltrados((prev) =>
        prev.map((a) =>
          a.id === showPopupAlumno.alumno.id
            ? { ...a, clasesParaRecuperar: (a.clasesParaRecuperar || 0) + 1 }
            : a
        )
      );
      setShowPopupAlumno(null);
      toast.success('Se liberó el cupo de esa clase para esta semana.');
    } catch (error) {
      console.error('Error liberando clase semanal:', error);
      toast.error(error instanceof Error ? error.message : 'No se pudo liberar el cupo de esta semana.');
    } finally {
      setSavingLiberacionSemana(false);
    }
  };

  const handleCancelarLiberacionSemana = async () => {
    if (!showPopupAlumno || showPopupAlumno.isRecuperacion || !showPopupAlumno.liberadaSemana || !showPopupAlumno.liberacionId) return;
    const ok = await toast.confirm(
      `¿Querés cancelar la liberación semanal de ${showPopupAlumno.alumno.nombre} ${showPopupAlumno.alumno.apellido} para ${DIAS_SEMANA[showPopupAlumno.diaSemana]} ${showPopupAlumno.hora}?`,
      { title: 'Cancelar liberación', confirmText: 'Cancelar liberación', cancelText: 'Volver' }
    );
    if (!ok) return;
    try {
      setSavingLiberacionSemana(true);
      const liberacionId = showPopupAlumno.liberacionId;
      await storageHybrid.liberacionesSemana.delete(liberacionId);
      setLiberacionesSemana((prev) => prev.filter((item) => item.id !== liberacionId));
      setAlumnos((prev) =>
        prev.map((a) =>
          a.id === showPopupAlumno.alumno.id
            ? { ...a, clasesParaRecuperar: Math.max(0, (a.clasesParaRecuperar || 0) - 1) }
            : a
        )
      );
      setAlumnosFiltrados((prev) =>
        prev.map((a) =>
          a.id === showPopupAlumno.alumno.id
            ? { ...a, clasesParaRecuperar: Math.max(0, (a.clasesParaRecuperar || 0) - 1) }
            : a
        )
      );
      setShowPopupAlumno(null);
      toast.success('La liberación de esa semana se canceló.');
    } catch (error) {
      console.error('Error cancelando liberación semanal:', error);
      toast.error(error instanceof Error ? error.message : 'No se pudo cancelar la liberación semanal.');
    } finally {
      setSavingLiberacionSemana(false);
    }
  };

  const handleToggleDestacado = async (diaSemana: number, hora: string) => {
    const turno = getTurnoRepresentativoDelSlot(diaSemana, hora);
    try {
      if (turno) {
        await storageHybrid.turnos.update(turno.id, { destacado: !turno.destacado });
      } else {
        const nuevoTurno: Turno = {
          id: Date.now().toString(),
          diaSemana,
          hora,
          titulo: '',
          profesorId: '',
          alumnoIds: [],
          cupo: CUPO_DEFAULT,
          destacado: true,
          createdAt: new Date().toISOString(),
        };
        await storageHybrid.turnos.add(nuevoTurno);
      }
      await loadTurnos();
    } catch (error) {
      console.error('Error al destacar:', error);
      toast.error('Error al marcar el horario. Reintentá.');
    }
  };

  const handleAbrirPopupAlumno = (e: React.MouseEvent, item: AlumnoEnTurno, turno: Turno, diaSemana: number, hora: string) => {
    e.stopPropagation();
    setShowPopupAlumno({
      alumno: item.alumno,
      turnoId: item.sourceTurnoId ?? turno.id,
      diaSemana,
      hora,
      isRecuperacion: item.isRecuperacion,
      liberadaSemana: item.liberadaSemana,
      liberacionId: item.liberacionId,
      recuperacionId: item.recuperacionId,
      aPrueba: item.aPrueba,
      position: { x: e.clientX, y: e.clientY },
    });
    setShowMoverAlumno(false);
    setTurnoDestino(null);
  };

  // Cerrar popup al hacer click fuera (no si el clic es en otro modal del calendario)
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (target.closest?.('[data-calendario-dialog]')) return;
      if (popupRef.current && !popupRef.current.contains(target)) {
        setShowPopupAlumno(null);
        setShowMoverAlumno(false);
      }
    };

    if (showPopupAlumno) {
      document.addEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [showPopupAlumno]);

  const getAsistenciaSemana = (turnoId: string, alumnoId: string): Asistencia | undefined => {
    return asistencias.find(
      (a) => a.turnoId === turnoId && a.alumnoId === alumnoId && canonicalizarSemana(a.semana) === canonicalizarSemana(semanaVista)
    );
  };

  const getEstadoAsistencia = (turnoId: string, alumnoId: string): 'asistio' | 'no_asistio' | null => {
    return getAsistenciaSemana(turnoId, alumnoId)?.estado || null;
  };

  const handleMarcarAsistencia = async (turnoId: string, alumnoId: string, estado: 'asistio' | 'no_asistio') => {
    const asistenciaExistente = getAsistenciaSemana(turnoId, alumnoId);
    const siguienteEstado = asistenciaExistente
      ? (asistenciaExistente.estado === estado ? null : estado)
      : estado;
    const alumno = alumnos.find((a) => a.id === alumnoId);
    const eraNoAsistio = asistenciaExistente?.estado === 'no_asistio';
    const seraNoAsistio = siguienteEstado === 'no_asistio';
    const teniaCreditoOtorgado = asistenciaExistente?.creditoOtorgado === true;

    if (asistenciaExistente) {
      if (asistenciaExistente.estado === estado) {
        await storageHybrid.asistencias.update(asistenciaExistente.id, {
          estado: null,
          creditoOtorgado: false,
        });
      } else {
        await storageHybrid.asistencias.update(asistenciaExistente.id, {
          estado,
          creditoOtorgado: false,
        });
      }
    } else {
      const nuevaAsistencia: Asistencia = {
        id: Date.now().toString(),
        turnoId,
        alumnoId,
        estado,
        creditoOtorgado: false,
        semana: semanaVista,
        createdAt: new Date().toISOString(),
      };
      await storageHybrid.asistencias.add(nuevaAsistencia);
    }

    if (alumno && eraNoAsistio && !seraNoAsistio && teniaCreditoOtorgado) {
      await storageHybrid.alumnos.update(alumnoId, {
        clasesParaRecuperar: Math.max(0, (alumno.clasesParaRecuperar || 0) - 1),
      });
      await loadAlumnos();
    }

    // La recuperación se mantiene para el historial de esa semana (no se elimina al confirmar asistencia)
    await loadAsistencias();
  };

  const handleToggleCreditoInasistencia = async (turnoId: string, alumnoId: string) => {
    const asistencia = getAsistenciaSemana(turnoId, alumnoId);
    const alumno = alumnos.find((a) => a.id === alumnoId);

    if (!asistencia || asistencia.estado !== 'no_asistio') {
      toast.warning('Primero marcá la inasistencia para poder dar un crédito.');
      return;
    }
    if (!alumno) {
      toast.warning('No se encontró el alumno seleccionado.');
      return;
    }

    const otorgarCredito = asistencia.creditoOtorgado !== true;
    const ok = await toast.confirm(
      otorgarCredito
        ? `¿Querés darle un crédito a ${alumno.nombre} ${alumno.apellido} por esta inasistencia?`
        : `¿Querés quitar el crédito otorgado a ${alumno.nombre} ${alumno.apellido}?`,
      {
        title: otorgarCredito ? 'Dar crédito' : 'Quitar crédito',
        confirmText: otorgarCredito ? 'Dar crédito' : 'Quitar crédito',
      }
    );
    if (!ok) return;

    await storageHybrid.asistencias.update(asistencia.id, { creditoOtorgado: otorgarCredito });
    await storageHybrid.alumnos.update(alumnoId, {
      clasesParaRecuperar: Math.max(0, (alumno.clasesParaRecuperar || 0) + (otorgarCredito ? 1 : -1)),
    });
    await loadAsistencias();
    await loadAlumnos();
    toast.success(otorgarCredito ? 'Crédito otorgado.' : 'Crédito quitado.');
  };

  const handleSaveHorarios = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!useApi()) {
      setHorariosError('En modo local no se pueden guardar horarios.');
      return;
    }
    setHorariosError('');
    setHorariosSaved(false);
    setHorariosSaving(true);
    try {
      const horariosNoDisponiblesNormalizados = normalizarHorariosNoDisponibles(
        horariosNoDisponiblesPorDia,
        todasLasHorasModal
      );
      await storageApi.sucursal.updateHorarios({
        horaInicioManana,
        horaFinManana,
        horaInicioTarde,
        horaFinTarde,
        horariosNoDisponiblesPorDia: horariosNoDisponiblesNormalizados,
      });
      const h = await storageApi.sucursal.getHorarios();
      setHorariosManana(h.manana?.length ? h.manana : horariosManana_DEFAULT);
      setHorariosTarde(h.tarde?.length ? h.tarde : horariosTarde_DEFAULT);
      setHorariosNoDisponiblesPorDia(normalizarHorariosNoDisponibles(h.horariosNoDisponiblesPorDia, [...(h.manana || []), ...(h.tarde || [])]));
      setHorariosSaved(true);
      setTimeout(() => setHorariosSaved(false), 3000);
    } catch (err) {
      setHorariosError(err instanceof Error ? err.message : 'Error al guardar');
    } finally {
      setHorariosSaving(false);
    }
  };

  const handleAumentarCupo = async () => {
    if (turnos.length === 0) {
      toast.warning('No hay turnos para actualizar.');
      setShowModalAumentarCupo(false);
      return;
    }
    const valor = parseCupo(cupoGlobalInput, cupoGlobal);
    setGuardandoCupoGlobal(true);
    try {
      for (const t of turnos) {
        await storageHybrid.turnos.update(t.id, { cupo: valor });
      }
      setShowModalAumentarCupo(false);
      await loadTurnos();
      toast.success(`Cupo de todas las clases actualizado a ${valor}.`);
    } catch (e) {
      console.error(e);
      toast.error('Error al actualizar el cupo. Reintentá.');
    } finally {
      setGuardandoCupoGlobal(false);
    }
  };

  const calcularEstadisticas = (alumnoId: string): EstadisticasAsistencia => {
    const turnosDelAlumno = turnos.filter(t => t.alumnoIds.includes(alumnoId));
    const totalClases = turnosDelAlumno.length;
    
    let clasesAsistidas = 0;
    let clasesNoAsistidas = 0;

    turnosDelAlumno.forEach(turno => {
      const asistencia = asistencias.find(
        a => a.turnoId === turno.id && a.alumnoId === alumnoId && canonicalizarSemana(a.semana) === canonicalizarSemana(semanaVista)
      );
      if (asistencia?.estado === 'asistio') {
        clasesAsistidas++;
      } else if (asistencia?.estado === 'no_asistio') {
        clasesNoAsistidas++;
      }
    });

    return {
      alumnoId,
      totalClases,
      clasesAsistidas,
      clasesNoAsistidas,
    };
  };

  const getDiaSemanaFromFecha = (fechaIso: string) => {
    const day = new Date(`${fechaIso}T12:00:00`).getDay();
    return day === 0 ? 6 : day - 1;
  };

  const getAlumnosDelTurnoEnSemana = (
    turno: Turno | undefined,
    semana: string,
    recuperacionesSemana: Recuperacion[],
    liberacionesDeSemana: LiberacionSemana[] = liberacionesSemana
  ): AlumnoEnTurno[] => {
    if (!turno) return [];
    const regulares: AlumnoEnTurno[] = turno.alumnoIds
      .filter((id) => {
        const ins = inscripciones.find((i) => i.turnoId === turno.id && i.alumnoId === id);
        return semanaDesdeAplica(ins?.semanaDesde, semana);
      })
      .map((id) => alumnos.find((a) => a.id === id))
      .filter((a): a is Alumno => a !== undefined)
      .map((alumno) => {
        const ins = inscripciones.find((i) => i.turnoId === turno.id && i.alumnoId === alumno.id);
        return {
          alumno,
          isRecuperacion: false,
          liberadaSemana: liberacionesDeSemana.some(
            (item) => item.turnoId === turno.id && item.alumnoId === alumno.id && canonicalizarSemana(item.semana) === canonicalizarSemana(semana)
          ),
          aPrueba: !!ins?.aPrueba || !!alumno.aPrueba,
        };
      });
    const recs: AlumnoEnTurno[] = recuperacionesSemana
      .filter((r) => r.turnoId === turno.id && canonicalizarSemana(r.semana) === canonicalizarSemana(semana))
      .map((r) => {
        const alumno = alumnos.find((item) => item.id === r.alumnoId);
        return alumno ? { alumno, isRecuperacion: true, recuperacionId: r.id, usaCredito: r.usaCredito } : null;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
    return [...regulares, ...recs];
  };

  const abrirModalReporte = () => {
    setReporteDesde(getFechaFromSemanaYDia(semanaVista, 0));
    setReporteHasta(getFechaFromSemanaYDia(semanaVista, 5));
    setReportePreview(null);
    setShowModalReporte(true);
  };

  const generarVistaPreviaReporte = async () => {
    if (!reporteDesde || !reporteHasta) {
      toast.warning('Elegí ambas fechas para generar el reporte.');
      return;
    }
    if (reporteDesde > reporteHasta) {
      toast.warning('La fecha desde no puede ser mayor que la fecha hasta.');
      return;
    }

    try {
      setGenerandoVistaReporte(true);
      const fechas = getFechasEntre(reporteDesde, reporteHasta).filter((fecha) => diasSemana.includes(getDiaSemanaFromFecha(fecha)));
      const semanas = Array.from(
        new Set(fechas.map((fecha) => getSemanaFromDate(new Date(`${fecha}T12:00:00`))))
      );
      const recuperacionesPorSemanaEntries = await Promise.all(
        semanas.map(async (semana) => {
          try {
            const data = await storageHybrid.recuperaciones.getBySemana(semana);
            return [semana, data] as const;
          } catch {
            return [semana, []] as const;
          }
        })
      );
      const recuperacionesPorSemana = Object.fromEntries(recuperacionesPorSemanaEntries) as Record<string, Recuperacion[]>;
      const liberacionesPorSemanaEntries = await Promise.all(
        semanas.map(async (semana) => {
          try {
            const data = await storageHybrid.liberacionesSemana.getBySemana(semana);
            return [semana, data] as const;
          } catch {
            return [semana, []] as const;
          }
        })
      );
      const liberacionesPorSemana = Object.fromEntries(liberacionesPorSemanaEntries) as Record<string, LiberacionSemana[]>;

      const dias = fechas
        .map((fecha) => {
          const diaSemana = getDiaSemanaFromFecha(fecha);
          const semana = getSemanaFromDate(new Date(`${fecha}T12:00:00`));
          const turnosDia = turnos
            .filter((turno) => turno.diaSemana === diaSemana)
            .sort((a, b) => a.hora.localeCompare(b.hora));
          const turnosReporte = turnosDia.map((turno) => {
            const alumnosTurno = getAlumnosDelTurnoEnSemana(
              turno,
              semana,
              recuperacionesPorSemana[semana] || [],
              liberacionesPorSemana[semana] || []
            );
            const recuperacionesTurno = alumnosTurno.filter((item) => item.isRecuperacion).length;
            const fijasTurno = alumnosTurno.filter((item) => !item.isRecuperacion && !item.liberadaSemana).length;
            const cupo = turno.cupo ?? CUPO_DEFAULT;
            const ocupacionTurno = contarOcupacionTurno(alumnosTurno);
            const libres = Math.max(0, cupo - ocupacionTurno);
            const profesor = turno.profesorId
              ? profesores.find((item) => item.id === turno.profesorId)
              : null;
            return {
              id: `${fecha}-${turno.id}`,
              fecha,
              diaSemana,
              diaLabel: DIAS_SEMANA[diaSemana],
              hora: turno.hora,
              titulo: turno.titulo?.trim() || 'Clase',
              profesor: profesor ? `${profesor.nombre} ${profesor.apellido}` : 'Sin profesor',
              cupo,
              ocupacion: ocupacionTurno,
              fijas: fijasTurno,
              recuperaciones: recuperacionesTurno,
              libres,
              llena: ocupacionTurno >= cupo,
            };
          });
          return {
            fecha,
            titulo: `${DIAS_SEMANA[diaSemana]} ${formatDate(fecha)}`,
            turnos: turnosReporte,
          };
        })
        .filter((dia) => dia.turnos.length > 0);

      const turnosReporte = dias.flatMap((dia) => dia.turnos);
      setReportePreview({
        desde: reporteDesde,
        hasta: reporteHasta,
        totalClases: turnosReporte.length,
        totalFijas: turnosReporte.reduce((acc, item) => acc + item.fijas, 0),
        totalRecuperaciones: turnosReporte.reduce((acc, item) => acc + item.recuperaciones, 0),
        totalLlenas: turnosReporte.filter((item) => item.llena).length,
        totalLibres: turnosReporte.reduce((acc, item) => acc + item.libres, 0),
        dias,
      });
    } catch (error) {
      console.error('Error generando vista previa del reporte:', error);
      toast.error('No se pudo generar la vista previa.');
    } finally {
      setGenerandoVistaReporte(false);
    }
  };

  const crearDocumentoReporte = async (reporte: ReporteVistaPrevia) => {
    const { jsPDF } = await import('jspdf');
    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const marginX = 14;
    const pageHeight = doc.internal.pageSize.getHeight();
    const maxWidth = doc.internal.pageSize.getWidth() - marginX * 2;
    let y = 16;

    const addLine = (
      text: string,
      opts?: { bold?: boolean; size?: number; gapBefore?: number; color?: [number, number, number] }
    ) => {
      if (opts?.gapBefore) y += opts.gapBefore;
      doc.setFont('helvetica', opts?.bold ? 'bold' : 'normal');
      doc.setFontSize(opts?.size || 11);
      doc.setTextColor(...(opts?.color || [31, 41, 55]));
      const lines = doc.splitTextToSize(text, maxWidth);
      const blockHeight = lines.length * ((opts?.size || 11) * 0.38 + 1.5);
      if (y + blockHeight > pageHeight - 12) {
        doc.addPage();
        y = 16;
      }
      doc.text(lines, marginX, y);
      y += blockHeight;
      doc.setTextColor(31, 41, 55);
    };

    addLine('Reporte de clases', { bold: true, size: 18 });
    addLine(`${formatDate(reporte.desde)} al ${formatDate(reporte.hasta)}`, { size: 11 });
    addLine(
      `Clases: ${reporte.totalClases} | Fijas: ${reporte.totalFijas} | Recuperaciones: ${reporte.totalRecuperaciones}`,
      { gapBefore: 4 }
    );
    addLine(`Lugares libres: ${reporte.totalLibres} | Llenas: ${reporte.totalLlenas}`);

    reporte.dias.forEach((dia) => {
      addLine(dia.titulo, { bold: true, size: 13, gapBefore: 5 });
      dia.turnos.forEach((turno) => {
        addLine(
          `${turno.hora} - ${turno.titulo} | ${turno.ocupacion}/${turno.cupo} | Fijas ${turno.fijas} | Rec ${turno.recuperaciones} | Libres ${turno.libres}`,
          { size: 10, color: turno.llena ? [220, 38, 38] : [31, 41, 55] }
        );
        addLine(`Prof: ${turno.profesor}`, { size: 9 });
      });
    });

    return doc;
  };

  const descargarReportePDF = async () => {
    if (!reportePreview) {
      toast.warning('Primero generá la vista previa del reporte.');
      return;
    }
    try {
      setExportandoPdf(true);
      const doc = await crearDocumentoReporte(reportePreview);
      doc.save(`reporte-clases-${reportePreview.desde}-${reportePreview.hasta}.pdf`);
      toast.success('PDF generado.');
    } catch (error) {
      console.error('Error exportando PDF:', error);
      toast.error('No se pudo generar el PDF.');
    } finally {
      setExportandoPdf(false);
    }
  };

  const generarTextoReporteCompartible = (reporte: ReporteVistaPrevia) => {
    const lineas = [
      `Reporte ${formatDate(reporte.desde)} al ${formatDate(reporte.hasta)}`,
      `Clases: ${reporte.totalClases} | Fijas: ${reporte.totalFijas} | Rec: ${reporte.totalRecuperaciones} | Libres: ${reporte.totalLibres} | Llenas: ${reporte.totalLlenas}`,
      ...reporte.dias.map((dia) => {
        const detalle = dia.turnos
          .map((turno) => `${turno.hora} ${turno.titulo}${turno.llena ? ' [LLENA]' : ` (${turno.libres} libres)`}`)
          .join(' | ');
        return `${dia.titulo}: ${detalle}`;
      }),
    ];
    return lineas.join('\n');
  };

  const compartirReportePorWhatsApp = () => {
    if (!reportePreview) {
      toast.warning('Primero generá la vista previa del reporte.');
      return;
    }
    window.open(`https://wa.me/?text=${encodeURIComponent(generarTextoReporteCompartible(reportePreview))}`, '_blank');
  };

  const compartirReportePorGmail = () => {
    if (!reportePreview) {
      toast.warning('Primero generá la vista previa del reporte.');
      return;
    }
    const subject = `Reporte de clases ${formatDate(reportePreview.desde)} al ${formatDate(reportePreview.hasta)}`;
    const body = generarTextoReporteCompartible(reportePreview);
    window.location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  };

  const compartirReportePDF = async () => {
    if (!reportePreview) {
      toast.warning('Primero generá la vista previa del reporte.');
      return;
    }
    if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
      toast.warning('En este dispositivo no se puede compartir el PDF directo. Descargalo y envialo por WhatsApp o Gmail.');
      return;
    }
    try {
      setExportandoPdf(true);
      const doc = await crearDocumentoReporte(reportePreview);
      const blob = doc.output('blob');
      const file = new File([blob], `reporte-clases-${reportePreview.desde}-${reportePreview.hasta}.pdf`, {
        type: 'application/pdf',
      });
      if (typeof navigator.canShare === 'function' && !navigator.canShare({ files: [file] })) {
        toast.warning('Tu navegador no permite adjuntar el PDF directo. Descargalo y compartilo manualmente.');
        return;
      }
      await navigator.share({
        title: `Reporte ${formatDate(reportePreview.desde)} al ${formatDate(reportePreview.hasta)}`,
        text: 'Reporte de clases en PDF',
        files: [file],
      });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        console.error('Error compartiendo PDF:', error);
        toast.error('No se pudo compartir el PDF.');
      }
    } finally {
      setExportandoPdf(false);
    }
  };

  const renderAlumnoEnTurno = (item: AlumnoEnTurno, turno: Turno | undefined, diaSemana: number, hora: string) => {
    if (!turno) return null;
    const { alumno, isRecuperacion, liberadaSemana, aPrueba } = item;
    const turnoRefId = item.sourceTurnoId ?? turno.id;
    const fechaDia = getFechaFromSemanaYDia(semanaVista, diaSemana);
    const esCumple = esCumpleanosEnFecha(alumno.fechaNacimiento, fechaDia);

    const estadoAsistencia = getEstadoAsistencia(turnoRefId, alumno.id);
    const avisos = avisosFicha(alumno.fichaSalud);
    const avisoTitle = avisos.map((a) => a.texto).join(' · ');
    const tieneFecha = alumno.fechaVencimientoCuota && alumno.fechaVencimientoCuota.trim() !== '';
    const vencido = tieneFecha && isCuotaVencida(alumno.fechaVencimientoCuota);
    const porVencer = tieneFecha && !vencido && (isCuotaVenceHoy(alumno.fechaVencimientoCuota) || isCuotaPorVencer(alumno.fechaVencimientoCuota, 3));
    // Recuperación: amarillo; liberó: slate; a prueba: violeta; luego cuota
    let bgColor = 'bg-primary-100 text-primary-900';
    if (isRecuperacion) bgColor = 'bg-amber-200 text-amber-900 border-l-4 border-amber-500';
    else if (liberadaSemana) bgColor = 'bg-slate-200 text-slate-800 border-l-4 border-slate-500';
    else if (aPrueba) bgColor = 'bg-violet-200 text-violet-900 border-l-4 border-violet-600';
    else if (vencido) bgColor = 'bg-red-200 text-red-900 border-l-4 border-red-600';
    else if (porVencer) bgColor = 'bg-amber-100 text-amber-900 border-l-4 border-amber-500';
    
    return (
      <div
        key={isRecuperacion ? `rec-${item.recuperacionId}` : `${turnoRefId}-${alumno.id}`}
        className={`${bgColor} px-2 py-1 rounded text-xs flex items-center gap-1 group/item hover:opacity-90 transition-colors cursor-pointer`}
        onClick={(e) => handleAbrirPopupAlumno(e, item, turno, diaSemana, hora)}
      >
        {avisos.length > 0 && (
          <HeartPulse className="w-3.5 h-3.5 flex-shrink-0 text-rose-700" aria-label="Ficha con aviso" />
        )}
        {esCumple && <Cake className="w-3.5 h-3.5 flex-shrink-0 text-pink-600" aria-label="Cumpleaños" />}
        {isRecuperacion && <RefreshCw className="w-3.5 h-3.5 flex-shrink-0 text-amber-700" aria-label="Recuperación" />}
        {!isRecuperacion && aPrueba && (
          <Sparkles className="w-3.5 h-3.5 flex-shrink-0 text-violet-700" aria-label="A prueba" />
        )}
        <span
          className="truncate flex-1"
          title={`${alumno.nombre} ${alumno.apellido}${avisoTitle ? ` — Ficha: ${avisoTitle}` : ''}${esCumple ? ' 🎂 Cumpleaños' : ''}${isRecuperacion ? ' (recuperación)' : liberadaSemana ? ' (liberó esta semana)' : aPrueba ? ' (a prueba)' : ''}${tieneFecha ? ` — Vence: ${formatDate(alumno.fechaVencimientoCuota)}` : ' — Sin fecha de vencimiento'}`}
        >
          {alumno.nombre} {alumno.apellido}
        </span>
        {liberadaSemana && !isRecuperacion && (
          <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-700">Lib.</span>
        )}
        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleMarcarAsistencia(turnoRefId, alumno.id, 'asistio');
            }}
            className={`min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1.5 sm:p-0.5 rounded transition-colors flex items-center justify-center touch-manipulation ${
              estadoAsistencia === 'asistio'
                ? 'bg-green-600 text-white'
                : 'bg-gray-200 text-gray-600 hover:bg-green-300 active:bg-green-400'
            }`}
            title="Marcar como asistió"
          >
            <Check className="w-5 h-5 sm:w-4 sm:h-4" />
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleMarcarAsistencia(turnoRefId, alumno.id, 'no_asistio');
            }}
            className={`min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1.5 sm:p-0.5 rounded transition-colors flex items-center justify-center touch-manipulation ${
              estadoAsistencia === 'no_asistio'
                ? 'bg-red-600 text-white'
                : 'bg-gray-200 text-gray-600 hover:bg-red-300 active:bg-red-400'
            }`}
            title="Marcar como no asistió"
          >
            <XCircle className="w-5 h-5 sm:w-4 sm:h-4" />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="pb-6">
      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-4 mb-4 sm:mb-8">
        <div className="flex flex-col gap-2">
          <div className="page-title-wrap">
            <span className="page-title-accent" aria-hidden />
            <h1 className="page-title">Calendario de Turnos</h1>
          </div>
          {planificacionHabilitada && (
            <p className="text-sm text-gray-600 max-w-xl">
              Podés guardar una <strong className="font-medium">nota de planificación</strong> por día (botón Nota en cada
              columna o en la vista móvil).
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setSemanaVista(canonicalizarSemana(getSemanaAnterior(semanaVista)))}
              className="p-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 touch-manipulation"
              title="Semana anterior"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
            <span className="text-sm font-medium text-gray-700 min-w-[200px] text-center">
              {getRangoSemana(semanaVista)}
            </span>
            <button
              type="button"
              onClick={() => setSemanaVista(canonicalizarSemana(getSemanaSiguiente(semanaVista)))}
              className="p-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 touch-manipulation"
              title="Semana siguiente"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
            {canonicalizarSemana(semanaVista) !== getSemanaActual() && (
              <button
                type="button"
                onClick={() => setSemanaVista(canonicalizarSemana(getSemanaActual()))}
                className="text-xs text-primary-600 hover:underline"
              >
                Hoy
              </button>
            )}
            <label className="flex items-center gap-2 text-sm text-gray-600">
              <Search className="w-4 h-4 text-gray-500" />
              <input
                type="date"
                value={getFechaFromSemanaYDia(semanaVista, 0)}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val) {
                    const [y, m, d] = val.split('-').map(Number);
                    setSemanaVista(canonicalizarSemana(getSemanaFromDate(new Date(y, (m ?? 1) - 1, d ?? 1))));
                  }
                }}
                className="input-field py-1.5 px-2 text-sm w-[140px]"
                title="Ir a fecha"
              />
            </label>
          </div>
          <p className="text-sm font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2 w-fit">
            {cuposTotalesSemana > 0 ? (
              <>
                <span className="tabular-nums">
                  {cuposLibresSemana}/{cuposTotalesSemana}
                </span>{' '}
                cupos libres en la semana
              </>
            ) : (
              'Sin turnos con cupo en esta semana'
            )}
            <span className="block text-xs font-normal text-emerald-700/90 mt-0.5">
              Por turnos fijos (liberados no ocupan · sin recuperaciones)
            </span>
          </p>
          {cumpleanosHoy.length > 0 && (
            <p className="text-sm font-semibold text-pink-800 bg-pink-50 border border-pink-200 rounded-lg px-3 py-2 w-fit flex items-start gap-2">
              <Cake className="w-4 h-4 mt-0.5 flex-shrink-0 text-pink-600" aria-hidden />
              <span>
                Hoy cumplen:{' '}
                {cumpleanosHoy.map((a) => `${a.nombre} ${a.apellido}`).join(', ')}
                <span className="block text-xs font-normal text-pink-700/90 mt-0.5">
                  Recordatorio · también aparecen con 🎂 en sus clases del día
                </span>
              </span>
            </p>
          )}
        </div>
        <div className="flex flex-col sm:flex-row gap-3">
          <button
            type="button"
            onClick={abrirModalCompartirDisponibles}
            className="btn-secondary flex items-center justify-center gap-2 w-full sm:w-auto min-h-[44px]"
            title="Compartir turnos disponibles por WhatsApp"
          >
            <MessageCircle className="w-4 h-4" />
            Compartir disponibles
          </button>
          <button
            type="button"
            onClick={() => setShowModalHorarios(true)}
            className="btn-secondary flex items-center justify-center gap-2 w-full sm:w-auto min-h-[44px]"
            title="Configurar horarios de clase"
          >
            <Settings className="w-4 h-4" />
            Horarios
          </button>
          <details className="bg-blue-50 rounded-lg border border-blue-200 overflow-hidden sm:block">
            <summary className="p-3 sm:p-4 text-sm text-blue-800 font-medium cursor-pointer touch-manipulation list-none flex items-center gap-2">
              <span className="text-blue-600">💡</span> Ayuda
            </summary>
            <p className="px-4 pb-4 pt-0 text-sm text-blue-800 sm:pt-0">
              Los turnos se repiten cada semana. Usá ✓ para asistencia (verde) o ✗ para inasistencia (rojo).
              El corazón al lado del nombre es alguien con dolor, medicación o algo para cuidar en la ficha. Tocá el nombre para leerlo.
            </p>
          </details>
        </div>
      </div>

      {/* Vista móvil: por día y horario (lista vertical) */}
      {isMobile ? (
        <div>
          {/* Selector: día y horario (filtrar, sin scroll automático) */}
          <div className="sticky top-16 z-30 bg-white/95 backdrop-blur border border-gray-200 rounded-xl shadow-sm p-3 mb-4 -mx-1">
            <p className="text-xs font-medium text-gray-500 mb-2">Ver día</p>
            <div className="flex flex-wrap gap-1.5 mb-3">
              <button
                type="button"
                onClick={() => setSelectedDiaMobile(null)}
                className={`px-3 py-2 rounded-lg text-sm font-medium touch-manipulation ${selectedDiaMobile === null ? 'bg-primary-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
              >
                Todos
              </button>
              {diasSemana.map((diaIndex) => (
                <button
                  key={diaIndex}
                  type="button"
                  onClick={() => setSelectedDiaMobile(diaIndex)}
                  className={`px-3 py-2 rounded-lg text-sm font-medium touch-manipulation ${selectedDiaMobile === diaIndex ? 'bg-primary-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
                >
                  {['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'][diaIndex]}
                </button>
              ))}
            </div>
            {planificacionHabilitada && (
              <div className="mt-3 pt-3 border-t border-gray-100">
                <p className="text-xs font-medium text-gray-500 mb-2">Nota de planificación (por día)</p>
                <div className="flex flex-wrap gap-1.5">
                  {diasSemana.map((diaIndex) => {
                    const f = getFechaFromSemanaYDia(semanaVista, diaIndex);
                    const mark = !!notasPlanifPorFecha[f]?.trim();
                    return (
                      <button
                        key={f}
                        type="button"
                        onClick={() => abrirModalNotaPlanif(f)}
                        className={`inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium touch-manipulation ${
                          mark ? 'bg-amber-100 text-amber-900 border border-amber-300' : 'bg-gray-100 text-gray-700 border border-gray-200'
                        }`}
                      >
                        <StickyNote className="w-3.5 h-3.5" />
                        {['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'][diaIndex]}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <p className="text-xs font-medium text-gray-500 mb-2">Ver horario</p>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedBloqueMobile('todos')}
                className={`px-3 py-2 rounded-lg text-sm font-medium touch-manipulation ${selectedBloqueMobile === 'todos' ? 'bg-primary-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
              >
                Todos
              </button>
              <button
                type="button"
                onClick={() => setSelectedBloqueMobile('manana')}
                className={`px-3 py-2 rounded-lg text-sm font-medium touch-manipulation ${selectedBloqueMobile === 'manana' ? 'bg-amber-500 text-white' : 'bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100'}`}
              >
                Mañana ({labelMananaShort})
              </button>
              <button
                type="button"
                onClick={() => setSelectedBloqueMobile('tarde')}
                className={`px-3 py-2 rounded-lg text-sm font-medium touch-manipulation ${selectedBloqueMobile === 'tarde' ? 'bg-blue-600 text-white' : 'bg-blue-50 text-blue-800 border border-blue-200 hover:bg-blue-100'}`}
              >
                Tarde ({labelTardeShort})
              </button>
            </div>
          </div>

          <div className="space-y-6">
          {(selectedDiaMobile !== null ? [selectedDiaMobile] : diasSemana).map((diaIndex) => {
            const fechaDiaMovil = getFechaFromSemanaYDia(semanaVista, diaIndex);
            const cierreDiaMovil = cierresPorFecha[fechaDiaMovil];
            return (
            <div key={diaIndex} className={`card ${cierreDiaMovil?.cerrarTodo ? '!bg-slate-200 border-slate-300' : ''}`}>
              <div className="relative border-b border-primary-200 pb-2 mb-4 pr-11">
                <h2 className={`text-lg font-bold flex items-center gap-2 flex-wrap ${cierreDiaMovil?.cerrarTodo ? 'text-slate-500' : 'text-primary-700'}`}>
                  <span className={cierreDiaMovil?.cerrarTodo ? 'line-through' : ''}>{DIAS_SEMANA[diaIndex]}</span>{' '}
                  <span className="text-sm font-normal text-gray-500">{formatDate(fechaDiaMovil)}</span>
                  {cierreDiaMovil && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold uppercase ${
                        cierreDiaMovil.cerrarTodo ? 'bg-slate-700 text-white' : 'bg-amber-200 text-amber-900'
                      }`}
                    >
                      <Lock className="w-3.5 h-3.5" />
                      {cierreDiaMovil.cerrarTodo ? 'Día cerrado' : 'Horarios reducidos'}
                    </span>
                  )}
                  {diaTieneCumple(diaIndex) && (
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-pink-700 bg-pink-100 px-2 py-0.5 rounded-full">
                      <Cake className="w-3.5 h-3.5" aria-hidden />
                      Cumple
                    </span>
                  )}
                </h2>
                {useApi() && (
                  <div className="absolute top-0 right-0 z-20" data-cierre-menu-root="1" data-cierre-fecha={fechaDiaMovil}>
                    <button
                      type="button"
                      disabled={guardandoCierreCal}
                      onClick={() => setCierreMenuFecha((prev) => (prev === fechaDiaMovil ? null : fechaDiaMovil))}
                      className="p-2 rounded-lg text-gray-600 hover:bg-gray-100 touch-manipulation disabled:opacity-40"
                      title="Opciones del día"
                      aria-label="Opciones del día"
                    >
                      <MoreVertical className="w-5 h-5" />
                    </button>
                    {cierreMenuFecha === fechaDiaMovil && (
                      <div className="absolute right-0 top-full z-40 mt-1 min-w-[200px] rounded-lg border border-gray-200 bg-white py-1 text-sm shadow-lg">
                        <button
                          type="button"
                          className="block w-full px-3 py-2 text-left hover:bg-gray-50"
                          onClick={() => void confirmarCerrarDiaCompleto(fechaDiaMovil)}
                        >
                          Cerrar día entero…
                        </button>
                        <button
                          type="button"
                          className="block w-full px-3 py-2 text-left hover:bg-gray-50"
                          onClick={() => abrirModalReducirHorarios(fechaDiaMovil)}
                        >
                          Reducir horarios…
                        </button>
                        {cierresPorFecha[fechaDiaMovil] && (
                          <button
                            type="button"
                            className="block w-full px-3 py-2 text-left text-amber-800 hover:bg-amber-50"
                            onClick={() => void quitarCierreExcepcional(fechaDiaMovil)}
                          >
                            Quitar cierre
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
              <div className="space-y-5">
                {(selectedBloqueMobile === 'todos' || selectedBloqueMobile === 'manana') && (
                <div>
                  <h3 className="text-sm font-semibold text-gray-600 mb-2">Mañana ({labelManana})</h3>
                  <div className="space-y-3">
                    {horariosManana.map((hora) => {
                      const turno = getTurnoRepresentativoDelSlot(diaIndex, hora);
                      const alumnosTurno = getAlumnosDelSlot(diaIndex, hora);
                      const cupo = cupoDelSlot(diaIndex, hora);
                      const ocupacionTurno = contarOcupacionTurno(alumnosTurno);
                      const lleno = ocupacionTurno >= cupo;
                      const destacado = turno?.destacado ?? false;
                      const bloquearRecuperar = !!turno?.bloquearRecuperar;
                      const horarioDisponible = isCeldaOperativaPorFecha(diaIndex, hora, fechaDiaMovil);
                      const cerradaPorCierre = esHoraCerradaPorCierre(fechaDiaMovil, hora);
                      return (
                        <div
                          key={hora}
                          className={`relative isolate border rounded-xl p-3 ${
                            !horarioDisponible
                              ? 'border-slate-300 bg-slate-100'
                              : destacado
                                ? 'border-amber-300 bg-amber-100'
                                : 'border-gray-200 bg-gray-50/80'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2 mb-2">
                            <span className="font-semibold text-gray-900 flex items-center gap-1.5">
                              {hora}
                              {bloquearRecuperar && horarioDisponible && (
                                <span
                                  className="inline-flex items-center gap-0.5 rounded bg-rose-100 text-rose-700 px-1.5 py-0.5 text-[10px] font-semibold"
                                  title="No disponible para recuperar"
                                >
                                  <Ban className="w-3 h-3" />
                                  Sin recuperar
                                </span>
                              )}
                            </span>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() => horarioDisponible && handleToggleDestacado(diaIndex, hora)}
                                disabled={!horarioDisponible}
                                className={`p-2 rounded-lg touch-manipulation ${destacado ? 'bg-amber-500 text-amber-950' : 'bg-gray-200 text-gray-600'} disabled:opacity-40`}
                                title={destacado ? 'Quitar destacado' : 'Destacar horario importante'}
                              >
                                <Star className={`w-4 h-4 ${destacado ? 'fill-current' : ''}`} />
                              </button>
                              <button
                                type="button"
                                onClick={() => horarioDisponible && handleEditarTurno(diaIndex, hora)}
                                disabled={!horarioDisponible}
                                className="p-2 rounded-lg bg-purple-600 text-white touch-manipulation disabled:opacity-40"
                                title="Editar título y profesor"
                              >
                                <GraduationCap className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => !lleno && horarioDisponible && handleAgregarAlumno(diaIndex, hora, fechaDiaMovil)}
                                disabled={lleno || !horarioDisponible}
                                className="p-2 rounded-lg bg-primary-600 text-white disabled:opacity-50 touch-manipulation"
                                title={!horarioDisponible ? 'Horario no disponible' : lleno ? 'Clase llena' : 'Agregar alumno'}
                              >
                                <Plus className="w-4 h-4" />
                              </button>
                            </div>
                          </div>
                          {cerradaPorCierre && renderVeloCerrado(true)}
                          {!horarioDisponible && !cerradaPorCierre && (
                            <p className="text-xs font-medium text-slate-600 mb-2">Horario no disponible</p>
                          )}
                          {turno && (
                            <div className="mb-2 text-sm">
                              {turno.titulo && <p className="font-medium text-gray-800">{turno.titulo}</p>}
                              {renderProfeCelda(turno, fechaDiaMovil, hora, false)}
                              <p className={`flex items-center gap-1 ${lleno ? 'text-red-600 font-semibold' : 'text-gray-500'}`}>
                                <Users className="w-4 h-4" />
                                {ocupacionTurno}/{cupo} alumnos
                              </p>
                              {avisoCupoDuplicadosSlot(diaIndex, hora, ocupacionTurno, cupo)}
                            </div>
                          )}
                          <div className="space-y-1.5">
                            {alumnosTurno.map((alumno) => renderAlumnoEnTurno(alumno, turno, diaIndex, hora))}
                          </div>
                          {horarioDisponible && !lleno && ocupacionTurno === 0 && (
                            <button
                              type="button"
                              onClick={() => handleAgregarAlumno(diaIndex, hora, fechaDiaMovil)}
                              className="mt-2 w-full py-2 text-sm font-medium text-primary-600 border border-primary-300 rounded-lg hover:bg-primary-50 touch-manipulation"
                            >
                              + Agregar alumno
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
                )}
                {(selectedBloqueMobile === 'todos' || selectedBloqueMobile === 'tarde') && (
                <div>
                  <h3 className="text-sm font-semibold text-gray-600 mb-2">Tarde ({labelTarde})</h3>
                  <div className="space-y-3">
                    {horariosTarde.map((hora) => {
                      const turno = getTurnoRepresentativoDelSlot(diaIndex, hora);
                      const alumnosTurno = getAlumnosDelSlot(diaIndex, hora);
                      const cupo = cupoDelSlot(diaIndex, hora);
                      const ocupacionTurno = contarOcupacionTurno(alumnosTurno);
                      const lleno = ocupacionTurno >= cupo;
                      const destacado = turno?.destacado ?? false;
                      const bloquearRecuperar = !!turno?.bloquearRecuperar;
                      const horarioDisponible = isCeldaOperativaPorFecha(diaIndex, hora, fechaDiaMovil);
                      const cerradaPorCierre = esHoraCerradaPorCierre(fechaDiaMovil, hora);
                      return (
                        <div
                          key={hora}
                          className={`relative isolate border rounded-xl p-3 ${
                            !horarioDisponible
                              ? 'border-slate-300 bg-slate-100'
                              : destacado
                                ? 'border-amber-300 bg-amber-100'
                                : 'border-gray-200 bg-gray-50/80'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2 mb-2">
                            <span className="font-semibold text-gray-900 flex items-center gap-1.5">
                              {hora}
                              {bloquearRecuperar && horarioDisponible && (
                                <span
                                  className="inline-flex items-center gap-0.5 rounded bg-rose-100 text-rose-700 px-1.5 py-0.5 text-[10px] font-semibold"
                                  title="No disponible para recuperar"
                                >
                                  <Ban className="w-3 h-3" />
                                  Sin recuperar
                                </span>
                              )}
                            </span>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() => horarioDisponible && handleToggleDestacado(diaIndex, hora)}
                                disabled={!horarioDisponible}
                                className={`p-2 rounded-lg touch-manipulation ${destacado ? 'bg-amber-500 text-amber-950' : 'bg-gray-200 text-gray-600'} disabled:opacity-40`}
                                title={destacado ? 'Quitar destacado' : 'Destacar horario importante'}
                              >
                                <Star className={`w-4 h-4 ${destacado ? 'fill-current' : ''}`} />
                              </button>
                              <button
                                type="button"
                                onClick={() => horarioDisponible && handleEditarTurno(diaIndex, hora)}
                                disabled={!horarioDisponible}
                                className="p-2 rounded-lg bg-purple-600 text-white touch-manipulation disabled:opacity-40"
                                title="Editar título y profesor"
                              >
                                <GraduationCap className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => !lleno && horarioDisponible && handleAgregarAlumno(diaIndex, hora, fechaDiaMovil)}
                                disabled={lleno || !horarioDisponible}
                                className="p-2 rounded-lg bg-primary-600 text-white disabled:opacity-50 touch-manipulation"
                                title={!horarioDisponible ? 'Horario no disponible' : lleno ? 'Clase llena' : 'Agregar alumno'}
                              >
                                <Plus className="w-4 h-4" />
                              </button>
                            </div>
                          </div>
                          {cerradaPorCierre && renderVeloCerrado(true)}
                          {!horarioDisponible && !cerradaPorCierre && (
                            <p className="text-xs font-medium text-slate-600 mb-2">Horario no disponible</p>
                          )}
                          {turno && (
                            <div className="mb-2 text-sm">
                              {turno.titulo && <p className="font-medium text-gray-800">{turno.titulo}</p>}
                              {renderProfeCelda(turno, fechaDiaMovil, hora, false)}
                              <p className={`flex items-center gap-1 ${lleno ? 'text-red-600 font-semibold' : 'text-gray-500'}`}>
                                <Users className="w-4 h-4" />
                                {ocupacionTurno}/{cupo} alumnos
                              </p>
                              {avisoCupoDuplicadosSlot(diaIndex, hora, ocupacionTurno, cupo)}
                            </div>
                          )}
                          <div className="space-y-1.5">
                            {alumnosTurno.map((alumno) => renderAlumnoEnTurno(alumno, turno, diaIndex, hora))}
                          </div>
                          {horarioDisponible && !lleno && ocupacionTurno === 0 && (
                            <button
                              type="button"
                              onClick={() => handleAgregarAlumno(diaIndex, hora, fechaDiaMovil)}
                              className="mt-2 w-full py-2 text-sm font-medium text-primary-600 border border-primary-300 rounded-lg hover:bg-primary-50 touch-manipulation"
                            >
                              + Agregar alumno
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
                )}
              </div>
            </div>
            );
          })}
          </div>
        </div>
      ) : (
        <>
          <div
            className="card p-0 -mx-2 sm:mx-0 overflow-x-scroll sm:overflow-x-auto overflow-y-visible touch-pan-x"
            style={{ WebkitOverflowScrolling: 'touch' }}
          >
            <div className="min-w-[720px] pr-4 sm:pr-0">
              <div className="grid grid-cols-8 border-b border-gray-200 bg-primary-50">
                <div className="sticky left-0 z-20 p-2 sm:p-3 font-semibold text-gray-700 border-r border-gray-200 bg-primary-50 shadow-[2px_0_4px_rgba(0,0,0,0.06)]">Hora</div>
                {diasSemana.map((diaIndex) => {
                  const fechaCol = getFechaFromSemanaYDia(semanaVista, diaIndex);
                  const tieneNota = !!notasPlanifPorFecha[fechaCol]?.trim();
                  const cierreCol = cierresPorFecha[fechaCol];
                  return (
                    <div
                      key={diaIndex}
                      className={`p-2 sm:p-3 text-center font-semibold border-r border-gray-200 last:border-r-0 min-w-[72px] relative ${
                        cierreCol?.cerrarTodo ? 'bg-slate-300 text-slate-500' : 'text-gray-700'
                      }`}
                    >
                      <div className="px-1 pr-7 sm:pr-8">
                        <div className={`text-xs sm:text-sm uppercase flex items-center justify-center gap-1 ${cierreCol?.cerrarTodo ? 'line-through' : ''}`}>
                          {DIAS_SEMANA[diaIndex]}
                          {diaTieneCumple(diaIndex) && (
                            <Cake className="w-3.5 h-3.5 text-pink-600" aria-label="Hay cumpleaños" />
                          )}
                        </div>
                        <div className="text-[10px] text-gray-500 font-normal mt-0.5">{formatDate(fechaCol)}</div>
                        {cierreCol && (
                          <div
                            className={`mt-1 inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                              cierreCol.cerrarTodo ? 'bg-slate-700 text-white' : 'bg-amber-200 text-amber-900'
                            }`}
                          >
                            <Lock className="w-3 h-3" />
                            {cierreCol.cerrarTodo ? 'Cerrado' : 'Reducido'}
                          </div>
                        )}
                      </div>
                      {useApi() && (
                        <div
                          className="absolute top-1 right-1 sm:top-1.5 sm:right-1.5 z-20"
                          data-cierre-menu-root="1"
                          data-cierre-fecha={fechaCol}
                        >
                          <button
                            type="button"
                            disabled={guardandoCierreCal}
                            onClick={() => setCierreMenuFecha((prev) => (prev === fechaCol ? null : fechaCol))}
                            className="inline-flex items-center justify-center rounded-lg p-1 text-gray-500 hover:bg-gray-200 touch-manipulation disabled:opacity-40"
                            title="Opciones del día"
                            aria-label="Opciones del día"
                          >
                            <MoreVertical className="w-4 h-4" />
                          </button>
                          {cierreMenuFecha === fechaCol && (
                            <div className="absolute right-0 top-full z-40 mt-0.5 w-[min(220px,calc(100vw-2rem))] rounded-lg border border-gray-200 bg-white py-1 text-left text-xs font-normal shadow-lg sm:text-sm">
                              <button
                                type="button"
                                className="block w-full px-3 py-2 text-left hover:bg-gray-50"
                                onClick={() => void confirmarCerrarDiaCompleto(fechaCol)}
                              >
                                Cerrar día entero…
                              </button>
                              <button
                                type="button"
                                className="block w-full px-3 py-2 text-left hover:bg-gray-50"
                                onClick={() => abrirModalReducirHorarios(fechaCol)}
                              >
                                Reducir horarios…
                              </button>
                              {cierresPorFecha[fechaCol] && (
                                <button
                                  type="button"
                                  className="block w-full px-3 py-2 text-left text-amber-800 hover:bg-amber-50"
                                  onClick={() => void quitarCierreExcepcional(fechaCol)}
                                >
                                  Quitar cierre
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                      {planificacionHabilitada && (
                        <button
                          type="button"
                          onClick={() => abrirModalNotaPlanif(fechaCol)}
                          className={`mt-1 inline-flex items-center justify-center gap-0.5 rounded-lg px-1.5 py-1 text-[10px] sm:text-[11px] font-medium w-full max-w-[104px] mx-auto leading-tight ${
                            tieneNota
                              ? 'bg-amber-100 text-amber-900 border border-amber-300'
                              : 'bg-gray-100 text-gray-600 hover:bg-gray-200 border border-transparent'
                          }`}
                          title="Nota de planificación del día"
                        >
                          <StickyNote className="w-3 h-3 shrink-0" />
                          {tieneNota ? 'Ver nota' : 'Nota'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="border-b border-gray-300">
                <div className="bg-gray-50 px-2 sm:px-3 py-2 font-semibold text-gray-700 text-xs sm:text-sm">
                  Mañana ({labelManana})
                </div>
                {horariosManana.map((hora) => (
                  <div key={hora} className="grid grid-cols-8 border-b border-gray-200 hover:bg-gray-50">
                    <div className="sticky left-0 z-10 p-2 sm:p-3 font-medium text-gray-700 border-r border-gray-200 bg-gray-50 shadow-[2px_0_4px_rgba(0,0,0,0.06)] min-w-[52px]">
                      {hora}
                    </div>
                    {diasSemana.map((diaIndex) => {
                      const fechaCol = getFechaFromSemanaYDia(semanaVista, diaIndex);
                      const turno = getTurnoRepresentativoDelSlot(diaIndex, hora);
                      const alumnosTurno = getAlumnosDelSlot(diaIndex, hora);
                      const cupo = cupoDelSlot(diaIndex, hora);
                      const ocupacionTurno = contarOcupacionTurno(alumnosTurno);
                      const lleno = ocupacionTurno >= cupo;
                      const destacado = turno?.destacado ?? false;
                      const bloquearRecuperar = !!turno?.bloquearRecuperar;
                      const horarioDisponible = isCeldaOperativaPorFecha(diaIndex, hora, fechaCol);
                      const cerradaPorCierre = esHoraCerradaPorCierre(fechaCol, hora);
                      return (
                        <div
                          key={`${diaIndex}-${hora}`}
                          className={`p-2 min-h-[72px] sm:min-h-[80px] min-w-[72px] border-r border-gray-200 last:border-r-0 relative group ${cerradaPorCierre ? 'isolate' : ''} ${
                            !horarioDisponible ? 'bg-slate-100' : destacado ? 'bg-amber-100' : 'hover:bg-gray-50'
                          }`}
                        >
                          {bloquearRecuperar && horarioDisponible && (
                            <span
                              className="absolute bottom-1 right-1 z-10 inline-flex items-center gap-0.5 rounded bg-rose-100 text-rose-700 px-1 py-0.5 text-[9px] font-semibold"
                              title="No disponible para recuperar"
                            >
                              <Ban className="w-3 h-3" />
                            </span>
                          )}
                          <button
                            onClick={(e) => { e.stopPropagation(); if (horarioDisponible) handleEditarTurno(diaIndex, hora); }}
                            disabled={!horarioDisponible}
                            className="absolute top-1 left-1 w-8 h-8 sm:w-6 sm:h-6 flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity bg-purple-600 hover:bg-purple-700 rounded text-white z-20 disabled:opacity-40"
                            title={horarioDisponible ? 'Editar título y profesor' : 'Horario no disponible'}
                          >
                            <GraduationCap className="w-4 h-4" />
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); if (horarioDisponible) handleToggleDestacado(diaIndex, hora); }}
                            disabled={!horarioDisponible}
                            className={`absolute top-1 right-9 sm:right-8 w-8 h-8 sm:w-6 sm:h-6 flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity rounded z-20 touch-manipulation ${destacado ? 'bg-amber-500 text-amber-950' : 'bg-gray-200 text-gray-600 hover:bg-amber-200 hover:text-amber-700'} disabled:opacity-40`}
                            title={!horarioDisponible ? 'Horario no disponible' : destacado ? 'Quitar destacado' : 'Destacar horario importante'}
                          >
                            <Star className={`w-4 h-4 ${destacado ? 'fill-current' : ''}`} />
                          </button>
                          {cerradaPorCierre && renderVeloCerrado(false)}
                          {!horarioDisponible && !cerradaPorCierre && !turno && (
                            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                              <span className="text-[11px] font-medium text-slate-500">No disponible</span>
                            </div>
                          )}
                          {turno && (
                            <div className="mb-1 sm:mb-2 pb-1 sm:pb-2 border-b border-gray-200">
                              {turno.titulo && <div className="text-xs font-semibold text-gray-700 mb-0.5 truncate">{turno.titulo}</div>}
                              {renderProfeCelda(turno, fechaCol, hora, true)}
                              <div className={`text-xs flex items-center gap-1 mt-0.5 ${lleno ? 'text-red-600 font-semibold' : 'text-gray-500'}`}>
                                <Users className="w-3.5 h-3.5 flex-shrink-0" />
                                {ocupacionTurno}/{cupo}
                              </div>
                            </div>
                          )}
                          {alumnosTurno.length > 0 ? (
                            <div className="space-y-1 relative z-10">
                              {alumnosTurno.map((alumno) => renderAlumnoEnTurno(alumno, turno, diaIndex, hora))}
                            </div>
                          ) : (
                            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                              <Plus className="w-5 h-5 text-gray-400 opacity-0 sm:group-hover:opacity-100 transition-opacity" />
                            </div>
                          )}
                          <button
                                onClick={() => !lleno && horarioDisponible && handleAgregarAlumno(diaIndex, hora, fechaCol)}
                                disabled={lleno || !horarioDisponible}
                                className="absolute top-1 right-1 w-8 h-8 sm:w-6 sm:h-6 flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity bg-primary-600 hover:bg-primary-700 rounded text-white z-20 disabled:opacity-50 touch-manipulation"
                                title={!horarioDisponible ? 'Horario no disponible' : lleno ? 'Clase llena' : 'Agregar alumno'}
                              >
                                <Plus className="w-4 h-4" />
                              </button>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
              <div>
                <div className="bg-gray-50 px-2 sm:px-3 py-2 font-semibold text-gray-700 text-xs sm:text-sm">
                  Tarde ({labelTarde})
                </div>
                {horariosTarde.map((hora) => (
                  <div key={hora} className="grid grid-cols-8 border-b border-gray-200 hover:bg-gray-50 last:border-b-0">
                    <div className="sticky left-0 z-10 p-2 sm:p-3 font-medium text-gray-700 border-r border-gray-200 bg-gray-50 shadow-[2px_0_4px_rgba(0,0,0,0.06)] min-w-[52px]">
                      {hora}
                    </div>
                    {diasSemana.map((diaIndex) => {
                      const fechaCol = getFechaFromSemanaYDia(semanaVista, diaIndex);
                      const turno = getTurnoRepresentativoDelSlot(diaIndex, hora);
                      const alumnosTurno = getAlumnosDelSlot(diaIndex, hora);
                      const cupo = cupoDelSlot(diaIndex, hora);
                      const ocupacionTurno = contarOcupacionTurno(alumnosTurno);
                      const lleno = ocupacionTurno >= cupo;
                      const destacado = turno?.destacado ?? false;
                      const bloquearRecuperar = !!turno?.bloquearRecuperar;
                      const horarioDisponible = isCeldaOperativaPorFecha(diaIndex, hora, fechaCol);
                      const cerradaPorCierre = esHoraCerradaPorCierre(fechaCol, hora);
                      return (
                        <div
                          key={`${diaIndex}-${hora}`}
                          className={`p-2 min-h-[72px] sm:min-h-[80px] min-w-[72px] border-r border-gray-200 last:border-r-0 relative group ${cerradaPorCierre ? 'isolate' : ''} ${
                            !horarioDisponible ? 'bg-slate-100' : destacado ? 'bg-amber-100' : 'hover:bg-gray-50'
                          }`}
                        >
                          {bloquearRecuperar && horarioDisponible && (
                            <span
                              className="absolute bottom-1 right-1 z-10 inline-flex items-center gap-0.5 rounded bg-rose-100 text-rose-700 px-1 py-0.5 text-[9px] font-semibold"
                              title="No disponible para recuperar"
                            >
                              <Ban className="w-3 h-3" />
                            </span>
                          )}
                          <button
                            onClick={(e) => { e.stopPropagation(); if (horarioDisponible) handleEditarTurno(diaIndex, hora); }}
                            disabled={!horarioDisponible}
                            className="absolute top-1 left-1 w-8 h-8 sm:w-6 sm:h-6 flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity bg-purple-600 hover:bg-purple-700 rounded text-white z-20 disabled:opacity-40"
                            title={horarioDisponible ? 'Editar título y profesor' : 'Horario no disponible'}
                          >
                            <GraduationCap className="w-4 h-4" />
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); if (horarioDisponible) handleToggleDestacado(diaIndex, hora); }}
                            disabled={!horarioDisponible}
                            className={`absolute top-1 right-9 sm:right-8 w-8 h-8 sm:w-6 sm:h-6 flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity rounded z-20 touch-manipulation ${destacado ? 'bg-amber-500 text-amber-950' : 'bg-gray-200 text-gray-600 hover:bg-amber-200 hover:text-amber-700'} disabled:opacity-40`}
                            title={!horarioDisponible ? 'Horario no disponible' : destacado ? 'Quitar destacado' : 'Destacar horario importante'}
                          >
                            <Star className={`w-4 h-4 ${destacado ? 'fill-current' : ''}`} />
                          </button>
                          {cerradaPorCierre && renderVeloCerrado(false)}
                          {!horarioDisponible && !cerradaPorCierre && !turno && (
                            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                              <span className="text-[11px] font-medium text-slate-500">No disponible</span>
                            </div>
                          )}
                          {turno && (
                            <div className="mb-1 sm:mb-2 pb-1 sm:pb-2 border-b border-gray-200">
                              {turno.titulo && <div className="text-xs font-semibold text-gray-700 mb-0.5 truncate">{turno.titulo}</div>}
                              {renderProfeCelda(turno, fechaCol, hora, true)}
                              <div className={`text-xs flex items-center gap-1 mt-0.5 ${lleno ? 'text-red-600 font-semibold' : 'text-gray-500'}`}>
                                <Users className="w-3.5 h-3.5 flex-shrink-0" />
                                {ocupacionTurno}/{cupo}
                              </div>
                            </div>
                          )}
                          {alumnosTurno.length > 0 ? (
                            <div className="space-y-1 relative z-10">
                              {alumnosTurno.map((alumno) => renderAlumnoEnTurno(alumno, turno, diaIndex, hora))}
                            </div>
                          ) : (
                            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                              <Plus className="w-5 h-5 text-gray-400 opacity-0 sm:group-hover:opacity-100 transition-opacity" />
                            </div>
                          )}
                          <button
                                onClick={() => !lleno && horarioDisponible && handleAgregarAlumno(diaIndex, hora, fechaCol)}
                                disabled={lleno || !horarioDisponible}
                                className="absolute top-1 right-1 w-8 h-8 sm:w-6 sm:h-6 flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity bg-primary-600 hover:bg-primary-700 rounded text-white z-20 disabled:opacity-50 touch-manipulation"
                                title={!horarioDisponible ? 'Horario no disponible' : lleno ? 'Clase llena' : 'Agregar alumno'}
                              >
                                <Plus className="w-4 h-4" />
                              </button>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </>
      )}

      {/* Botón cupo global - solo cambia el número en cada turno (no toca anotaciones ni recuperaciones) */}
      <div className="mt-4 sm:mt-6 flex flex-wrap justify-end gap-2 sm:gap-3">
        <button
          type="button"
          onClick={() => {
            setShowPopupAlumno(null);
            setShowMoverAlumno(false);
            const cupos = turnos.map((t) => t.cupo ?? CUPO_DEFAULT);
            const sugerencia = cupos.length ? Math.min(...cupos) : CUPO_DEFAULT;
            setCupoGlobal(sugerencia);
            setCupoGlobalInput(String(sugerencia));
            setShowModalAumentarCupo(true);
          }}
          className="btn-primary flex items-center justify-center gap-2 min-h-[44px] flex-1 sm:flex-initial"
        >
          <Users className="w-5 h-5" />
          Editar cupo
        </button>
      </div>

      {/* Estadísticas de asistencias - Colapsable */}
      <div className="mt-4 sm:mt-6">
        <button
          onClick={() => setShowEstadisticas(!showEstadisticas)}
          className="w-full btn-secondary flex items-center justify-between mb-4 min-h-[44px] px-4 touch-manipulation"
        >
          <span className="font-semibold text-left text-sm sm:text-base">Estadísticas - Semana Actual</span>
          {showEstadisticas ? (
            <ChevronUp className="w-5 h-5" />
          ) : (
            <ChevronDown className="w-5 h-5" />
          )}
        </button>
        
        {showEstadisticas && (
          <div className="card">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {alumnos.map((alumno) => {
                const stats = calcularEstadisticas(alumno.id);
                if (stats.totalClases === 0) return null;
                return (
                  <div key={alumno.id} className="bg-gray-50 p-4 rounded-lg border border-gray-200">
                    <h3 className="font-semibold text-gray-900 mb-2">
                      {alumno.nombre} {alumno.apellido}
                    </h3>
                    <div className="space-y-1 text-sm">
                      <div className="flex justify-between">
                        <span className="text-gray-600">Total clases:</span>
                        <span className="font-semibold">{stats.totalClases}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-green-600">✓ Asistió:</span>
                        <span className="font-semibold text-green-600">{stats.clasesAsistidas}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-red-600">✗ No asistió:</span>
                        <span className="font-semibold text-red-600">{stats.clasesNoAsistidas}</span>
                      </div>
                      <div className="flex justify-between pt-2 border-t border-gray-300">
                        <span className="text-gray-600">Sin marcar:</span>
                        <span className="font-semibold text-gray-600">
                          {stats.totalClases - stats.clasesAsistidas - stats.clasesNoAsistidas}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
            {alumnos.filter(a => calcularEstadisticas(a.id).totalClases > 0).length === 0 && (
              <p className="text-gray-500 text-center py-4">No hay alumnos asignados a turnos aún</p>
            )}
          </div>
        )}
      </div>

      <div className="mt-6 flex justify-end">
        <button
          type="button"
          onClick={abrirModalReporte}
          className="btn-secondary flex items-center justify-center gap-2 min-h-[44px] w-full sm:w-auto"
          title="Ver y exportar reporte en PDF"
        >
          <FileText className="w-4 h-4" />
          Ver reporte PDF
        </button>
      </div>

      {showModalReporte && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex items-end sm:items-center justify-center z-50 p-0 sm:p-4"
          data-calendario-dialog
        >
          <div className="bg-white rounded-t-2xl sm:rounded-xl shadow-xl max-w-4xl w-full max-h-[90vh] overflow-y-auto">
            <div className="p-4 sm:p-6 border-b border-gray-200 flex items-center justify-between">
              <div>
                <h2 className="text-xl font-bold text-gray-900">Reporte PDF</h2>
                <p className="text-sm text-gray-600 mt-1">Elegí un rango de fechas, revisá la vista previa y después descargalo o compartilo.</p>
              </div>
              <button
                type="button"
                onClick={() => setShowModalReporte(false)}
                className="p-2 -m-2 text-gray-400 hover:text-gray-600"
                aria-label="Cerrar"
              >
                <X className="w-6 h-6" />
              </button>
            </div>

            <div className="p-4 sm:p-6 space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="block">
                  <span className="block text-sm font-medium text-gray-700 mb-2">Desde</span>
                  <input
                    type="date"
                    value={reporteDesde}
                    onChange={(e) => setReporteDesde(e.target.value)}
                    className="input-field"
                  />
                </label>
                <label className="block">
                  <span className="block text-sm font-medium text-gray-700 mb-2">Hasta</span>
                  <input
                    type="date"
                    value={reporteHasta}
                    onChange={(e) => setReporteHasta(e.target.value)}
                    className="input-field"
                  />
                </label>
                <div className="flex items-end">
                  <button
                    type="button"
                    onClick={generarVistaPreviaReporte}
                    disabled={generandoVistaReporte}
                    className="btn-primary w-full min-h-[44px] disabled:opacity-60"
                  >
                    {generandoVistaReporte ? 'Generando vista previa...' : 'Generar vista previa'}
                  </button>
                </div>
              </div>

              {reportePreview && (
                <>
                  <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                    <div className="rounded-xl border border-gray-200 bg-gray-50 p-3">
                      <div className="text-xs uppercase tracking-wide text-gray-500">Clases</div>
                      <div className="text-2xl font-bold text-gray-900">{reportePreview.totalClases}</div>
                    </div>
                    <div className="rounded-xl border border-gray-200 bg-gray-50 p-3">
                      <div className="text-xs uppercase tracking-wide text-gray-500">Fijas</div>
                      <div className="text-2xl font-bold text-gray-900">{reportePreview.totalFijas}</div>
                    </div>
                    <div className="rounded-xl border border-gray-200 bg-gray-50 p-3">
                      <div className="text-xs uppercase tracking-wide text-gray-500">Recuperaciones</div>
                      <div className="text-2xl font-bold text-gray-900">{reportePreview.totalRecuperaciones}</div>
                    </div>
                    <div className="rounded-xl border border-gray-200 bg-gray-50 p-3">
                      <div className="text-xs uppercase tracking-wide text-gray-500">Libres</div>
                      <div className="text-2xl font-bold text-gray-900">{reportePreview.totalLibres}</div>
                    </div>
                    <div className="rounded-xl border border-red-200 bg-red-50 p-3">
                      <div className="text-xs uppercase tracking-wide text-red-500">Llenas</div>
                      <div className="text-2xl font-bold text-red-600">{reportePreview.totalLlenas}</div>
                    </div>
                  </div>

                  <div className="rounded-xl border border-gray-200">
                    <div className="px-4 py-3 border-b border-gray-200 bg-gray-50">
                      <h3 className="font-semibold text-gray-900">Vista previa</h3>
                      <p className="text-xs text-gray-500 mt-1">Las clases llenas se muestran en rojo.</p>
                    </div>
                    <div className="max-h-[42vh] overflow-y-auto divide-y divide-gray-200">
                      {reportePreview.dias.length > 0 ? (
                        reportePreview.dias.map((dia) => (
                          <div key={dia.fecha} className="p-4">
                            <h4 className="font-semibold text-gray-900 mb-3">{dia.titulo}</h4>
                            <div className="space-y-2">
                              {dia.turnos.map((turno) => (
                                <div
                                  key={turno.id}
                                  className={`rounded-lg border p-3 ${turno.llena ? 'border-red-200 bg-red-50' : 'border-gray-200 bg-white'}`}
                                >
                                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                                    <div className={`font-semibold ${turno.llena ? 'text-red-600' : 'text-gray-900'}`}>
                                      {turno.hora} - {turno.titulo}
                                    </div>
                                    <div className={`text-sm ${turno.llena ? 'text-red-600 font-semibold' : 'text-gray-600'}`}>
                                      {turno.ocupacion}/{turno.cupo} alumnos
                                      {turno.llena ? ' · LLENA' : ` · ${turno.libres} libres`}
                                    </div>
                                  </div>
                                  <div className="text-sm text-gray-600 mt-1">
                                    Prof: {turno.profesor} | Fijas: {turno.fijas} | Recuperaciones: {turno.recuperaciones}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))
                      ) : (
                        <div className="p-6 text-center text-gray-500">No hay clases en el rango elegido.</div>
                      )}
                    </div>
                  </div>

                  <div className="rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 text-sm text-amber-800">
                    WhatsApp y Gmail comparten el resumen. Si tu celular o navegador lo permite, también podés compartir el PDF directo.
                  </div>

                  <div className="flex flex-col sm:flex-row justify-end gap-3">
                    <button
                      type="button"
                      onClick={compartirReportePDF}
                      disabled={exportandoPdf}
                      className="btn-secondary flex items-center justify-center gap-2 min-h-[44px] disabled:opacity-60"
                    >
                      <Share2 className="w-4 h-4" />
                      Compartir PDF
                    </button>
                    <button
                      type="button"
                      onClick={compartirReportePorWhatsApp}
                      className="btn-secondary flex items-center justify-center gap-2 min-h-[44px]"
                    >
                      <MessageCircle className="w-4 h-4" />
                      WhatsApp
                    </button>
                    <button
                      type="button"
                      onClick={compartirReportePorGmail}
                      className="btn-secondary flex items-center justify-center gap-2 min-h-[44px]"
                    >
                      <Mail className="w-4 h-4" />
                      Gmail
                    </button>
                    <button
                      type="button"
                      onClick={descargarReportePDF}
                      disabled={exportandoPdf}
                      className="btn-primary flex items-center justify-center gap-2 min-h-[44px] disabled:opacity-60"
                    >
                      <FileText className="w-4 h-4" />
                      {exportandoPdf ? 'Generando PDF...' : 'Descargar PDF'}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {modalCierreHorasFecha && (
        <div
          className="fixed inset-0 z-[55] flex items-center justify-center bg-black/50 p-4"
          data-calendario-dialog
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-cierre-horas-titulo"
        >
          <div className="bg-white rounded-xl shadow-xl max-w-md w-full max-h-[85vh] overflow-y-auto border border-gray-200">
            <div className="flex justify-between items-center border-b border-gray-200 px-4 py-3">
              <h3 id="modal-cierre-horas-titulo" className="font-semibold text-gray-900 pr-2">
                Cerrar horarios · {formatDate(modalCierreHorasFecha)}
              </h3>
              <button
                type="button"
                onClick={() => setModalCierreHorasFecha(null)}
                className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 touch-manipulation shrink-0"
                aria-label="Cerrar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm text-gray-600 px-4 pt-3">
              Marcá los horarios que no se dictan ese día. Si hay alumnos anotados en esos turnos, al guardar te preguntamos si querés darles un crédito para recuperar.
            </p>
            <div className="px-4 py-3 space-y-2">
              {todasLasHoras.map((h) => (
                <label key={h} className="flex items-center gap-2 text-sm cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={!!horasSeleccionadasCierre[h]}
                    onChange={(e) =>
                      setHorasSeleccionadasCierre((prev) => ({ ...prev, [h]: e.target.checked }))
                    }
                    className="rounded border-gray-300"
                  />
                  <span>{h}</span>
                </label>
              ))}
            </div>
            <div className="flex gap-2 justify-end border-t border-gray-200 px-4 py-3">
              <button
                type="button"
                className="px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-lg touch-manipulation"
                onClick={() => setModalCierreHorasFecha(null)}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="px-3 py-2 text-sm font-medium bg-primary-600 text-white rounded-lg hover:bg-primary-700 disabled:opacity-50 touch-manipulation"
                disabled={guardandoCierreCal}
                onClick={() => void guardarCierreHorasParcial()}
              >
                {guardandoCierreCal ? 'Guardando…' : 'Guardar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {cierrePendiente && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
          data-calendario-dialog
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-creditos-cierre-titulo"
        >
          <div className="bg-white rounded-xl shadow-xl max-w-md w-full border border-gray-200">
            <div className="flex justify-between items-center border-b border-gray-200 px-4 py-3">
              <h3 id="modal-creditos-cierre-titulo" className="font-semibold text-gray-900 pr-2">
                {cierrePendiente.cerrarTodo ? 'Cerrar día' : 'Cerrar horarios'} · {formatDate(cierrePendiente.fecha)}
              </h3>
              <button
                type="button"
                onClick={() => setCierrePendiente(null)}
                className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 touch-manipulation shrink-0"
                aria-label="Cancelar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="px-4 py-4 space-y-2 text-sm text-gray-700">
              {cierrePendiente.alumnosAfectados > 0 ? (
                <>
                  <p>
                    Hay <strong>{cierrePendiente.alumnosAfectados}</strong>{' '}
                    {cierrePendiente.alumnosAfectados === 1 ? 'alumno anotado' : 'alumnos anotados'} en{' '}
                    {cierrePendiente.cerrarTodo ? 'ese día' : 'esos horarios'} (clase fija o recuperación).
                  </p>
                  <p className="font-medium text-gray-900">¿Querés darles un crédito para que recuperen la clase?</p>
                  <p className="text-xs text-gray-500">Si después reabrís el día, los créditos ya dados no se descuentan.</p>
                </>
              ) : (
                <p>No hay alumnos anotados en los turnos que se cierran, así que no hace falta dar créditos.</p>
              )}
            </div>
            <div className="flex flex-col-reverse sm:flex-row gap-2 justify-end border-t border-gray-200 px-4 py-3">
              <button
                type="button"
                className="px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-lg touch-manipulation"
                disabled={guardandoCierreCal}
                onClick={() => setCierrePendiente(null)}
              >
                Cancelar
              </button>
              {cierrePendiente.alumnosAfectados > 0 ? (
                <>
                  <button
                    type="button"
                    className="px-3 py-2 text-sm font-medium border border-gray-300 text-gray-800 rounded-lg hover:bg-gray-50 disabled:opacity-50 touch-manipulation"
                    disabled={guardandoCierreCal}
                    onClick={() => void ejecutarCierre(cierrePendiente, false)}
                  >
                    No, cerrar sin créditos
                  </button>
                  <button
                    type="button"
                    className="px-3 py-2 text-sm font-medium bg-primary-600 text-white rounded-lg hover:bg-primary-700 disabled:opacity-50 touch-manipulation"
                    disabled={guardandoCierreCal}
                    onClick={() => void ejecutarCierre(cierrePendiente, true)}
                  >
                    {guardandoCierreCal ? 'Guardando…' : 'Sí, dar créditos'}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="px-3 py-2 text-sm font-medium bg-primary-600 text-white rounded-lg hover:bg-primary-700 disabled:opacity-50 touch-manipulation"
                  disabled={guardandoCierreCal}
                  onClick={() => void ejecutarCierre(cierrePendiente, false)}
                >
                  {guardandoCierreCal ? 'Guardando…' : cierrePendiente.cerrarTodo ? 'Cerrar día' : 'Cerrar horarios'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {modalNotaFecha && (
        <div
          className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] sm:flex sm:items-center sm:justify-center sm:p-6"
          data-calendario-dialog
          aria-hidden={false}
        >
          <div
            className="bg-white shadow-2xl w-full max-w-5xl flex flex-col overflow-hidden border border-amber-100/90 ring-1 ring-black/5 rounded-t-3xl sm:rounded-2xl sm:relative sm:mx-auto sm:max-h-[92vh] sm:h-auto min-h-0"
            style={
              isMobile
                ? {
                    position: 'fixed',
                    left: 0,
                    right: 0,
                    zIndex: 51,
                    top: notaPlanifViewport?.top ?? 0,
                    height: notaPlanifViewport?.h ?? (typeof window !== 'undefined' ? window.innerHeight : '100dvh'),
                    maxHeight: notaPlanifViewport?.h ?? (typeof window !== 'undefined' ? window.innerHeight : '100dvh'),
                  }
                : undefined
            }
            role="dialog"
            aria-labelledby="modal-nota-planif-titulo"
            aria-modal="true"
          >
            <div className="flex-shrink-0 px-4 sm:px-8 pt-4 sm:pt-6 pb-3 sm:pb-5 bg-gradient-to-br from-amber-50 via-white to-violet-50/60 border-b border-amber-100/80">
              <div className="flex justify-between items-start gap-3 sm:gap-4">
                <div className="flex gap-3 sm:gap-4 min-w-0">
                  <div className="hidden sm:flex h-14 w-14 shrink-0 rounded-2xl bg-amber-100/90 border border-amber-200/80 items-center justify-center text-amber-900 shadow-sm">
                    <StickyNote className="w-7 h-7" strokeWidth={1.75} />
                  </div>
                  <div className="min-w-0">
                    <p className="text-[11px] sm:text-xs font-semibold uppercase tracking-wide text-amber-800/90 mb-0.5 sm:mb-1">
                      Planificación del día
                    </p>
                    <h2 id="modal-nota-planif-titulo" className="text-xl sm:text-3xl font-bold text-gray-900 tracking-tight">
                      {formatDate(modalNotaFecha)}
                    </h2>
                    <p className="text-xs sm:text-sm text-gray-600 mt-1 sm:mt-2 leading-relaxed max-w-2xl hidden sm:block">
                      Escribí series, máquinas y abreviaturas como quieras. Guardá vacío para borrar la nota de este día.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={cerrarModalNotaPlanif}
                  className="shrink-0 p-2.5 rounded-xl text-gray-500 hover:text-gray-800 hover:bg-white/80 border border-transparent hover:border-amber-200/60 transition-colors touch-manipulation"
                  aria-label="Cerrar"
                >
                  <X className="w-6 h-6" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 flex flex-col px-4 sm:px-8 py-3 sm:py-6 bg-slate-50/40 overflow-hidden">
              <label htmlFor="nota-planif-textarea" className="sr-only">
                Contenido de la nota de planificación
              </label>
              <textarea
                ref={notaPlanifTextareaRef}
                id="nota-planif-textarea"
                className="w-full flex-1 min-h-[120px] sm:min-h-[min(58vh,520px)] rounded-xl border-2 border-gray-200 bg-white px-4 py-4 sm:px-5 sm:py-5 text-base font-mono leading-relaxed text-gray-900 placeholder:text-gray-400 whitespace-pre-wrap shadow-inner focus:outline-none focus:border-amber-400 focus:ring-4 focus:ring-amber-100/80 transition-shadow resize-none sm:resize-y"
                value={draftNotaTexto}
                onChange={(e) => setDraftNotaTexto(e.target.value)}
                onFocus={(e) => {
                  window.setTimeout(() => {
                    try {
                      e.target.scrollIntoView({ block: 'center', behavior: 'smooth' });
                    } catch {
                      /* noop */
                    }
                  }, 280);
                }}
                placeholder="Ej. oso atrás, plancha, R- estocada, T- abs, TRX escalador… (podés pegar listas largas)"
                spellCheck={false}
                autoComplete="off"
                enterKeyHint="done"
              />
            </div>

            <div className="flex-shrink-0 px-4 sm:px-8 py-3 sm:py-5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-5 bg-white border-t border-gray-200/90 flex flex-col-reverse sm:flex-row sm:justify-end gap-3 shadow-[0_-4px_24px_rgba(0,0,0,0.04)]">
              <button
                type="button"
                onClick={cerrarModalNotaPlanif}
                className="btn-secondary min-h-[48px] px-6 w-full sm:w-auto text-base touch-manipulation"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void guardarNotaPlanif()}
                disabled={guardandoNotaPlanif}
                className="btn-primary min-h-[48px] px-8 w-full sm:w-auto text-base font-semibold disabled:opacity-60 shadow-md shadow-primary-600/15 touch-manipulation"
              >
                {guardandoNotaPlanif ? 'Guardando…' : 'Guardar nota'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showModal && turnoSeleccionado && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex items-end sm:items-center justify-center z-50 p-0 sm:p-4"
          data-calendario-dialog
        >
          <div className="bg-white rounded-t-2xl sm:rounded-xl shadow-xl max-w-md w-full max-h-[90vh] flex flex-col">
            <div className="p-4 sm:p-6 border-b border-gray-200 flex justify-between items-center flex-shrink-0">
              <h2 className="text-xl sm:text-2xl font-bold text-gray-900">
                Agregar Alumno al Turno
              </h2>
              <button
                onClick={handleCerrarModal}
                className="p-2 -m-2 text-gray-400 hover:text-gray-600 touch-manipulation"
                aria-label="Cerrar"
              >
                <X className="w-6 h-6" />
              </button>
            </div>
            <div className="p-4 sm:p-6 space-y-4 overflow-y-auto overscroll-contain">
              <div>
                <p className="text-sm text-gray-600 mb-2">
                  <strong>Día:</strong> {DIAS_SEMANA[turnoSeleccionado.diaSemana]}
                </p>
                <p className="text-sm text-gray-600 mb-4">
                  <strong>Hora:</strong> {turnoSeleccionado.hora}
                </p>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Buscar Alumno
                </label>
                <div className="relative mb-3">
                  <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 w-5 h-5" />
                  <input
                    type="text"
                    value={filtroBusqueda}
                    onChange={(e) => setFiltroBusqueda(e.target.value)}
                    placeholder="Buscar por nombre, apellido o DNI..."
                    className="input-field pl-10"
                  />
                </div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Seleccionar Alumno *
                </label>
                <select
                  value={alumnoSeleccionado}
                  onChange={(e) => setAlumnoSeleccionado(e.target.value)}
                  className="input-field"
                  size={Math.min(alumnosFiltrados.length + 1, 8)}
                >
                  <option value="">Seleccionar alumno</option>
                  {alumnosFiltrados.map((alumno) => {
                    const sel = turnoSeleccionado;
                    const yaEnTurno = sel
                      ? getAlumnosDelSlot(sel.diaSemana, sel.hora).some((a) => a.alumno.id === alumno.id)
                      : false;
                    const slotIds = sel ? getTurnosDelSlot(sel.diaSemana, sel.hora).map((t) => t.id) : [];
                    const yaRecuperacion = recuperaciones.some(
                      (r) =>
                        r.alumnoId === alumno.id &&
                        canonicalizarSemana(r.semana) === canonicalizarSemana(semanaVista) &&
                        slotIds.includes(r.turnoId)
                    );
                    const yaAsignado = yaEnTurno || yaRecuperacion;
                    return (
                      <option
                        key={alumno.id}
                        value={alumno.id}
                        disabled={yaAsignado}
                      >
                        {alumno.nombre} {alumno.apellido} - DNI: {alumno.dni} {yaAsignado ? '(Ya asignado)' : ''}
                      </option>
                    );
                  })}
                </select>
                {filtroBusqueda && alumnosFiltrados.length === 0 && (
                  <p className="text-sm text-gray-500 mt-2">
                    No se encontraron alumnos con ese criterio de búsqueda
                  </p>
                )}
                {filtroBusqueda && alumnosFiltrados.length > 0 && (
                  <p className="text-sm text-gray-500 mt-2">
                    Mostrando {alumnosFiltrados.length} de {alumnos.length} alumnos
                  </p>
                )}
                <label className="flex items-start gap-2 mt-4 cursor-pointer rounded-lg border border-gray-200 p-3 has-[:checked]:border-amber-400 has-[:checked]:bg-amber-50/50">
                  <input
                    type="checkbox"
                    checked={marcarSoloRecuperacion}
                    onChange={(e) => setMarcarSoloRecuperacion(e.target.checked)}
                    className="mt-1 rounded border-gray-300 text-amber-600 focus:ring-amber-500"
                  />
                  <span>
                    <span className="text-sm font-medium text-gray-800 block">Recuperar</span>
                    <span className="text-xs text-gray-600">Solo esta semana; desaparece al reiniciar semana. Si no marcás nada, es clase fija como siempre.</span>
                  </span>
                </label>
                {marcarSoloRecuperacion && alumnoSeleccionado && (() => {
                  const alum = alumnos.find((a) => a.id === alumnoSeleccionado);
                  if (!alum) return null;
                  const n = alum.clasesParaRecuperar || 0;
                  const fechaCuota = (alum.fechaVencimientoCuota || '').trim();
                  const cuotaVencidaAlum = !!fechaCuota && isCuotaVencida(fechaCuota);
                  return (
                    <div className="mt-3 rounded-lg border border-violet-200 bg-violet-50 px-3 py-3">
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <p className="text-sm font-medium text-violet-900">Clases para recuperar</p>
                          <p className="text-2xl font-bold tabular-nums text-violet-950 mt-0.5">{n}</p>
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            const nuevo = n + 1;
                            try {
                              await storageHybrid.alumnos.update(alum.id, { clasesParaRecuperar: nuevo });
                              setAlumnos((prev) =>
                                prev.map((a) =>
                                  a.id === alum.id ? { ...a, clasesParaRecuperar: nuevo } : a
                                )
                              );
                              toast.success(`Ahora tiene ${nuevo} clase${nuevo === 1 ? '' : 's'} para recuperar.`);
                            } catch (e) {
                              console.error(e);
                              toast.error('No se pudo agregar la clase para recuperar.');
                            }
                          }}
                          className="btn-secondary text-sm whitespace-nowrap min-h-[40px]"
                        >
                          + Agregar 1
                        </button>
                      </div>
                      {cuotaVencidaAlum && (
                        <p className="text-xs text-red-700 mt-2">
                          Cuota vencida ({formatDate(fechaCuota)}). La alumna no puede recuperar sola hasta regularizar; desde acá podés anotar igual.
                        </p>
                      )}
                      {n > 0 && (
                        <p className="text-xs text-violet-800 mt-2">
                          Al anotarla se descuenta 1 (le quedan {n - 1}).
                        </p>
                      )}
                      {n <= 0 && (
                        <p className="text-xs text-amber-800 mt-2">
                          No tiene clases para recuperar. Podés sumarle 1 acá y después anotarla.
                        </p>
                      )}
                    </div>
                  );
                })()}
              </div>
              <div className="flex justify-end gap-3 pt-4 border-t border-gray-200 flex-shrink-0">
                <button
                  onClick={handleCerrarModal}
                  className="btn-secondary min-h-[44px]"
                >
                  Cancelar
                </button>
                <button
                  onClick={handleGuardarAlumno}
                  disabled={!alumnoSeleccionado}
                  className="btn-primary flex items-center gap-2 min-h-[44px] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <UserPlus className="w-4 h-4" />
                  Agregar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal Horarios */}
      {showModalHorarios && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex items-end sm:items-center justify-center z-50 p-0 sm:p-4"
          data-calendario-dialog
        >
          <div className="bg-white rounded-t-2xl sm:rounded-xl shadow-xl max-w-md w-full max-h-[90vh] flex flex-col">
            <div className="p-4 sm:p-6 border-b border-gray-200 flex justify-between items-center flex-shrink-0">
              <h2 className="text-xl sm:text-2xl font-bold text-gray-900">Horarios</h2>
              <button
                type="button"
                onClick={() => setShowModalHorarios(false)}
                className="p-2 -m-2 text-gray-400 hover:text-gray-600 touch-manipulation"
                aria-label="Cerrar"
              >
                <X className="w-6 h-6" />
              </button>
            </div>
            <div className="p-4 sm:p-6 overflow-y-auto overscroll-contain">
              {!useApi() ? (
                <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-4">
                  En modo local no podés configurar horarios. Los horarios se configuran cuando la app está conectada a la base de datos (Railway).
                </p>
              ) : (
                <form onSubmit={handleSaveHorarios} className="space-y-4">
                  <p className="text-sm text-gray-600">
                    Definí en qué horarios da clases esta sucursal. En el Calendario solo aparecerán estos bloques.
                  </p>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">Mañana: desde</label>
                      <select value={horaInicioManana} onChange={(e) => setHoraInicioManana(e.target.value)} className="input-field">
                        {HORAS.map((h) => <option key={h} value={h}>{h}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">Mañana: hasta</label>
                      <select value={horaFinManana} onChange={(e) => setHoraFinManana(e.target.value)} className="input-field">
                        {HORAS.map((h) => <option key={h} value={h}>{h}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">Tarde: desde</label>
                      <select value={horaInicioTarde} onChange={(e) => setHoraInicioTarde(e.target.value)} className="input-field">
                        {HORAS.map((h) => <option key={h} value={h}>{h}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">Tarde: hasta</label>
                      <select value={horaFinTarde} onChange={(e) => setHoraFinTarde(e.target.value)} className="input-field">
                        {HORAS.map((h) => <option key={h} value={h}>{h}</option>)}
                      </select>
                    </div>
                  </div>
                  <div className="rounded-lg border border-gray-200 p-4">
                    <div className="mb-3">
                      <h3 className="text-sm font-semibold text-gray-800">Horarios no disponibles por día</h3>
                      <p className="text-xs text-gray-500 mt-1">
                        Marcá los horarios que no existen ese día. Esos casilleros se verán grisados en el calendario.
                      </p>
                    </div>
                    {todasLasHorasModal.length === 0 ? (
                      <p className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                        Ajustá primero al menos un rango de mañana o tarde.
                      </p>
                    ) : (
                      <div className="space-y-4">
                        {diasSemana.map((dia) => (
                          <div key={dia}>
                            <div className="flex items-center justify-between gap-3 mb-2">
                              <span className="text-sm font-medium text-gray-700">{DIAS_SEMANA[dia]}</span>
                              <button
                                type="button"
                                onClick={() => setHorariosNoDisponiblesPorDia((prev) => ({ ...prev, [dia]: [] }))}
                                className="text-xs text-gray-500 hover:underline"
                              >
                                Limpiar
                              </button>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              {todasLasHorasModal.map((hora) => {
                                const deshabilitado = (horariosNoDisponiblesPorDia[dia] || []).includes(hora);
                                return (
                                  <button
                                    key={`${dia}-${hora}`}
                                    type="button"
                                    onClick={() => toggleHorarioNoDisponible(dia, hora)}
                                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                                      deshabilitado
                                        ? 'bg-slate-200 text-slate-700 border-slate-300'
                                        : 'bg-white text-gray-700 border-gray-300 hover:border-primary-300'
                                    }`}
                                  >
                                    {hora}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  {horariosError && (
                    <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm">{horariosError}</div>
                  )}
                  {horariosSaved && (
                    <div className="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-lg text-sm">Horarios guardados correctamente.</div>
                  )}
                  <div className="flex gap-3 pt-2">
                    <button type="submit" disabled={horariosSaving} className="btn-primary flex items-center gap-2">
                      <Save className="w-4 h-4" />
                      {horariosSaving ? 'Guardando...' : 'Guardar horarios'}
                    </button>
                    <button type="button" onClick={() => setShowModalHorarios(false)} className="btn-secondary">Cerrar</button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modal para editar título y profesor del turno */}
      {showModalEditarTurno && turnoParaEditar && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex items-end sm:items-center justify-center z-50 p-0 sm:p-4"
          data-calendario-dialog
        >
          <div className="bg-white rounded-t-2xl sm:rounded-xl shadow-xl max-w-md w-full max-h-[90vh] flex flex-col">
            <div className="p-4 sm:p-6 border-b border-gray-200 flex justify-between items-center flex-shrink-0">
              <h2 className="text-xl sm:text-2xl font-bold text-gray-900">
                Editar Turno
              </h2>
              <button
                onClick={() => {
                  setShowModalEditarTurno(false);
                  setTurnoParaEditar(null);
                }}
                className="p-2 -m-2 text-gray-400 hover:text-gray-600 touch-manipulation"
                aria-label="Cerrar"
              >
                <X className="w-6 h-6" />
              </button>
            </div>
            <div className="p-4 sm:p-6 space-y-4 overflow-y-auto overscroll-contain">
              <div>
                <p className="text-sm text-gray-600 mb-2">
                  <strong>Día:</strong> {DIAS_SEMANA[turnoParaEditar.diaSemana]}
                </p>
                <p className="text-sm text-gray-600 mb-4">
                  <strong>Hora:</strong> {turnoParaEditar.hora}
                </p>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Título de la Clase
                </label>
                <input
                  type="text"
                  value={formDataTurno.titulo}
                  onChange={(e) => setFormDataTurno({ ...formDataTurno, titulo: e.target.value })}
                  className="input-field"
                  placeholder="Ej: Pilates Mat, Pilates con Máquinas, etc."
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Profesor
                </label>
                <select
                  value={formDataTurno.profesorId}
                  onChange={(e) => setFormDataTurno({ ...formDataTurno, profesorId: e.target.value })}
                  className="input-field"
                >
                  <option value="">Seleccionar profesor</option>
                  {profesores.map((profesor) => (
                    <option key={profesor.id} value={profesor.id}>
                      {profesor.nombre} {profesor.apellido}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-xs text-gray-500">Profe fija: se repite todas las semanas.</p>
                {(() => {
                  const r = fechaEditarTurno ? reemplazosProfe[`${fechaEditarTurno}|${turnoParaEditar.hora}`] : undefined;
                  if (!r?.planificado) return null;
                  return (
                    <p className="mt-1 text-xs font-medium text-gray-700">
                      Esta semana (grilla de profes): {r.sinClase ? 'no hay clase' : nombreProfesor(r.profesorId)}
                    </p>
                  );
                })()}
              </div>
              {useApi() && fechaEditarTurno && (
                <div
                  className={`rounded-lg border-2 p-3 space-y-3 transition-colors ${
                    reemplazoForm.activo ? 'border-blue-400 bg-blue-50' : 'border-gray-200 bg-gray-50'
                  }`}
                >
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={reemplazoForm.activo}
                      onChange={(e) =>
                        setReemplazoForm({
                          ...reemplazoForm,
                          activo: e.target.checked,
                          reemplazaProfesorId: reemplazoForm.reemplazaProfesorId || formDataTurno.profesorId,
                        })
                      }
                      className="mt-1 h-4 w-4"
                    />
                    <span>
                      <span className="block text-sm font-medium text-gray-800">
                        Reemplazar profe solo el {formatDate(fechaEditarTurno)}
                      </span>
                      <span className="block text-xs text-gray-500">No cambia el horario fijo; cuenta para las horas del mes.</span>
                    </span>
                  </label>
                  {reemplazoForm.activo && (
                    <>
                      <label className="flex items-center gap-2 text-sm text-gray-700">
                        <input
                          type="checkbox"
                          checked={reemplazoForm.sinClase}
                          onChange={(e) => setReemplazoForm({ ...reemplazoForm, sinClase: e.target.checked })}
                          className="h-4 w-4"
                        />
                        Ese día no hubo clase
                      </label>
                      {!reemplazoForm.sinClase && (
                        <>
                          <div>
                            <label className="block text-xs font-medium text-gray-700 mb-1">Da la clase</label>
                            <select
                              value={reemplazoForm.profesorId}
                              onChange={(e) => setReemplazoForm({ ...reemplazoForm, profesorId: e.target.value })}
                              className="input-field"
                            >
                              <option value="">Elegir profe…</option>
                              {[...profesores]
                                .sort((a, b) => Number(b.tipo === 'suplente') - Number(a.tipo === 'suplente'))
                                .map((p) => (
                                  <option key={p.id} value={p.id}>
                                    {p.nombre} {p.apellido}
                                    {p.tipo === 'suplente' ? ' (suplente)' : ''}
                                  </option>
                                ))}
                            </select>
                          </div>
                          <div>
                            <label className="block text-xs font-medium text-gray-700 mb-1">Reemplaza a</label>
                            <select
                              value={reemplazoForm.reemplazaProfesorId}
                              onChange={(e) => setReemplazoForm({ ...reemplazoForm, reemplazaProfesorId: e.target.value })}
                              className="input-field"
                            >
                              <option value="">—</option>
                              {profesores.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.nombre} {p.apellido}
                                </option>
                              ))}
                            </select>
                          </div>
                        </>
                      )}
                      <div>
                        <label className="block text-xs font-medium text-gray-700 mb-1">Motivo (opcional)</label>
                        <input
                          type="text"
                          value={reemplazoForm.motivo}
                          onChange={(e) => setReemplazoForm({ ...reemplazoForm, motivo: e.target.value })}
                          className="input-field"
                          placeholder="Ej: enferma, viaje, feriado…"
                          maxLength={300}
                        />
                      </div>
                    </>
                  )}
                </div>
              )}
              <button
                type="button"
                onClick={() => setFormDataTurno({ ...formDataTurno, destacado: !formDataTurno.destacado })}
                className={`w-full flex items-center gap-2 p-3 rounded-lg border-2 transition-colors ${formDataTurno.destacado ? 'border-amber-500 bg-amber-50' : 'border-gray-200 bg-gray-50 hover:border-amber-300'}`}
              >
                <Star className={`w-5 h-5 flex-shrink-0 ${formDataTurno.destacado ? 'fill-amber-500 text-amber-600' : 'text-gray-400'}`} />
                <span className="text-sm font-medium text-gray-700">Horario importante (destacado)</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  setFormDataTurno({ ...formDataTurno, bloquearRecuperar: !formDataTurno.bloquearRecuperar })
                }
                className={`w-full flex items-start gap-2 p-3 rounded-lg border-2 transition-colors text-left ${
                  formDataTurno.bloquearRecuperar
                    ? 'border-rose-500 bg-rose-50'
                    : 'border-gray-200 bg-gray-50 hover:border-rose-300'
                }`}
              >
                <Ban
                  className={`w-5 h-5 flex-shrink-0 mt-0.5 ${
                    formDataTurno.bloquearRecuperar ? 'text-rose-600' : 'text-gray-400'
                  }`}
                />
                <span>
                  <span className="block text-sm font-medium text-gray-700">
                    No disponible para recuperar
                  </span>
                  <span className="block text-xs text-gray-500 mt-0.5">
                    Aunque haya cupo, no aparece en el link de recuperar para anotarse.
                  </span>
                </span>
              </button>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Cupo (máx. alumnos por clase)
                </label>
                <input
                  type="number"
                  min={1}
                  value={cupoTurnoInput}
                  onChange={(e) => {
                    setCupoTurnoInput(e.target.value);
                    if (e.target.value !== '') {
                      setFormDataTurno({ ...formDataTurno, cupo: parseCupo(e.target.value, formDataTurno.cupo) });
                    }
                  }}
                  className="input-field"
                />
              </div>
              <div className="flex justify-end gap-3 pt-4 border-t border-gray-200 flex-shrink-0">
                <button
                  onClick={() => {
                    setShowModalEditarTurno(false);
                    setTurnoParaEditar(null);
                  }}
                  className="btn-secondary min-h-[44px]"
                >
                  Cancelar
                </button>
                <button
                  onClick={handleGuardarEdicionTurno}
                  className="btn-primary flex items-center gap-2 min-h-[44px]"
                >
                  <Save className="w-4 h-4" />
                  Guardar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal editar cupo global (solo el límite numérico por turno) */}
      {showModalAumentarCupo && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex items-end sm:items-center justify-center z-50 p-0 sm:p-4"
          data-calendario-dialog
        >
          <div className="bg-white rounded-t-2xl sm:rounded-xl shadow-xl max-w-sm w-full p-4 sm:p-6 max-h-[90vh] overflow-y-auto">
            <h2 className="text-xl font-bold text-gray-900 mb-4">Editar cupo</h2>
            <p className="text-sm text-gray-600 mb-4">
              Cambiá el cupo máximo (cantidad de lugares) para <strong>todas</strong> las clases de la grilla, por ejemplo de 6 a 8 o de 8 a 6. No se modifican anotaciones, recuperaciones ni liberaciones: solo el número de cupo de cada turno.
            </p>
            <div className="mb-4">
              <label className="block text-sm font-medium text-gray-700 mb-2">Cupo por clase</label>
              <input
                type="number"
                min={1}
                value={cupoGlobalInput}
                disabled={guardandoCupoGlobal}
                onChange={(e) => {
                  setCupoGlobalInput(e.target.value);
                  if (e.target.value !== '') {
                    setCupoGlobal(parseCupo(e.target.value, cupoGlobal));
                  }
                }}
                className="input-field"
              />
            </div>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setShowModalAumentarCupo(false)}
                className="btn-secondary"
                disabled={guardandoCupoGlobal}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void handleAumentarCupo()}
                disabled={guardandoCupoGlobal}
                className="btn-primary disabled:opacity-60"
              >
                {guardandoCupoGlobal ? 'Guardando…' : 'Guardar en todas las clases'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showModalCompartirDisponibles && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex items-end sm:items-center justify-center z-50 p-0 sm:p-4"
          data-calendario-dialog
        >
          <div className="bg-white rounded-t-2xl sm:rounded-xl shadow-xl max-w-2xl w-full max-h-[90vh] overflow-y-auto">
            <div className="p-4 sm:p-6 border-b border-gray-200 flex items-center justify-between">
              <div>
                <h2 className="text-xl font-bold text-gray-900">Compartir turnos disponibles</h2>
                <p className="text-sm text-gray-600 mt-1">Elegí días y horario para armar un mensaje listo para WhatsApp.</p>
                <p className="text-xs text-amber-700 mt-1">Las recuperaciones no se cuentan en el mensaje; si hay alguna, te avisamos abajo (solo vos lo ves).</p>
              </div>
              <button
                type="button"
                onClick={() => setShowModalCompartirDisponibles(false)}
                className="p-2 -m-2 text-gray-400 hover:text-gray-600"
                aria-label="Cerrar"
              >
                <X className="w-6 h-6" />
              </button>
            </div>

            <div className="p-4 sm:p-6 space-y-4">
              <div>
                <div className="flex items-center justify-between gap-3 mb-2">
                  <label className="block text-sm font-medium text-gray-700">Días</label>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setFormCompartirDisponibles((prev) => ({ ...prev, diasSeleccionados: diasSemana }))}
                      className="text-sm text-primary-600 hover:underline"
                    >
                      Todos los días
                    </button>
                    <button
                      type="button"
                      onClick={() => setFormCompartirDisponibles((prev) => ({ ...prev, diasSeleccionados: [] }))}
                      className="text-sm text-gray-500 hover:underline"
                    >
                      Limpiar
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {diasSemana.map((dia) => {
                    const activo = formCompartirDisponibles.diasSeleccionados.includes(dia);
                    return (
                      <button
                        key={dia}
                        type="button"
                        onClick={() => toggleDiaCompartir(dia)}
                        className={`px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${
                          activo
                            ? 'bg-primary-600 text-white border-primary-600'
                            : 'bg-white text-gray-700 border-gray-300 hover:border-primary-300'
                        }`}
                      >
                        {DIAS_SEMANA[dia]}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">Hora desde</label>
                  <select
                    value={formCompartirDisponibles.horaDesde}
                    onChange={(e) => setFormCompartirDisponibles((prev) => ({ ...prev, horaDesde: e.target.value }))}
                    className="input-field"
                  >
                    <option value="">Cualquier hora</option>
                    {todasLasHoras.map((hora) => (
                      <option key={hora} value={hora}>{hora}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">Hora hasta</label>
                  <select
                    value={formCompartirDisponibles.horaHasta}
                    onChange={(e) => setFormCompartirDisponibles((prev) => ({ ...prev, horaHasta: e.target.value }))}
                    className="input-field"
                  >
                    <option value="">Cualquier hora</option>
                    {todasLasHoras.map((hora) => (
                      <option key={hora} value={hora}>{hora}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">Mostrar en el mensaje</label>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setFormCompartirDisponibles((prev) => ({ ...prev, mostrarLugares: true }))}
                    className={`px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${
                      formCompartirDisponibles.mostrarLugares
                        ? 'bg-primary-600 text-white border-primary-600'
                        : 'bg-white text-gray-700 border-gray-300 hover:border-primary-300'
                    }`}
                  >
                    Con lugares
                  </button>
                  <button
                    type="button"
                    onClick={() => setFormCompartirDisponibles((prev) => ({ ...prev, mostrarLugares: false }))}
                    className={`px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${
                      !formCompartirDisponibles.mostrarLugares
                        ? 'bg-primary-600 text-white border-primary-600'
                        : 'bg-white text-gray-700 border-gray-300 hover:border-primary-300'
                    }`}
                  >
                    Sin lugares
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={generarMensajeTurnosDisponibles}
                  disabled={generandoDisponibles}
                  className="btn-primary min-h-[44px]"
                >
                  {generandoDisponibles ? 'Generando...' : 'Generar mensaje'}
                </button>
                <button
                  type="button"
                  onClick={copiarMensajeDisponibles}
                  className="btn-secondary min-h-[44px]"
                >
                  Copiar mensaje
                </button>
                <button
                  type="button"
                  onClick={abrirWhatsAppDisponibles}
                  className="btn-secondary min-h-[44px]"
                >
                  Abrir WhatsApp
                </button>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">Vista previa</label>
                {avisoRecuperacionesDisponibles.length > 0 && (
                  <div
                    className={`mb-3 rounded-lg border px-3 py-2.5 text-sm ${
                      avisoRecuperacionesDisponibles.some((a) => a.llena)
                        ? 'border-red-300 bg-red-50 text-red-950'
                        : 'border-amber-200 bg-amber-50 text-amber-950'
                    }`}
                  >
                    <p className="font-semibold">
                      ⚠️ Solo para vos (no va en el mensaje de WhatsApp)
                    </p>
                    <p className="mt-1 opacity-90">
                      En estos turnos hay gente recuperando. El cupo publicado no las resta, pero el aula puede estar más llena:
                    </p>
                    <ul className="mt-2 space-y-1">
                      {avisoRecuperacionesDisponibles.map((a) => (
                        <li
                          key={`${a.dia}-${a.hora}`}
                          className={`flex flex-wrap items-center gap-2 rounded-md px-2 py-1.5 ${
                            a.llena
                              ? 'bg-red-100 border border-red-300 font-semibold'
                              : 'bg-amber-100/60 border border-amber-200/80'
                          }`}
                        >
                          <span className="font-medium">
                            {a.dia} {a.hora}
                          </span>
                          <span
                            className={`tabular-nums px-1.5 py-0.5 rounded text-xs ${
                              a.llena
                                ? 'bg-red-600 text-white'
                                : 'bg-amber-200 text-amber-950'
                            }`}
                          >
                            {a.ocupacion}/{a.cupo}
                            {a.llena ? ' LLENA' : ''}
                          </span>
                          <span className="text-xs opacity-80">
                            ({a.cantidad} recuperando)
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <textarea
                  value={mensajeDisponibles}
                  readOnly
                  rows={12}
                  className="input-field min-h-[260px] resize-y"
                  placeholder="Acá va a aparecer el mensaje para compartir."
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Popup de información del alumno */}
      {showPopupAlumno && (
        <div
          ref={popupRef}
          className="fixed bg-white shadow-xl border border-gray-200 p-4 z-40 min-w-[280px] max-w-[calc(100vw-2rem)] sm:max-w-md rounded-xl sm:rounded-lg"
          style={{
            left: window.innerWidth < 640
              ? '1rem'
              : `${Math.min(showPopupAlumno.position.x, window.innerWidth - 320)}px`,
            right: window.innerWidth < 640 ? '1rem' : undefined,
            top: window.innerWidth < 640
              ? 'auto'
              : `${Math.min(showPopupAlumno.position.y + 10, window.innerHeight - 200)}px`,
            bottom: window.innerWidth < 640 ? '1rem' : undefined,
          }}
        >
          <div className="mb-3">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-bold text-gray-900 text-lg mb-1">
                {showPopupAlumno.alumno.nombre} {showPopupAlumno.alumno.apellido}
              </h3>
              {showPopupAlumno.isRecuperacion && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-amber-200 text-amber-900">
                  <RefreshCw className="w-3 h-3" />
                  Recuperación
                </span>
              )}
              {!showPopupAlumno.isRecuperacion && (showPopupAlumno.aPrueba || showPopupAlumno.alumno.aPrueba) && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-violet-200 text-violet-900">
                  <Sparkles className="w-3 h-3" />
                  A prueba
                </span>
              )}
              {showPopupAlumno.liberadaSemana && !showPopupAlumno.isRecuperacion && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-slate-200 text-slate-800">
                  Liberó esta semana
                </span>
              )}
              {esCumpleanosEnFecha(
                showPopupAlumno.alumno.fechaNacimiento,
                getFechaFromSemanaYDia(semanaVista, showPopupAlumno.diaSemana)
              ) && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-pink-100 text-pink-800">
                  <Cake className="w-3 h-3" />
                  Cumpleaños
                </span>
              )}
            </div>
            <p className="text-sm text-gray-600">DNI: {showPopupAlumno.alumno.dni}</p>
            <p className="text-xs text-gray-500 mt-1">
              Turno actual: {DIAS_SEMANA[showPopupAlumno.diaSemana]} {showPopupAlumno.hora}
            </p>
            {showPopupAlumno.liberadaSemana && !showPopupAlumno.isRecuperacion && (
              <p className="text-xs text-slate-600 mt-1">
                La liberación impacta solo esta semana; su clase fija sigue activa para las próximas.
              </p>
            )}
            <p className="text-xs font-medium mt-1">
              Fecha de vencimiento:{' '}
              {(showPopupAlumno.alumno.fechaVencimientoCuota ?? '').trim() ? (
                <span className={isCuotaVencida(showPopupAlumno.alumno.fechaVencimientoCuota) ? 'text-red-600' : isCuotaVenceHoy(showPopupAlumno.alumno.fechaVencimientoCuota) || isCuotaPorVencer(showPopupAlumno.alumno.fechaVencimientoCuota, 3) ? 'text-amber-600' : 'text-gray-700'}>
                  {formatDate(showPopupAlumno.alumno.fechaVencimientoCuota)}
                  {isCuotaVencida(showPopupAlumno.alumno.fechaVencimientoCuota) && ' (vencida)'}
                  {(isCuotaVenceHoy(showPopupAlumno.alumno.fechaVencimientoCuota) || isCuotaPorVencer(showPopupAlumno.alumno.fechaVencimientoCuota, 3)) && !isCuotaVencida(showPopupAlumno.alumno.fechaVencimientoCuota) && ' (próximos días)'}
                </span>
              ) : (
                <span className="text-gray-500">Sin fecha / pendiente de pago</span>
              )}
            </p>
            {(() => {
              const avisosPopup = avisosFicha(showPopupAlumno.alumno.fichaSalud);
              if (avisosPopup.length === 0) return null;
              return (
              <div className="mt-2 pt-2 border-t border-rose-100">
                <p className="text-xs font-medium text-rose-800 mb-1 flex items-center gap-1">
                  <HeartPulse className="w-3.5 h-3.5" />
                  Ficha de salud
                </p>
                <ul className="space-y-0.5">
                  {avisosPopup.map((aviso) => (
                    <li key={aviso.id} className="text-sm text-rose-950 leading-snug">
                      {aviso.texto}
                    </li>
                  ))}
                </ul>
              </div>
              );
            })()}
            {(showPopupAlumno.alumno.descripcion ?? '').trim() ? (
              <div className="mt-2 pt-2 border-t border-gray-100">
                <p className="text-xs font-medium text-gray-500 mb-0.5">Notas</p>
                <p className="text-sm text-gray-700 whitespace-pre-wrap">{showPopupAlumno.alumno.descripcion}</p>
              </div>
            ) : null}
          </div>

          {!showMoverAlumno ? (
            <div className="space-y-2">
              <div className="flex gap-2">
                {(() => {
                  const asistenciaActual = getAsistenciaSemana(showPopupAlumno.turnoId, showPopupAlumno.alumno.id);
                  const estadoAsistencia = asistenciaActual?.estado || null;
                  return (
                    <>
                      <button
                        onClick={() => handleMarcarAsistencia(showPopupAlumno.turnoId, showPopupAlumno.alumno.id, 'asistio')}
                        className={`flex-1 flex items-center justify-center gap-2 py-2 rounded-lg font-medium text-sm transition-colors ${
                          estadoAsistencia === 'asistio'
                            ? 'bg-green-600 text-white'
                            : 'bg-gray-100 text-gray-700 hover:bg-green-200'
                        }`}
                        title="Marcar asistió"
                      >
                        <Check className="w-5 h-5" />
                        Asistió
                      </button>
                      <button
                        onClick={() => handleMarcarAsistencia(showPopupAlumno.turnoId, showPopupAlumno.alumno.id, 'no_asistio')}
                        className={`flex-1 flex items-center justify-center gap-2 py-2 rounded-lg font-medium text-sm transition-colors ${
                          estadoAsistencia === 'no_asistio'
                            ? 'bg-red-600 text-white'
                            : 'bg-gray-100 text-gray-700 hover:bg-red-200'
                        }`}
                        title="Marcar no asistió"
                      >
                        <XCircle className="w-5 h-5" />
                        No asistió
                      </button>
                    </>
                  );
                })()}
              </div>
              {(() => {
                const asistenciaActual = getAsistenciaSemana(showPopupAlumno.turnoId, showPopupAlumno.alumno.id);
                if (asistenciaActual?.estado !== 'no_asistio') return null;
                const creditoOtorgado = asistenciaActual.creditoOtorgado === true;
                return (
                  <>
                    <div className={`px-3 py-2 rounded-lg text-xs font-medium ${creditoOtorgado ? 'bg-green-50 text-green-700 border border-green-200' : 'bg-amber-50 text-amber-700 border border-amber-200'}`}>
                      {creditoOtorgado ? 'Esta inasistencia ya tiene un crédito otorgado.' : 'Esta inasistencia no otorga crédito automáticamente.'}
                    </div>
                    <button
                      onClick={() => handleToggleCreditoInasistencia(showPopupAlumno.turnoId, showPopupAlumno.alumno.id)}
                      className={`w-full flex items-center justify-center gap-2 py-2 rounded-lg font-medium text-sm transition-colors ${
                        creditoOtorgado
                          ? 'bg-amber-100 text-amber-900 hover:bg-amber-200'
                          : 'bg-primary-600 text-white hover:bg-primary-700'
                      }`}
                    >
                      {creditoOtorgado ? 'Quitar crédito' : 'Dar crédito'}
                    </button>
                  </>
                );
              })()}
              {!showPopupAlumno.isRecuperacion && !showPopupAlumno.liberadaSemana && (
                <button
                  onClick={handleLiberarClaseSemana}
                  disabled={savingLiberacionSemana}
                  className="w-full flex items-center justify-center gap-2 py-2 rounded-lg font-medium text-sm transition-colors bg-amber-100 text-amber-900 hover:bg-amber-200 disabled:opacity-50"
                >
                  <X className="w-4 h-4" />
                  {savingLiberacionSemana ? 'Liberando...' : 'Liberar cupo esta semana'}
                </button>
              )}
              {!showPopupAlumno.isRecuperacion && showPopupAlumno.liberadaSemana && (
                <button
                  onClick={handleCancelarLiberacionSemana}
                  disabled={savingLiberacionSemana}
                  className="w-full flex items-center justify-center gap-2 py-2 rounded-lg font-medium text-sm transition-colors bg-emerald-100 text-emerald-900 hover:bg-emerald-200 disabled:opacity-50"
                >
                  <UserPlus className="w-4 h-4" />
                  {savingLiberacionSemana ? 'Restaurando...' : 'Cancelar liberación semanal'}
                </button>
              )}
              {!showPopupAlumno.isRecuperacion && (
                <button
                  onClick={() => {
                    setShowMoverAlumno(true);
                  }}
                  className="w-full btn-secondary flex items-center justify-center gap-2 text-sm"
                >
                  <Move className="w-4 h-4" />
                  Mover a otro turno
                </button>
              )}
              <button
                onClick={async () => {
                  const msg = showPopupAlumno.isRecuperacion
                    ? `¿Quitar a ${showPopupAlumno.alumno.nombre} ${showPopupAlumno.alumno.apellido} de esta recuperación?`
                    : `¿Estás seguro de que querés eliminar a ${showPopupAlumno.alumno.nombre} ${showPopupAlumno.alumno.apellido} de este turno?`;
                  const ok = await toast.confirm(msg, {
                    title: showPopupAlumno.isRecuperacion ? 'Quitar recuperación' : 'Eliminar del turno',
                    confirmText: showPopupAlumno.isRecuperacion ? 'Quitar' : 'Eliminar',
                  });
                  if (ok) {
                    handleEliminarAlumno(showPopupAlumno.turnoId, showPopupAlumno.alumno.id, showPopupAlumno.recuperacionId);
                  }
                }}
                className="w-full btn-danger flex items-center justify-center gap-2 text-sm"
              >
                <Trash2 className="w-4 h-4" />
                {showPopupAlumno.isRecuperacion ? 'Quitar de recuperación' : 'Eliminar del turno'}
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Seleccionar nuevo turno
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={turnoDestino?.diaSemana ?? ''}
                    onChange={(e) => {
                      const dia = parseInt(e.target.value);
                      if (dia >= 0 && turnoDestino) {
                        setTurnoDestino({ ...turnoDestino, diaSemana: dia });
                      } else if (dia >= 0) {
                        setTurnoDestino({ diaSemana: dia, hora: horariosManana[0] });
                      }
                    }}
                    className="input-field text-sm"
                  >
                    <option value="">Día</option>
                    {diasSemana.map((diaIndex) => (
                      <option key={diaIndex} value={diaIndex}>
                        {DIAS_SEMANA[diaIndex]}
                      </option>
                    ))}
                  </select>
                  <select
                    value={turnoDestino?.hora ?? ''}
                    onChange={(e) => {
                      const hora = e.target.value;
                      if (hora && turnoDestino) {
                        setTurnoDestino({ ...turnoDestino, hora });
                      } else if (hora) {
                        setTurnoDestino({ diaSemana: 0, hora });
                      }
                    }}
                    className="input-field text-sm"
                  >
                    <option value="">Hora</option>
                    {horariosManana.map((h) => (
                      <option key={h} value={h}>
                        {h}
                      </option>
                    ))}
                    {horariosTarde.map((h) => (
                      <option key={h} value={h}>
                        {h}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => {
                    setShowMoverAlumno(false);
                    setTurnoDestino(null);
                  }}
                  className="flex-1 btn-secondary text-sm"
                >
                  Cancelar
                </button>
                <button
                  onClick={handleMoverAlumno}
                  disabled={!turnoDestino || !turnoDestino.hora || turnoDestino.diaSemana < 0}
                  className="flex-1 btn-primary text-sm disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Mover
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default Calendario;
