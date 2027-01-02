import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import Script from 'next/script';
import { connection } from 'next/server';
import { headers } from 'next/headers';
import { preload } from 'react-dom';
import { Providers } from './providers';
import { THEME_INIT_SCRIPT } from '@/lib/theme';
import './fonts/fonts.css';
import figtreeLatin from './fonts/figtree-latin.woff2';
import { assetUrl } from '@/lib/asset-url';
import './globals.css';

/*
 * #797 — fonts are SELF-HOSTED (./fonts/fonts.css, see its README.md): no
 * `next/font/google`, so the build makes no third-party network call. The old
 * loaders declared Figtree plus the six embed families (#720); fonts.css declares the
 * same seven under the same CSS variable names, so nothing downstream changed.
 *
 * #855 — `next/font` used to emit a <link rel="preload"> for Figtree's Latin file and plain
 * @font-face does not, so on a cold load the browser met the font only when layout needed it
 * and showed the fallback face for one round trip (measured on the ticket: ~120 ms at 100 ms RTT,
 * 4-11 ms on localhost). The preload below restores it for ONLY that one file: not the family,
 * not the other six embed families, not the other subsets. It is imported (not hand-typed) so its
 * URL is the same content-hashed file the @font-face rule fetches, which makes it one request.
 */

// #566 — metadataBase resolves og:image/twitter:image on EVERY page; unset, Next fell back to 'http://localhost:3000' and a
// shared link's unfurl preview pointed at the reader's own machine. `WEB_URL` is the existing public-origin var
// (docker-compose.yml), already passed to the mcp service for the same reason — reused here, not a second source of truth.
//
// Ticket #1122 — it must be read per REQUEST, from the container's env. A static `metadata` export is evaluated at BUILD
// time for every prerendered route (/, /login, /signup, …), and one image is deployed many times, so every
// image carried whichever origin it was built with into production. `connection()` opts the routes into
// request-time rendering, so `process.env.WEB_URL` is the running container's. `||`, not `??`: an empty WEB_URL in a
// compose file must not crash every page on `new URL('')`. scripts/check-built-html.mjs starts the built server with a
// WEB_URL the build never saw and fails the build if og:image does not follow it.
export async function generateMetadata(): Promise<Metadata> {
  await connection();
  return {
    metadataBase: new URL(process.env.WEB_URL || 'http://localhost:3000'),
    title: { default: 'StoryOS — the open-source work OS', template: '%s · StoryOS' },
    description:
      'Open-source, self-hostable work OS: user-defined relational databases, boards, calendars, automations and formulas. Free forever.',
    icons: {
      icon: [
        { url: '/favicon.svg', type: 'image/svg+xml' },
        { url: '/favicon-32.png', sizes: '32x32', type: 'image/png' },
      ],
      apple: '/apple-touch-icon.png',
    },
    openGraph: {
      title: 'StoryOS — the open-source work OS',
      description: 'Databases · relations · boards · automations — self-hosted, free forever.',
      images: [{ url: '/og.png', width: 1200, height: 630 }],
      siteName: 'StoryOS',
      type: 'website',
    },
    twitter: {
      card: 'summary_large_image',
      title: 'StoryOS — the open-source work OS',
      description: 'Databases · relations · boards · automations — self-hosted, free forever.',
      images: ['/og.png'],
    },
  };
}

export const viewport = { width: 'device-width', initialScale: 1, themeColor: '#FAF7F1' };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Ticket #1340: the per-request nonce `src/proxy.ts` put on the request, handed to the client code that creates <style> elements.
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  // #855 — React's own preload API: it emits ONE <link rel="preload"> in the head and dedupes repeat calls.
  preload(assetUrl(figtreeLatin), { as: 'font', type: 'font/woff2', crossOrigin: 'anonymous' });
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Resolve + apply the saved theme before paint so there's no light flash
            (#30). next/script's beforeInteractive strategy, not a raw <script> tag —
            #486: React warns "Encountered a script tag while rendering React
            component" for the latter, because a plain <script> in the declarative
            tree is not how React expects a script to get onto the page. Script is
            built for exactly this "must run before hydration, in <head>" case; it
            still ends up as inline JS in <head> before paint, so the no-flash
            behaviour is unchanged. */}
        {/* The nonce is passed on purpose: the server put one on this inline script, the browser hides the attribute from the DOM after parsing, and a client render with no nonce prop made React report a hydration mismatch on every page in dev (Next's "1 Issue" badge). Observed by reloading /login with and without the prop. */}
        <Script id="theme-init" strategy="beforeInteractive" nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="font-sans">
        <Providers nonce={nonce}>{children}</Providers>
      </body>
    </html>
  );
}
