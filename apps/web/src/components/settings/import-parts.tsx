import { AlertTriangle } from 'lucide-react';

/** The numbered step the import screens (Airtable, ClickUp) are made of. */
export function ImportSection({ step, title, children }: { step: number; title: string; children: React.ReactNode }) {
  return (
    <section className="mt-6 border-t border-border-default pt-5">
      <h2 className="mb-2 text-body font-semibold text-ink">
        {step}. {title}
      </h2>
      {children}
    </section>
  );
}

/** A problem that must not be skimmed past: a marker and ink-coloured words, not coloured text (the same as the Linear page). */
export function ImportProblem({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="flex gap-2 text-body text-ink">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-error" aria-hidden />
      <span>{children}</span>
    </p>
  );
}
