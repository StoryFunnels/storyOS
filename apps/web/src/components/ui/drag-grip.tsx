import { forwardRef } from 'react';
import type { ButtonHTMLAttributes } from 'react';
import { GripVertical } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * The one drag grip (tickets #322, #1527, #1528).
 *
 * The sidebar's rows, the view switcher's rows and a record's fields all say "this can be dragged" with the same
 * control, so it is written once: a faint glyph that is hidden until the row is hovered or the grip is focused, and that
 * the global touch rule in `globals.css` keeps showing on a phone (it matches any `opacity-0` that a hover variant raises
 * to 100, which is why the caller's `hoverClass` must be a hover variant of `opacity-100`). It is the drag HANDLE, not
 * the row: `touch-none` here means a finger that scrolls past the grip scrolls, and a finger on the grip drags.
 *
 * The caller gives where it sits (`className`) and which hover reveals it (`hoverClass`, written out in full so Tailwind
 * sees it, e.g. `group-hover:opacity-100`). Spread dnd-kit's `attributes` and `listeners` onto it, and give it
 * `setActivatorNodeRef` so a key pressed inside the row never starts a keyboard drag.
 */
export const DragGrip = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { label: string; hoverClass: string; dragging?: boolean; iconClass?: string }
>(function DragGrip({ label, hoverClass, dragging, iconClass = 'h-3 w-3', className, ...rest }, ref) {
  return (
    <button
      type="button"
      ref={ref}
      title="Drag to reorder"
      aria-label={label}
      {...rest}
      className={cn(
        // text-faint stays: the glyph is a non-text graphic (3:1), its name is the aria-label (#706).
        'relative flex touch-none items-center justify-center rounded text-faint opacity-0 transition-opacity focus-visible:opacity-100',
        // Ticket #1532 — on a touch screen the visible button is 20x24 and a finger is wider than that. An invisible
        // extension makes the target 44x44 without moving or growing anything on screen (a pseudo-element takes
        // pointer events inside its own box). Only on a coarse pointer, so a mouse sees nothing change.
        "[@media(hover:none)_and_(pointer:coarse)]:after:absolute [@media(hover:none)_and_(pointer:coarse)]:after:-inset-x-3 [@media(hover:none)_and_(pointer:coarse)]:after:-inset-y-2.5 [@media(hover:none)_and_(pointer:coarse)]:after:content-['']",
        dragging ? 'cursor-grabbing' : 'cursor-grab',
        hoverClass,
        className,
      )}
    >
      <GripVertical className={iconClass} />
    </button>
  );
});
