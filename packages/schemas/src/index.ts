import { z } from 'zod';

export * from './colors';
export * from './entity-color';
export * from './state-category';
export * from './option-labels';
export * from './safe-url';
export * from './descriptions';
export * from './workspaces';
export * from './databases';
export * from './identifier';
export * from './fields';
export * from './schedule';
export * from './automation-reach';
export * from './line-diff';
export * from './ai-field-state';
export * from './patch';
export * from './field-conversions';
export * from './record-values';
export * from './query';
export * from './system-fields';
export * from './relations';
export * from './views';
export * from './form-visibility';
export * from './access';
export * from './validation-rules';
export * from './time-off';
export * from './record-templates';

/**
 * Health check response — the first shared schema, proving the
 * schemas package is consumed by both the API and the web app.
 */
export const healthSchema = z.object({
  status: z.literal('ok'),
  name: z.literal('StoryOS'),
  version: z.string(),
  /**
   * #553 — the commit this RUNNING process was actually built from, baked
   * into the image at build time (never read from a deploy-time env file
   * that could lie about a failed rollout). Null outside a Docker build
   * (local dev/test never sets GIT_SHA).
   */
  commit_sha: z.string().nullable(),
  /** #553 — same reasoning, same source, as commit_sha. */
  build_time: z.string().nullable(),
});

export type Health = z.infer<typeof healthSchema>;
export * from './formula';
export * from './webhooks';
export * from './markdown';
export * from './token-scopes';
export * from './architect';
export * from './packs';
export * from './publishing';
export * from './icons';
export * from './connections';
export * from './sources';
export * from './skills';
export * from './billing';
export * from './column-match';
export * from './portal';
export * from './sign-requests';
export * from './workflow-nomination';
export * from './agent-candidates';
export * from './agent-personality';
export * from './agent-coaching';
export * from './agent-contract';
export * from './agent-tools';
export * from './agents';
export * from './linear-import';
export * from './invite-signup';
export * from './teams';
