import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSecretKey } from './redact-secrets';

/**
 * The structural guard behind `redactSecrets` (see that file's header).
 *
 * `redactSecrets` matches secret keys by *pattern*, which covers every naming
 * shape we use today but cannot prove it covers the next one. So this test casts
 * a deliberately **wider and dumber** net over the sources that define settings /
 * config blobs — any declared property whose name contains a word like `secret`,
 * `token`, `key`, `auth`, `pat`, `private`, `session`, `cookie` — and demands that
 * each hit is either:
 *
 *   1. redacted by `isSecretKey`, or
 *   2. listed in DECLARED_SAFE below, with a reason.
 *
 * The two nets are intentionally *different*: if this test reused the production
 * pattern it would be circular and prove nothing. The wide net over-matches on
 * purpose, and the cost of over-matching is one line here.
 *
 * The property this buys: **adding a secret-shaped field to an integration config
 * and shipping it is a failing test, not a silent leak.** That is the bug class
 * that let `github.webhook_secret` reach `GET /workspaces/:ws` in plaintext — the
 * exact-name denylist simply did not know about it, and nothing complained.
 *
 * The directories are globbed, not enumerated file-by-file, so a brand new
 * integration file is swept the day it lands.
 */
/** Walk up to the workspace root, so the scan works from any cwd vitest is run in. */
function repoRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    dir = dirname(dir);
  }
  throw new Error('workspace root not found — the redaction guard cannot scan');
}
const REPO_ROOT = repoRoot();

/** Where settings / config blobs and their zod schemas are declared. */
const SCANNED_DIRS = [
  'apps/api/src/integrations',
  'apps/api/src/webhooks',
  'apps/api/src/automations',
  'apps/api/src/agents',
  'apps/api/src/workspaces',
  'packages/schemas/src',
];

/** The wide net. Any of these words *anywhere* in a property name is a suspect. */
const SUSPECT_WORD =
  /^(secret|secrets|token|tokens|key|keys|password|passwd|passphrase|credential|credentials|auth|authorization|pat|bearer|signature|signing|private|cert|certificate|session|cookie|apikey)$/;

/**
 * Secret-*shaped* names that are deliberately not redacted. Every entry needs a
 * reason, and the test below fails if an entry stops being reachable or becomes
 * covered — a stale exemption is how a denylist rots.
 */
