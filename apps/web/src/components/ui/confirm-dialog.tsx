'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { registerDiscardConfirm } from '@/lib/discard-confirm';
import type { ReactNode } from 'react';
import { Dialog, DialogContent } from './dialog';
import { Button } from './button';
import { Input } from './input';
import { TypedConfirmName } from './typed-confirm-name';

interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Style the confirm button as destructive (deletes). */
  danger?: boolean;
  /**
   * #417 — require the user to TYPE this string before the confirm button works.
   *
   * The strength of a guard should match the blast radius, and that rule has to
   * live in one place or it becomes a per-menu judgement call. A plain dialog is
   * one keystroke from a slip; typing a name cannot be done by accident.
   *
   * Reserve it for actions that destroy data the trash cannot recover — deleting
   * a space (which hard-cascades every database and record inside it) or a
   * populated database. An empty container does not need it; asking for ceremony
   * where nothing is at stake is how people learn to type the name without
   * reading the sentence above it.
   */
  requireTyped?: string;
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn | null>(null);

/**
 * App-wide styled replacement for window.confirm (#45). Mounted once at the root so
 * any component OR hook can call `const confirm = useConfirm()` and `await confirm(...)`
 * — same promise ergonomics as the native API, without the ugly browser popup.
 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [opts, setOpts] = useState<ConfirmOptions | null>(null);
  const [typed, setTyped] = useState('');
  const resolver = useRef<((value: boolean) => void) | null>(null);
  // Ticket #1221: the confirm is opened from code (no Trigger), so Radix has nowhere to return focus. Remember the opener and hand it back.
  const opener = useRef<HTMLElement | null>(null);

  const confirm = useCallback<ConfirmFn>((options) => {
    setTyped('');
    opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    setOpts(options);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  // #962 — Back on a form with unsaved edits asks through this same dialog.
  useEffect(() => registerDiscardConfirm(confirm), [confirm]);

  const settle = useCallback((result: boolean) => {
    resolver.current?.(result);
    resolver.current = null;
    setOpts(null);
  }, []);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Dialog open={opts !== null} onOpenChange={(open) => !open && settle(false)}>
        {opts && (
          <DialogContent
            title={opts.title}
            onCloseAutoFocus={(event) => {
              const el = opener.current;
              opener.current = null;
              if (el?.isConnected) {
                event.preventDefault();
                el.focus();
              }
            }}
          >
            {opts.message && (
              // A blank line in the message is a paragraph break (ticket #1478): one <p> would run the paragraphs together.
              <div className="mb-5 flex flex-col gap-2 text-reading text-muted">
                {opts.message.split('\n\n').map((para) => (
                  <p key={para}>{para}</p>
                ))}
              </div>
            )}
            {opts.requireTyped && (
              <div className="mb-5">
                <div className="mb-2">
                  <TypedConfirmName name={opts.requireTyped} />
                </div>
                <Input
                  autoFocus
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  aria-label={`Type ${opts.requireTyped} to confirm`}
                  size="sm"
                  className="w-full"
                  autoComplete="off"
                />
                {/* #801 — a non-matching non-empty attempt must say so; the button
                    silently staying disabled gave no signal a case/space mismatch
                    was the reason. */}
                {typed.trim().length > 0 && typed.trim() !== opts.requireTyped.trim() && (
                  <p className="mt-1.5 text-label text-error">Doesn&rsquo;t match — check spelling and capitalization.</p>
                )}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => settle(false)}>
                {opts.cancelLabel ?? 'Cancel'}
              </Button>
              <Button
                variant={opts.danger ? 'destructive' : 'primary'}
                size="sm"
                /* autoFocus goes to the INPUT when one is required — focusing the
                   destructive button and letting Enter fire it would undo the
                   whole point of asking. */
                autoFocus={!opts.requireTyped}
                disabled={Boolean(opts.requireTyped) && typed.trim() !== (opts.requireTyped ?? '').trim()}
                onClick={() => settle(true)}
              >
                {opts.confirmLabel ?? 'Confirm'}
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </ConfirmContext.Provider>
  );
}

/** Get the imperative confirm() — resolves true if the user confirms, false otherwise. */
export function useConfirm(): ConfirmFn {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error('useConfirm must be used within <ConfirmProvider>');
  return ctx;
}
