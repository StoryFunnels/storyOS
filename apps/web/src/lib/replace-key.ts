/**
 * Ticket #1472 — "Replace key" on an existing connection (`POST /workspaces/:ws/connections/:id/replace-key`).
 *
 * Replacing keeps the connection id, so every source and rule that uses it carries on. Disconnecting and connecting again does not: it
 * makes a NEW connection and leaves the old one's sources pointing at nothing. The server decides which providers can do it
 * (`keyFields` on the provider descriptor); this table is the subset whose key is ONE pasted value, which a small dialog can take.
 * (An HTTP connection's credential is a choice between bearer, basic and headers; the API takes it, the dialog does not yet.)
 */
const REPLACEABLE: Record<string, { field: string; label: string; help: string }> = {
  stripe: {
    field: 'api_key',
    label: 'New restricted key',
    help: 'A restricted key (it starts with rk_) from the same Stripe account and mode as this connection. A key from another account is refused.',
  },
  apify: { field: 'api_key', label: 'New API key', help: 'The new key is checked with Apify before it is saved.' },
  airtable: { field: 'api_key', label: 'New personal access token', help: 'The new token is checked with Airtable before it is saved. It needs the scopes schema.bases:read and data.records:read.' },
  asana: { field: 'api_key', label: 'New personal access token', help: 'The new token is checked with Asana before it is saved. It reads what the person who made it can read.' },
  clickup: { field: 'api_key', label: 'New personal API token', help: 'The new token is checked with ClickUp before it is saved. It starts with pk_ and reads what the person who made it can read.' },
  monday: { field: 'api_key', label: 'New personal API token', help: 'The new token is checked with monday.com before it is saved. It reads what the person who made it can read.' },
  notion: { field: 'api_key', label: 'New integration token', help: 'The new token is checked with Notion before it is saved. Share each database and page to import with the integration in Notion, or the import cannot see it.' },
  openai: { field: 'api_key', label: 'New API key', help: 'The new key is checked with OpenAI before it is saved.' },
  resend: { field: 'api_key', label: 'New API key', help: 'The new key is checked with Resend before it is saved. The from address stays as it is.' },
  shopify: { field: 'access_token', label: 'New Admin API access token', help: 'The new token is checked with Shopify before it is saved. The store stays as it is.' },
};

/** The one auth field a provider's Replace key dialog takes, or null when the dialog does not offer it for this provider. */
export function replaceKeyField(provider: string): string | null {
  return REPLACEABLE[provider]?.field ?? null;
}

export function replaceKeyCopy(provider: string): { label: string; help: string } | null {
  const r = REPLACEABLE[provider];
  return r ? { label: r.label, help: r.help } : null;
}

/** The request body for the API, or null when there is nothing to send (an empty or whitespace-only key). */
export function replaceKeyBody(provider: string, value: string): { auth: Record<string, string> } | null {
  const field = replaceKeyField(provider);
  const key = value.trim();
  if (!field || !key) return null;
  return { auth: { [field]: key } };
}

/** What the success state says: how many sources went back to work, in plain words. */
export function replaceKeySuccess(name: string, sourcesReactivated: number): string {
  const sources =
    sourcesReactivated === 0
      ? 'Nothing that uses it needed attention.'
      : `${sourcesReactivated} ${sourcesReactivated === 1 ? 'source is' : 'sources are'} back to work: Sync now runs ${sourcesReactivated === 1 ? 'it' : 'them'} straight away, or they run on their schedule.`;
  return `The key for “${name}” was replaced. The connection is the same one, so nothing was disconnected. ${sources}`;
}

/**
 * Shown on the success state when the server could not confirm the new key belongs to the same account (`identity_checked: false`).
 * Visible, never hidden: the key was accepted, and a wrong-account key would mix two accounts' data into the same databases.
 */
export function replaceKeyUnverifiedWarning(provider: string): string {
  const account = provider === 'stripe' ? 'Stripe account' : 'account';
  return `We couldn't confirm this key belongs to the same ${account}. If it doesn't, your databases will mix two accounts.`;
}
