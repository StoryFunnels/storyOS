import { BadRequestException, NotFoundException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../db/client';
import type { NotificationsService } from '../notifications/notifications.service';
import type { DeploymentService } from '../deployment/deployment.service';
import { ConnectionsService } from './connections.service';

/** authorizeUrl/verifyOAuthState never touch the db or notifications — a stub
 * is enough (mirrors the db-stub pattern in integrations/slack.service.test.ts).
 * listProviders reads DeploymentService.isHosted, so the stub carries it. */
function newService(isHosted = false): ConnectionsService {
  return new ConnectionsService(
    {} as Db,
    {} as NotificationsService,
    { isHosted } as DeploymentService,
  );
}

describe('ConnectionsService OAuth state (MN-252)', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = 'google-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'google-client-secret';
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.useRealTimers();
  });

  it('round-trips a signed state through authorizeUrl → verifyOAuthState', () => {
    const service = newService();
    const url = service.authorizeUrl('ws-1', 'google', 'user-1');
    const state = new URL(url).searchParams.get('state')!;

    const verified = service.verifyOAuthState(state);
    expect(verified).toEqual(
      expect.objectContaining({ ws: 'ws-1', provider: 'google', uid: 'user-1' }),
    );
  });

  it('builds the authorize URL with the client id, scopes and extra params', () => {
    const service = newService();
    const url = new URL(service.authorizeUrl('ws-1', 'google', 'user-1'));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('google-client-id');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('scope')).toContain('openid');
  });

  it('keeps Calendar write access on a dedicated provider', () => {
    const service = newService();
    const calendarUrl = new URL(service.authorizeUrl('ws-1', 'google-calendar', 'user-1'));
    const youtubeUrl = new URL(service.authorizeUrl('ws-1', 'google', 'user-1'));

    expect(calendarUrl.searchParams.get('scope')).toContain(
      'https://www.googleapis.com/auth/calendar',
    );
    expect(calendarUrl.searchParams.get('include_granted_scopes')).toBe('true');
    expect(youtubeUrl.searchParams.get('scope')).not.toContain(
      'https://www.googleapis.com/auth/calendar',
    );
  });

  it('rejects an unknown provider', () => {
    const service = newService();
    expect(() => service.authorizeUrl('ws-1', 'not-a-provider', 'user-1')).toThrow(
      NotFoundException,
    );
  });

  it('rejects a provider that does not support OAuth (e.g. apify)', () => {
    const service = newService();
    expect(() => service.authorizeUrl('ws-1', 'apify', 'user-1')).toThrow(NotFoundException);
  });

  it('rejects starting OAuth when the server has no client id/secret configured', () => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    const service = newService();
    expect(() => service.authorizeUrl('ws-1', 'google', 'user-1')).toThrow(NotFoundException);
  });

  it('rejects a tampered state (flipped signature byte)', () => {
    const service = newService();
    const url = service.authorizeUrl('ws-1', 'google', 'user-1');
    const state = new URL(url).searchParams.get('state')!;
    const dot = state.lastIndexOf('.');
    const data = state.slice(0, dot);
    const sig = state.slice(dot + 1);
    const tamperedSig = sig.slice(0, -1) + (sig.endsWith('a') ? 'b' : 'a');
    expect(service.verifyOAuthState(`${data}.${tamperedSig}`)).toBeNull();
  });

  it('rejects a state whose payload was tampered with (workspace swap)', () => {
    const service = newService();
    const url = service.authorizeUrl('ws-1', 'google', 'user-1');
    const state = new URL(url).searchParams.get('state')!;
    const dot = state.lastIndexOf('.');
    const payload = JSON.parse(Buffer.from(state.slice(0, dot), 'base64url').toString('utf8'));
    const tamperedData = Buffer.from(
      JSON.stringify({ ...payload, ws: 'someone-elses-workspace' }),
    ).toString('base64url');
    // Re-using the original (now-mismatched) signature — this is exactly what
    // an attacker who can't compute a valid HMAC would try.
    expect(service.verifyOAuthState(`${tamperedData}.${state.slice(dot + 1)}`)).toBeNull();
  });

  it('rejects a missing or malformed state', () => {
    const service = newService();
    expect(service.verifyOAuthState(undefined)).toBeNull();
    expect(service.verifyOAuthState('')).toBeNull();
    expect(service.verifyOAuthState('not-a-real-state')).toBeNull();
  });

  it('rejects an expired state (older than 10 minutes)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const service = newService();
    const url = service.authorizeUrl('ws-1', 'google', 'user-1');
    const state = new URL(url).searchParams.get('state')!;

    vi.setSystemTime(new Date('2026-01-01T00:11:00Z')); // +11 minutes
    expect(service.verifyOAuthState(state)).toBeNull();
  });
});

