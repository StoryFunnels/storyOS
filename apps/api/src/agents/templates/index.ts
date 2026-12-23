import { agentTemplateSchema, type AgentTemplate } from '@storyos/schemas';
import { BRAMBLE } from './bramble';
import { LEDGER } from './ledger';
import { MOSS } from './moss';
import { PIP } from './pip';
import { SORREL } from './sorrel';
import { THISTLE } from './thistle';
import { WREN } from './wren';

export { FERN_OVERLAY, type PackOverlay } from './fern-overlay';

/**
 * ticket #1526 - the agent TEMPLATES a person can hire. Data, validated here at load: a template that breaks `agentTemplateSchema`
 * stops the API from starting rather than showing up in a list half-formed. (That every tool a template names is a real MCP tool is
 * checked in test/agent-hire.test.ts against `MCP_TOOL_NAMES`, because that list lives in the schemas package.)
 *
 * Eight design candidates, minus Juniper (not in the ticket's eight) and Fern (the Lead Follow-up pack already has her: see fern-overlay.ts).
 */
export const AGENT_TEMPLATES: readonly AgentTemplate[] = [BRAMBLE, LEDGER, PIP, MOSS, WREN, SORREL, THISTLE].map((t) => agentTemplateSchema.parse(t));