const DECLARED_SAFE: Record<string, string> = {
  // NB `has_token` / `has_webhook_secret` are *not* listed: `isSecretKey` matches
  // them on the `*_token` / `*_secret` tail, and it is the boolean *value* that
  // spares them at redaction time. They are covered, not exempted.
  monthlyTokenBudget: "ticket #1517 — the agent's monthly LLM-token budget (a number a person sets), not a credential",
  monthly_token_budget: "ticket #1517 — the agent's monthly LLM-token budget (a number a person sets), not a credential",
  needs_signature: "ticket #1517 — a BOOLEAN on an agent's contract: whether a change waits for a person to sign it. 'signature' here is the contract's, not a cryptographic one",
  awaiting_signature: "ticket #1517 — a BOOLEAN on an agent's personality: it differs from the signed contract and waits for a person to sign. Not a credential",
  key: "a Linear team's key (`ENG`), an identifier, not a credential",
  sourceKey: "ticket #1130 — the idempotency key of a wake's cause (`mention:<comment id>:<agent id>`, `approval:<id>`): it makes a REPLAYED event harmless and is not a credential. It lives on the agent_wakes row and in code, never in a settings or config blob",
  tokens_in: "ticket #1133 — LLM token COUNTS on a Run record (a number the tool reported), not a credential",
  tokens_out: "ticket #1133 — LLM token COUNTS on a Run record (a number the tool reported), not a credential",
  session_id: "ticket #1133 — the coding tool's own conversation id on a Run record, kept for diagnosis; it grants nothing and is never a login",
  system_key: "ticket #1063 — which system database a row is ('agents', 'agent_runs', ...): an identifier, not a credential",
  team_keys: 'Linear team identifiers — the non-secret sibling of api_key',
  team_key: "ticket #1390 — one Linear team's identifier (e.g. 'ENG') on the status outbox: not a credential",
  allow_private_teams: "ticket #1367 — a BOOLEAN switch on the Linear config: whether a PRIVATE Linear team may be imported. 'private' here is Linear's visibility word, not a private key",
  private: "ticket #1367 — Linear's `Team.private` visibility flag (a boolean read from Linear), not a private key",
  private_teams: "ticket #1367 — the import report's list of private teams (key, space id, grant counts): visibility bookkeeping, no credential",
  has_key: 'a presence BOOLEAN on the Linear config response (#906) — it reports that a key is stored and never carries the key',
  // packages/schemas/src/record-values.ts (#230) — upsertRecordSchema's
  // key_field names WHICH FIELD to match on (an api_name, e.g. "email"), not
  // a credential. Never flows through redactSecrets at all: it's a request
  // body field for the upsert endpoint, not a stored settings/config blob.
  key_field: 'ticket #230 — the api_name of the field an upsert matches on, not a credential',
  // packages/schemas/src/fields.ts (#230) — create_record action's own
  // upsert.key_field_id: the SAME "which field to match on" reference as
  // key_field above, just an id instead of an api_name (this one is a
  // stored automation config, not a request body, so it needs the id form)
  // and stored inside an automation rule's config, not a credential.
  key_field_id: 'ticket #230 — the field id an automation upsert matches on, not a credential',
  // apps/api/src/integrations/linear-source-adapter.ts (MN-236) — the
  // migration-framework SourceAdapter's `LinearSourceConfig.teamKeys`, the same
  // non-secret Linear team identifiers as `team_keys` above, just camelCase to
  // match the new adapter's config shape. `LinearService` still owns `team_keys`
  // (snake_case, settings-blob shaped) for its own read/write path, so both
  // spellings are live at once rather than one superseding the other.
  teamKeys:
    'apps/api/src/integrations/linear-source-adapter.ts (MN-236) — camelCase sibling of team_keys, same non-secret Linear team identifiers',
  // ticket #60 — the YouTube resumable-upload session. Held on the automation_jobs payload only (never a settings or config blob,
  // so redactSecrets never sees it), sent only to a googleapis.com host, and never returned by any read: the publish-state read
  // exposes just {sent_bytes,total_bytes} (post-social-youtube.test.ts asserts no session address appears in it).
  session: 'ticket #60 — the in-memory/job-payload resume state of one YouTube upload; never a settings blob, never returned by a read',
  saveSession: 'ticket #60 — the callback that persists the resume state on the job payload; a function name, not a value',
  session_uri: 'ticket #60 — the resumable-upload address on the job payload only; used solely against googleapis.com and never returned by any read',
  signature: 'an HMAC we compute per delivery; never stored in a settings blob',
  tokenHash: 'sha256 of an invite token — the plaintext never round-trips',
  // #201: a workspace-level boolean feature flag ("gate files behind an access
  // check"), not a credential — `private` here means "access-controlled", the
  // same sense as a private repo or a private Slack channel. `isRedactable`
  // already exempts booleans on principle (a bit is never a secret), so this
  // entry documents intent rather than covering a real gap.
  private_attachments: 'a workspace boolean flag (#201) — "private" describes access mode, not a credential',
  // NB `public_token` (a form's share token, MN-101) *is* matched by isSecretKey,
  // so it needs no exemption — but nothing redacts a view's config today, which is
  // deliberate: the admin UI reads it back to build the share link. If view config
  // ever starts flowing through redactSecrets, that link breaks and this comment is
  // the reason why.
  tokensIn:
    'apps/api/src/agents/agents.service.ts (MN-188) — a token *count* for StoryOS-AI run cost/credit metering, not a credential',
  tokensOut:
    'apps/api/src/agents/agents.service.ts (MN-188) — a token *count* for StoryOS-AI run cost/credit metering, not a credential',
  // packages/schemas/src/connections.ts (MN-252) — a discriminator string
  // ('oauth2' | 'api_key' | 'smtp'), not a credential. NB its sibling `auth` (the
  // actual raw credential payload on the same schema) is NOT exempted here — it's
  // real secret material and is covered by the `auth` tail in redact-secrets.ts
  // instead, which gives it wholesale redaction.
  auth_kind: "packages/schemas/src/connections.ts (MN-252) — the provider's auth-mechanism discriminator, not a credential",
  // apps/api/src/automations/job-runner.service.ts (MN-253) — a dedup/idempotency
  // key derived from ruleId:recordId:runId:actionIndex (see buildIdempotencyKey),
  // not a credential. It's deliberately handed to every executor via JobHelpers
  // so it can be forwarded to a provider's own idempotency mechanism — the exact
  // opposite of something that should be hidden from the code that needs it.
  idempotencyKey:
    'apps/api/src/automations/job-runner.service.ts (MN-253) — a dedup key (ruleId:recordId:runId:actionIndex), not a credential',
  // apps/api/src/integrations/integration-registry.ts (#44) — the camelCase
  // sibling of auth_kind above: the integrations-directory registry's own
  // auth-mechanism discriminator ('oauth2' | 'config' | 'delegate'), not a
  // credential. Same reasoning, just camelCase to match that file's plain-TS
  // descriptor shape rather than a settings-blob/zod-schema shape.
  authKind:
    "apps/api/src/integrations/integration-registry.ts (#44) — the integration registry's auth-mechanism discriminator, not a credential",
  // packages/schemas/src/sources.ts (#239) — the field UUID a source's upsert
  // engine matches external items against (must also appear as one of
  // field_mapping's values). "key" here means "the upsert key column", the
  // same non-secret sense as a database primary/unique key, not a credential.
  external_key_field_id:
    "packages/schemas/src/sources.ts (#239) — the source's upsert-key field id, not a credential",
  // apps/api/src/integrations/shopify-catalogue.ts (#110) — the Shopify catalogue
  // field descriptor's own shape. "key" here is the upsert/external-key column
  // (the immutable Shopify GID), the same non-secret sense as external_key_field_id
  // above, not a credential.
  external_key:
    'apps/api/src/integrations/shopify-catalogue.ts (#110) — a catalogue field descriptor property naming the provider key, not a credential',
  is_key:
    'apps/api/src/integrations/shopify-catalogue.ts (#110) — a boolean marking the external-key field on a catalogue database, not a credential',
  // apps/api/src/integrations/shopify-catalogue.service.ts (#110) — the field id
  // storing each product's own Shopify GID, used to resolve GIDs to record ids
  // when materializing relations. An upsert-key field id, not a credential.
  productsKeyFieldId:
    'apps/api/src/integrations/shopify-catalogue.service.ts (#110) — the products external-key field id, not a credential',
  keyFieldId:
    'apps/api/src/integrations/shopify-catalogue.service.ts (#110) — an external-key field id passed to the GID resolver, not a credential',
};