describe('ConnectionsService.listProviders — tiers + availability (#345/#346)', () => {
  const ORIGINAL_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  type Row = {
    id: string;
    tier: string;
    availability: string;
    auth_kind: string;
    oauth?: { configured: boolean };
  };
  const byId = (data: Row[], id: string) => data.find((p) => p.id === id)!;

  it('classifies every registered provider by tier (#346)', () => {
    const data = newService().listProviders().data as unknown as Row[];
    const tiers = Object.fromEntries(data.map((p) => [p.id, p.tier]));
    expect(tiers).toMatchObject({
      apify: 'api_key',
      airtable: 'api_key',
      clickup: 'api_key',
      monday: 'api_key',
      asana: 'api_key',
      trello: 'api_key',
      notion: 'api_key',
      resend: 'api_key',
      smtp: 'api_key',
      http: 'api_key',
      shopify: 'api_key',
      google: 'oauth_managed',
      'google-calendar': 'oauth_managed',
    });
    // Nothing is left unclassified.
    expect(data.every((p) => ['api_key', 'oauth_managed', 'hosted_only'].includes(p.tier))).toBe(true);
  });

  it('api_key providers are always connectable, in either deployment mode', () => {
    for (const isHosted of [true, false]) {
      const data = newService(isHosted).listProviders().data as unknown as Row[];
      for (const id of ['apify', 'airtable', 'clickup', 'monday', 'notion', 'asana', 'trello', 'resend', 'smtp', 'http', 'shopify']) {
        expect(byId(data, id).availability, `${id} @ hosted=${isHosted}`).toBe('connectable');
      }
    }
  });

  it('oauth_managed self-managed + env absent ⇒ operator_config (not the cloud upsell)', () => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    const data = newService(false).listProviders().data as unknown as Row[];
    expect(byId(data, 'google').availability).toBe('operator_config');
    expect(byId(data, 'google-calendar').availability).toBe('operator_config');
    expect(byId(data, 'google').oauth?.configured).toBe(false);
  });

  it('oauth_managed self-managed + env present ⇒ connectable', () => {
    process.env.GOOGLE_CLIENT_ID = 'id';
    process.env.GOOGLE_CLIENT_SECRET = 'secret';
    const data = newService(false).listProviders().data as unknown as Row[];
    expect(byId(data, 'google').availability).toBe('connectable');
    expect(byId(data, 'google').oauth?.configured).toBe(true);
  });

  it('oauth_managed hosted + env absent ⇒ connectable (managed app)', () => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    const data = newService(true).listProviders().data as unknown as Row[];
    expect(byId(data, 'google').availability).toBe('connectable');
  });
});

/**
 * #348 — the connect flow must never accept a per-user OAuth-app / client-secret
 * / API-key entry for a Tier B (`oauth_managed`) provider. The web app already
 * expresses this (an oauth2 provider only ever gets the OAuth authorize redirect,
 * never a key-entry dialog — settings/connections/page.tsx), but the guarantee is
 * enforced server-side too: create() is the only per-user credential-submission
 * path, and it refuses every oauth2 provider. These tests pin that guard so a
 * future refactor can't quietly reopen a "paste your Google client id/secret here"
 * hole for self-hosters.
 */
describe('ConnectionsService.create — Tier B rejects per-user credential entry (#348)', () => {
  const ORIGINAL_ENV = { ...process.env };
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it.each(['google', 'google-calendar'])(
    'refuses a direct create for the oauth_managed provider %s',
    async (provider) => {
      const service = newService();
      // Even a body stuffed with everything an operator might be tempted to
      // expose per-user (an api key AND an OAuth app's id/secret) is refused —
      // the only route in is the operator-configured OAuth handshake.
      await expect(
        service.create(
          'ws-1',
          {
            provider,
            name: 'X',
            auth: { api_key: 'k', client_id: 'id', client_secret: 'secret' },
          },
          'user-1',
        ),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.create('ws-1', { provider, name: 'X', auth: {} }, 'user-1'),
      ).rejects.toThrow(/OAuth/i);
    },
  );

  it('still lets a Tier A api_key provider be created with a per-user key', async () => {
    const service = newService();
    // A healthy Apify /users/me response so the descriptor's healthCheck passes.
    service.fetcher = (async () => ({
      status: 200,
      json: async () => ({}),
      text: async () => '',
    })) as unknown as ConnectionsService['fetcher'];
    const inserted: Record<string, unknown>[] = [];
    (service as unknown as { db: unknown }).db = {
      insert: () => ({
        values: (v: Record<string, unknown>) => ({
          returning: async () => {
            inserted.push(v);
            return [
              {
                ...v,
                id: 'conn-1',
                createdAt: new Date(),
                lastOkAt: new Date(),
                breakerOpenUntil: null,
                status: 'active',
                scopes: [],
              },
            ];
          },
        }),
      }),
    };
    const result = await service.create(
      'ws-1',
      { provider: 'apify', name: 'My Apify', auth: { api_key: 'apify-key' } },
      'user-1',
    );
    expect(result.provider).toBe('apify');
    expect(inserted).toHaveLength(1);
  });
});
