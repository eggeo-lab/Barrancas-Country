import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LOTS, ROAD_PATHS, PLAN_TRANSFORM } from '../../data/masterplan';
import aerialBg from '../../assets/images/masterplan-aerial.jpg';
import { STATUS_META, fmtArea } from './statusUtils';

const CANVAS = { x: 0, y: 0, w: 1600, h: 950 };
const MOVE_THRESHOLD = 4; // px de tolerancia antes de considerar que fue un arrastre, no un tap
const MIN_W = 400; // ancho mínimo del viewBox (zoom máximo)
const ASPECT = CANVAS.h / CANVAS.w;
const EASE = 0.2; // fracción del camino que recorre la animación por frame (más alto = más rápido)
const WHEEL_SPEED = 0.0025; // sensibilidad de Ctrl + rueda / pellizco en touchpad

export default function MasterplanMap({ statuses, activeFilter, selected, onSelect }) {
  const [vb, setVb] = useState({ ...CANVAS });
  const [tooltip, setTooltip] = useState(null);
  const [wheelHint, setWheelHint] = useState(null); // texto del aviso "Ctrl + rueda"
  const viewportRef = useRef(null);
  const dragState = useRef(null);
  const pointers = useRef(new Map()); // dedos/punteros activos: pointerId -> {x, y}
  const pinchState = useRef(null);
  const vbRef = useRef(vb); // vista actual, legible desde el loop de animación
  const targetRef = useRef(null); // vista hacia la que se está animando
  const rafRef = useRef(0);
  const hintTimer = useRef(0);

  const clampVB = useCallback((box) => {
    const w = Math.min(box.w, CANVAS.w);
    const h = Math.min(box.h, CANVAS.h);
    const maxX = CANVAS.x + CANVAS.w - w;
    const maxY = CANVAS.y + CANVAS.h - h;
    return {
      w,
      h,
      x: Math.min(Math.max(box.x, CANVAS.x), maxX),
      y: Math.min(Math.max(box.y, CANVAS.y), maxY),
    };
  }, []);

  // Fija la vista al instante (arrastre y pinch, que siguen al dedo/mouse).
  const applyVb = useCallback((box) => {
    vbRef.current = box;
    setVb(box);
  }, []);

  const stopAnimation = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
    targetRef.current = null;
  }, []);

  // Zoom suave: cada frame la vista recorre una fracción del camino hacia el destino
  // (frena al llegar). Si llegan más pasos de rueda en el medio, solo cambia el destino,
  // así varios pasos seguidos se ven como un único movimiento continuo.
  const step = useCallback(() => {
    function tick() {
      const cur = vbRef.current;
      const t = targetRef.current;
      if (!t) return;
      if (Math.abs(t.w - cur.w) < 0.5 && Math.abs(t.x - cur.x) < 0.5 && Math.abs(t.y - cur.y) < 0.5) {
        applyVb(t);
        rafRef.current = 0;
        targetRef.current = null;
        return;
      }
      const w = cur.w + (t.w - cur.w) * EASE;
      applyVb({
        x: cur.x + (t.x - cur.x) * EASE,
        y: cur.y + (t.y - cur.y) * EASE,
        w,
        h: w * ASPECT,
      });
      rafRef.current = requestAnimationFrame(tick);
    }
    tick();
  }, [applyVb]);

  const animateTo = useCallback(
    (box) => {
      targetRef.current = clampVB(box);
      if (!rafRef.current) rafRef.current = requestAnimationFrame(step);
    },
    [clampVB, step]
  );

  // Zoom manteniendo fijo el punto del plano que está en (fx, fy), en fracciones
  // del ancho/alto visible (0.5, 0.5 = centro). factor < 1 acerca, > 1 aleja.
  const zoomAt = useCallback(
    (factor, fx = 0.5, fy = 0.5) => {
      const base = targetRef.current ?? vbRef.current;
      const nw = Math.max(MIN_W, Math.min(CANVAS.w, base.w * factor));
      const px = base.x + fx * base.w;
      const py = base.y + fy * base.h;
      animateTo({ x: px - fx * nw, y: py - fy * nw * ASPECT, w: nw, h: nw * ASPECT });
    },
    [animateTo]
  );

  const zoom = (factor) => zoomAt(factor);
  const resetView = () => animateTo({ ...CANVAS });

  // Ctrl/⌘ + rueda (y el pellizco del touchpad, que llega como Ctrl + rueda) hace zoom
  // sobre el cursor. La rueda sola sigue scrolleando la página y muestra un aviso.
  // Listener nativo porque React registra "wheel" como pasivo y no deja preventDefault.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) {
        const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
        setWheelHint(`Usá ${isMac ? '⌘' : 'Ctrl'} + rueda del mouse para acercar o alejar`);
        clearTimeout(hintTimer.current);
        hintTimer.current = setTimeout(() => setWheelHint(null), 1500);
        return;
      }
      e.preventDefault();
      setWheelHint(null);
      const rect = el.getBoundingClientRect();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY; // líneas → px
      const factor = Math.min(2, Math.max(0.5, Math.exp(delta * WHEEL_SPEED)));
      zoomAt(factor, (e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      clearTimeout(hintTimer.current);
      cancelAnimationFrame(rafRef.current);
    };
  }, [zoomAt]);

  // Selección resuelta a partir del elemento donde arrancó el gesto (pointerdown),
  // no del evento "click" del navegador: al usar setPointerCapture para poder
  // arrastrar el mapa, el click posterior puede quedar retargeteado al
  // contenedor y perderse el lote específico que se tocó.
  const onPointerDown = (e) => {
    stopAnimation(); // si el usuario agarra el plano, manda el gesto sobre la animación
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    e.currentTarget.setPointerCapture(e.pointerId);

    // Segundo dedo: arranca el pinch-to-zoom y se cancela el arrastre/tap en curso.
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const rect = viewportRef.current.getBoundingClientRect();
      const midX = (a.x + b.x) / 2 - rect.left;
      const midY = (a.y + b.y) / 2 - rect.top;
      const start = vbRef.current;
      pinchState.current = {
        dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        vb: { ...start },
        // Punto del plano que queda bajo el centro de los dos dedos
        px: start.x + (midX / rect.width) * start.w,
        py: start.y + (midY / rect.height) * start.h,
      };
      dragState.current = null;
      setTooltip(null);
      return;
    }
    if (pointers.current.size > 2) return;

    const lotEl = e.target.closest?.('[data-lot-id]');
    dragState.current = {
      startX: e.clientX,
      startY: e.clientY,
      vb: { ...vbRef.current },
      moved: false,
      lotId: lotEl ? lotEl.getAttribute('data-lot-id') : null,
    };
  };

  const onPointerMove = (e) => {
    if (!viewportRef.current) return;

    if (pointers.current.has(e.pointerId)) {
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (pinchState.current && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const rect = viewportRef.current.getBoundingClientRect();
      const p = pinchState.current;
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const nw = Math.max(MIN_W, Math.min(CANVAS.w, p.vb.w * (p.dist / dist)));
      const nh = nw * ASPECT;
      const midX = (a.x + b.x) / 2 - rect.left;
      const midY = (a.y + b.y) / 2 - rect.top;
      applyVb(
        clampVB({
          x: p.px - (midX / rect.width) * nw,
          y: p.py - (midY / rect.height) * nh,
          w: nw,
          h: nh,
        })
      );
      return;
    }

    if (dragState.current) {
      const dx = e.clientX - dragState.current.startX;
      const dy = e.clientY - dragState.current.startY;
      if (Math.abs(dx) > MOVE_THRESHOLD || Math.abs(dy) > MOVE_THRESHOLD) {
        dragState.current.moved = true;
      }
      if (dragState.current.moved) {
        const rect = viewportRef.current.getBoundingClientRect();
        const scale = dragState.current.vb.w / rect.width;
        applyVb(
          clampVB({
            x: dragState.current.vb.x - dx * scale,
            y: dragState.current.vb.y - dy * scale,
            w: dragState.current.vb.w,
            h: dragState.current.vb.h,
          })
        );
      }
    }

    const lotEl = e.target.closest?.('[data-lot-id]');
    if (lotEl) {
      const lot = LOTS.find((l) => l.id === lotEl.getAttribute('data-lot-id'));
      const rect = viewportRef.current.getBoundingClientRect();
      setTooltip({ lot, x: e.clientX - rect.left, y: e.clientY - rect.top });
    } else {
      setTooltip(null);
    }
  };

  const onPointerUp = (e) => {
    pointers.current.delete(e.pointerId);

    if (pinchState.current) {
      if (pointers.current.size < 2) {
        pinchState.current = null;
        // Si queda un dedo apoyado, sigue arrastrando desde la vista actual (sin saltos y sin seleccionar).
        const rest = [...pointers.current.values()][0];
        dragState.current = rest
          ? { startX: rest.x, startY: rest.y, vb: { ...vbRef.current }, moved: true, lotId: null }
          : null;
      }
      return;
    }

    if (dragState.current && !dragState.current.moved) {
      onSelect(dragState.current.lotId);
    }
    dragState.current = null;
  };

  const onPointerCancel = (e) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinchState.current = null;
    dragState.current = null;
  };

  const lotsWithMeta = useMemo(
    () =>
      LOTS.map((l) => ({
        ...l,
        status: statuses[l.id],
        match: activeFilter === 'all' || statuses[l.id] === activeFilter,
      })),
    [statuses, activeFilter]
  );

  return (
    <div
      ref={viewportRef}
      className="relative w-full aspect-[16/9.5] bg-[#0f1c13] rounded-sm overflow-hidden touch-none select-none cursor-grab active:cursor-grabbing"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onPointerLeave={() => setTooltip(null)}
    >
      <svg viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`} className="w-full h-full">
        <defs>
          <linearGradient id="roadFill" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#d9cead" />
            <stop offset="100%" stopColor="#c3b489" />
          </linearGradient>
        </defs>

        <image
          x="0"
          y="0"
          width="2048"
          height="1125"
          preserveAspectRatio="none"
          pointerEvents="none"
          transform="matrix(1.061447 -0.164491 -0.020944 1.155442 -217.223 12.209)"
          href={aerialBg}
        />

        <g transform={PLAN_TRANSFORM}>
          <g>
            {ROAD_PATHS.map((d, i) => (
              <path
                key={i}
                d={d}
                fill="url(#roadFill)"
                stroke="#9c8f6c"
                strokeWidth="1.4"
                strokeOpacity="0.6"
              />
            ))}
          </g>

          <g>
            {lotsWithMeta.map((lot) => (
              <path
                key={lot.id}
                data-lot-id={lot.id}
                d={lot.d}
                fill={STATUS_META[lot.status].color}
                fillOpacity={lot.match ? (selected === lot.id ? 0.92 : 0.72) : 0.18}
                stroke={selected === lot.id ? '#f6f2e6' : '#2c2013'}
                strokeWidth={selected === lot.id ? 2.2 : 0.8}
                strokeOpacity={selected === lot.id ? 0.95 : 0.5}
                className="cursor-pointer transition-[fill-opacity] duration-150"
              />
            ))}
          </g>

          <g pointerEvents="none">
            {lotsWithMeta.map((lot) => (
              <g key={lot.id} opacity={lot.match ? 1 : 0.25}>
                <text
                  x={lot.cx}
                  y={lot.cy - 3}
                  textAnchor="middle"
                  fontSize="11"
                  fontFamily="'Jost', sans-serif"
                  fill="#f6f2e6"
                  style={{ paintOrder: 'stroke', stroke: '#16281b', strokeWidth: 2.5 }}
                >
                  {lot.num}
                </text>
                <text
                  x={lot.cx}
                  y={lot.cy + 9}
                  textAnchor="middle"
                  fontSize="8.5"
                  fontFamily="'Jost', sans-serif"
                  fill="#e8e3d2"
                  style={{ paintOrder: 'stroke', stroke: '#16281b', strokeWidth: 2 }}
                >
                  {fmtArea(lot.area)}
                </text>
              </g>
            ))}
          </g>
        </g>
      </svg>

      {tooltip && (
        <div
          className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-[calc(100%+10px)] whitespace-nowrap rounded bg-forest-dark/95 border border-gold/30 px-3 py-2 text-xs text-cream shadow-lg"
          style={{ left: tooltip.x, top: tooltip.y }}
        >
          <b className="text-gold">{tooltip.lot.id}</b> · {fmtArea(tooltip.lot.area)}
          <br />
          <span
            className="inline-block mt-1 rounded-full px-2 py-0.5 text-[10px]"
            style={{ background: STATUS_META[statuses[tooltip.lot.id]].color, color: '#16281b' }}
          >
            {STATUS_META[statuses[tooltip.lot.id]].label}
          </span>
        </div>
      )}

      {/* Aviso cuando se usa la rueda sin Ctrl/⌘ (la página sigue scrolleando normal). */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-forest-dark/50 transition-opacity duration-300 ${
          wheelHint ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <p className="rounded-full bg-forest-dark/95 border border-gold/30 px-5 py-2.5 text-sm text-cream shadow-lg">
          {wheelHint}
        </p>
      </div>

      {/* Controles de zoom (mobile y PC). Animan la vista con zoom()/resetView(). */}
      <div className="absolute bottom-3 right-3 z-20 flex flex-col gap-2">
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => zoom(1 / 1.4)}
          aria-label="Acercar plano"
          className="cursor-pointer w-10 h-10 rounded-full bg-forest-dark/95 border border-gold/40 text-cream text-lg leading-none flex items-center justify-center shadow-lg hover:border-gold active:bg-forest"
        >
          +
        </button>
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => zoom(1.4)}
          aria-label="Alejar plano"
          className="cursor-pointer w-10 h-10 rounded-full bg-forest-dark/95 border border-gold/40 text-cream text-lg leading-none flex items-center justify-center shadow-lg hover:border-gold active:bg-forest"
        >
          −
        </button>
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={resetView}
          aria-label="Restablecer zoom"
          className="cursor-pointer w-10 h-10 rounded-full bg-forest-dark/95 border border-gold/40 text-cream text-[10px] tracking-wide flex items-center justify-center shadow-lg hover:border-gold active:bg-forest"
        >
          100%
        </button>
      </div>
    </div>
  );
}
