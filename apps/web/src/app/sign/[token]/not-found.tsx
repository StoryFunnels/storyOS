import { PublicNotFound } from '@/components/quill/not-found-view';

/** Ticket #1440 (after #1291) — a revoked, expired, rotated or unknown signing link: one page, the shared Quill 404, no app shell. */
export default function NotFound() {
  return (
    <main className="min-h-screen bg-app">
      <PublicNotFound />
    </main>
  );
}
