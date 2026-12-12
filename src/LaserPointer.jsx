import React, { useEffect, useRef } from "react";

// Red laser pointer for present mode.
// The cursor becomes a glowing red dot. Moving it quickly leaves a trail that fades out;
// moving slowly shows just the dot. Clicking does nothing.
// The layer sits on top of the slide and takes the mouse, so the slide doesn't pan while you point.
const COLOR = "255, 45, 45";
const FADE_MS = 700; // how long the trail stays visible
const DOT_RADIUS = 7;
const SLOW_SPEED = 0.4; // px per ms: below this, no trail
const FAST_SPEED = 1.6; // px per ms: at or above this, full-strength trail

export default function LaserPointer({ active, onWheel }) {
  const canvasRef = useRef(null);
  const onWheelRef = useRef(onWheel);
  onWheelRef.current = onWheel;
  const state = useRef({ points: [], pos: null, overUi: false, last: null, speed: 0 });

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext("2d");
    const s = state.current;
    s.points = [];
    let raf;

    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = window.innerWidth * dpr;
      canvas.height = window.innerHeight * dpr;
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    const isUi = (e) => !!e.target?.closest?.(".presenter-hud");
    const onMove = (e) => {
      const now = performance.now();
      s.overUi = isUi(e);
      s.pos = { x: e.clientX, y: e.clientY };
      const last = s.last;
      // A pause of more than 100 ms starts a new trail instead of joining up with the old one.
      const start = !last || now - last.t > 100 || s.overUi;
      if (!start) {
        const dt = Math.max(now - last.t, 1);
        const v = Math.hypot(e.clientX - last.x, e.clientY - last.y) / dt;
        s.speed = s.speed * 0.6 + v * 0.4; // smooth out jitter
      } else {
        s.speed = 0;
      }
      const strength = Math.min(1, Math.max(0, (s.speed - SLOW_SPEED) / (FAST_SPEED - SLOW_SPEED)));
      s.points.push({ x: e.clientX, y: e.clientY, t: now, start, strength });
      s.last = { x: e.clientX, y: e.clientY, t: now };
    };
    const onLeave = () => {
      s.pos = null;
      s.last = null;
    };

    const draw = () => {
      const now = performance.now();
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

      // Trail: older parts get thinner and more transparent, then disappear.
      s.points = s.points.filter((p) => now - p.t < FADE_MS);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.shadowColor = `rgba(${COLOR}, 0.9)`;
      ctx.shadowBlur = 12;
      for (let i = 1; i < s.points.length; i++) {
        const a = s.points[i - 1];
        const b = s.points[i];
        if (b.start || b.strength <= 0) continue;
        const life = (1 - (now - b.t) / FADE_MS) * b.strength;
        ctx.strokeStyle = `rgba(${COLOR}, ${life})`;
        ctx.lineWidth = 2 + 5 * life;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }

      // The pointer dot.
      if (s.pos && !s.overUi) {
        ctx.shadowBlur = 18;
        ctx.fillStyle = `rgba(${COLOR}, 1)`;
        ctx.beginPath();
        ctx.arc(s.pos.x, s.pos.y, DOT_RADIUS, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.fillStyle = "rgba(255, 220, 220, 0.9)";
        ctx.beginPath();
        ctx.arc(s.pos.x, s.pos.y, DOT_RADIUS * 0.4, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.shadowBlur = 0;
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);

    // Two-finger trackpad drag and pinch arrive as wheel events; pass them on so the slide can move.
    const wheel = (e) => {
      e.preventDefault();
      onWheelRef.current?.(e);
    };
    canvas.addEventListener("wheel", wheel, { passive: false });

    window.addEventListener("resize", resize);
    window.addEventListener("pointermove", onMove);
    document.documentElement.addEventListener("pointerleave", onLeave);
    return () => {
      cancelAnimationFrame(raf);
      canvas.removeEventListener("wheel", wheel);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("pointerleave", onLeave);
    };
  }, [active]);

  if (!active) return null;
  return <canvas ref={canvasRef} className="laser-layer" />;
}
