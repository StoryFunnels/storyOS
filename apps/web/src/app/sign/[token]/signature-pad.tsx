'use client';

import { useEffect, useRef } from 'react';
import { hasInk } from '@/components/sign/model';

/** The drawn half of "Type | Draw". A mouse, a finger or a pen; the page does not scroll while a finger is on the pad. */
export function SignaturePad({ onChange }: { onChange: (png: string | null) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const { width, height } = c.getBoundingClientRect();
    c.width = Math.round(width * dpr);
    c.height = Math.round(height * dpr);
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // A signature is dark ink whatever the theme: the PNG goes onto a white page in the sealed PDF.
    ctx.strokeStyle = '#111827';
  }, []);

  const at = (e: React.PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const finish = () => {
    if (!drawing.current) return;
    drawing.current = false;
    const c = canvas.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    const ink = hasInk(ctx.getImageData(0, 0, c.width, c.height).data);
    onChange(ink ? c.toDataURL('image/png') : null);
  };

  return (
    <div className="relative">
      <canvas
        ref={canvas}
        aria-label="Draw your signature here"
        className="h-[110px] w-full touch-none rounded-lg border-[1.5px] border-dashed border-border-strong bg-white [color-scheme:light]"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drawing.current = true;
          const ctx = canvas.current!.getContext('2d')!;
          const p = at(e);
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          // A tap leaves a dot, so the first point is drawn too.
          ctx.lineTo(p.x + 0.01, p.y + 0.01);
          ctx.stroke();
        }}
        onPointerMove={(e) => {
          if (!drawing.current) return;
          const ctx = canvas.current!.getContext('2d')!;
          const p = at(e);
          ctx.lineTo(p.x, p.y);
          ctx.stroke();
        }}
        onPointerUp={finish}
        onPointerCancel={finish}
      />
      <button
        type="button"
        onClick={() => {
          const c = canvas.current;
          c?.getContext('2d')?.clearRect(0, 0, c.width, c.height);
          onChange(null);
        }}
        className="absolute bottom-1.5 right-2 rounded px-1.5 py-0.5 text-label text-muted hover:text-ink"
      >
        Clear
      </button>
    </div>
  );
}