function propertyNames(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const dir of SCANNED_DIRS) {
    for (const file of readdirSync(join(REPO_ROOT, dir))) {
      if (!file.endsWith('.ts') || file.includes('.test.')) continue;
      const path = join(dir, file);
      const source = readFileSync(join(REPO_ROOT, path), 'utf8');
      for (const line of source.split('\n')) {
        // A declared property: `webhook_secret?: z.string()`, `token: string`, `'x-api-key': v`.
        const match = /^\s*(?:readonly\s+)?['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\??\s*:/.exec(line);
        if (!match) continue;
        const key = match[1]!;
        const words = key
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .split(/[^a-zA-Z0-9]+|\s+/)
          .filter(Boolean)
          .map((w) => w.toLowerCase());
        if (!words.some((w) => SUSPECT_WORD.test(w))) continue;
        found.set(key, (found.get(key) ?? new Set()).add(relative('.', path)));
      }
    }
  }
  return found;
}

describe('redaction coverage guard', () => {
  const suspects = propertyNames();

  it('the scanner actually reads the sources (canary — not a vacuous sweep)', () => {
    // If these three stop being found, the scan silently matched nothing and every
    // assertion below would pass for the wrong reason.
    expect([...suspects.keys()]).toEqual(
      expect.arrayContaining(['webhook_secret', 'api_key', 'bot_token']),
    );
    expect(suspects.size).toBeGreaterThan(5);
  });

  it('every secret-shaped config key is redacted or declared safe', () => {
    const uncovered = [...suspects.entries()]
      .filter(([key]) => !isSecretKey(key) && !(key in DECLARED_SAFE))
      .map(([key, files]) => `  ${key}  (${[...files].join(', ')})`);

    expect(
      uncovered,
      uncovered.length === 0
        ? ''
        : `These config keys look like secrets but redactSecrets would serve them in plaintext:\n${uncovered.join(
            '\n',
          )}\n\nEither the name is a credential — then it needs a matching tail in redact-secrets.ts —\nor it is not, and it belongs in DECLARED_SAFE with a reason.`,
    ).toEqual([]);
  });

  it('no stale exemptions: every DECLARED_SAFE key is still reachable and still unredacted', () => {
    for (const key of Object.keys(DECLARED_SAFE)) {
      expect(suspects.has(key), `${key} is exempted but no longer exists — drop it`).toBe(true);
      expect(isSecretKey(key), `${key} is exempted but redactSecrets now covers it — drop it`).toBe(
        false,
      );
    }
  });
});
