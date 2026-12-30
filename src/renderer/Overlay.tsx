import { useEffect, useRef } from 'react';
import type { DrawCommand } from '../shared/types';
import { api } from './lib/api';

/**
 * Full-screen transparent canvas. Draws arrows / circles / highlights /
 * point markers in normalized 0–1000 coordinates, fading out after a TTL.
 */

interface Shape {
  cmd: Exclude<DrawCommand, { kind: 'clear' }>;
  born: number;
  ttl: number;
}

export default function Overlay() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const shapes = useRef<Shape[]>([]);

  useEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext('2d')!;
    let raf = 0;

    const resize = () => {
      canvas.width = window.innerWidth * window.devicePixelRatio;
      canvas.height = window.innerHeight * window.devicePixelRatio;
    };
    resize();
    window.addEventListener('resize', resize);

    const toPx = (nx: number, ny: number) => ({
      x: (nx / 1000) * window.innerWidth,
      y: (ny / 1000) * window.innerHeight,
    });

    const drawShape = (s: Shape, now: number) => {
      const age = now - s.born;
      const fade = Math.min(1, Math.max(0, (s.ttl - age) / 600)); // fade last 600ms
      const color = s.cmd.color ?? '#ff5c5c';
      ctx.save();
      ctx.globalAlpha = fade;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';

      switch (s.cmd.kind) {
        case 'arrow': {
          const a = toPx(s.cmd.x1, s.cmd.y1);
          const b = toPx(s.cmd.x2, s.cmd.y2);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
          const ang = Math.atan2(b.y - a.y, b.x - a.x);
          const head = 16;
          ctx.beginPath();
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(b.x - head * Math.cos(ang - 0.45), b.y - head * Math.sin(ang - 0.45));
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(b.x - head * Math.cos(ang + 0.45), b.y - head * Math.sin(ang + 0.45));
          ctx.stroke();
          break;
        }
        case 'circle': {
          const c = toPx(s.cmd.x, s.cmd.y);
          const r = (s.cmd.r / 1000) * Math.min(window.innerWidth, window.innerHeight);
          ctx.beginPath();
          ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
          ctx.stroke();
          break;
        }
        case 'highlight': {
          const c = toPx(s.cmd.x, s.cmd.y);
          const r = (s.cmd.r / 1000) * Math.min(window.innerWidth, window.innerHeight);
          const grad = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, r);
          grad.addColorStop(0, color + '55');
          grad.addColorStop(1, color + '00');
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        case 'point': {
          const c = toPx(s.cmd.x, s.cmd.y);
          const pulse = 1 + 0.25 * Math.sin(now / 160);
          ctx.beginPath();
          ctx.arc(c.x, c.y, 12 * pulse, 0, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(c.x, c.y, 4, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
      }
      ctx.restore();
    };

    const loop = (now: number) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(window.devicePixelRatio, 0, 0, window.devicePixelRatio, 0, 0);
      shapes.current = shapes.current.filter((s) => now - s.born < s.ttl);
      for (const s of shapes.current) drawShape(s, now);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    const off = api.onDraw((cmd) => {
      if (cmd.kind === 'clear') {
        shapes.current = [];
        return;
      }
      shapes.current.push({ cmd, born: performance.now(), ttl: cmd.ttlMs ?? 6000 });
    });

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      off();
    };
  }, []);

  return (
    <div className="overlay-root">
      <canvas ref={canvasRef} />
    </div>
  );
}
