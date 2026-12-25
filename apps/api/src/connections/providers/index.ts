import { airtableProvider } from './airtable';
import { apifyProvider } from './apify';
import { asanaProvider } from './asana';
import { clickupProvider } from './clickup';
import { googleProvider } from './google';
import { googleCalendarProvider } from './google-calendar';
import { httpProvider } from './http';
import { notionProvider } from './notion';
import { linkedinProvider } from './linkedin';
import { metaProvider } from './meta';
import { mondayProvider } from './monday';
import { openaiProvider } from './openai';
import { resendProvider } from './resend';
import { shopifyProvider } from './shopify';
import { smtpProvider } from './smtp';
import { stripeProvider } from './stripe';
import { trelloProvider } from './trello';
import { xProvider } from './x';
import { youtubeProvider } from './youtube';
import type { ProviderDescriptor } from './types';

export * from './types';
export { availabilityFor } from './availability';
export type { AvailabilityContext } from './availability';
export { airtableProvider, AIRTABLE_API_HOST } from './airtable';
export type { AirtableAuth } from './airtable';
export { asanaProvider, ASANA_API_HOST } from './asana';
export type { AsanaAuth } from './asana';
export { trelloProvider, TRELLO_API_HOST, trelloAuthorization } from './trello';
export type { TrelloAuth } from './trello';
export { clickupProvider, CLICKUP_API_HOST } from './clickup';
export type { ClickUpAuth } from './clickup';
export { mondayProvider, MONDAY_API_HOST, MONDAY_API_VERSION } from './monday';
export type { MondayAuth } from './monday';
export { notionProvider, NOTION_API_HOST, NOTION_VERSION } from './notion';
export type { NotionAuth } from './notion';
export { apifyProvider } from './apify';
export type { ApifyAuth } from './apify';
export { resendProvider } from './resend';
export type { ResendAuth } from './resend';
export { googleProvider } from './google';
export type { GoogleAuth } from './google';
export { googleCalendarProvider } from './google-calendar';
export { smtpProvider } from './smtp';
export type { SmtpConnectionAuth } from './smtp';
export { httpProvider, httpBaseUrlProblem, urlWithinBase } from './http';
export type { HttpConnectionAuth } from './http';
export { shopifyProvider, normalizeShopDomain, shopifyGraphql, shopifyGraphqlUrl, shopifyAuthHeaders, SHOPIFY_API_VERSION } from './shopify';
export type { ShopifyAuth } from './shopify';
export { stripeProvider, parseStripeKey, stripeGet, StripeApiError, STRIPE_API_VERSION } from './stripe';
export type { StripeAuth, StripeMode } from './stripe';
export { openaiProvider } from './openai';
export type { OpenAiConnectionAuth } from './openai';
export { linkedinProvider } from './linkedin';
export type { LinkedinAuth } from './linkedin';
export { metaProvider, metaGraphBase, metaErrorCodes, META_SCOPES } from './meta';
export type { MetaAuth, MetaPage } from './meta';
export { xProvider } from './x';
export type { XAuth } from './x';
export { youtubeProvider, YOUTUBE_SCOPES, YOUTUBE_CHANNEL_ID } from './youtube';
export type { YoutubeAuth } from './youtube';

/**
 * The provider registry (MN-252 Step 2). Adding a provider is exactly: a new
 * file next to this one exporting a `ProviderDescriptor`, plus one entry
 * below — never a schema change (`connections.provider` is free text).
 */
export const PROVIDER_REGISTRY: ReadonlyMap<string, ProviderDescriptor> = new Map(
  [
    apifyProvider,
    airtableProvider,
    clickupProvider,
    mondayProvider,
    asanaProvider,
    trelloProvider,
    notionProvider,
    resendProvider,
    googleProvider,
    googleCalendarProvider,
    smtpProvider,
    httpProvider,
    shopifyProvider,
    stripeProvider,
    openaiProvider,
    linkedinProvider,
    metaProvider,
    xProvider,
    youtubeProvider,
  ].map((p) => [p.id, p]),
);
