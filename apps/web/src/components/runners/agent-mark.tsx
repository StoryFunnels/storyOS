'use client';

import { AgentAvatar } from '@/components/tyron/agent-avatar';
import { cn } from '@/lib/utils';
import type { AgentAvatarValue } from '@/lib/runners/personality';
import { RAVEN_MARKUP } from './raven-markup';

/**
 * Ticket #1519 - the picture of ONE agent: its raven (a built-in key), the image it was given (an upload), or - when it has neither -
 * today's mark, so no agent is ever without one. A squircle, never a circle: agents are square and people are round, so an agent
 * cannot be taken for a person. The ravens' palette colour (never gold, which only means "act now") comes from the design.
 */
export const RAVEN_COLOUR: Record<string, string> = { fern: 'c3', bramble: 'c5', ledger: 'c2', pip: 'c7', moss: 'c6', wren: 'c5', sorrel: 'c2', juniper: 'c7', thistle: 'c3', rook: 'c4', hazel: 'c6', alder: 'c2', sage: 'c3', linden: 'c5', briar: 'c4', clover: 'c7', ash: 'c6', rowan: 'c2', yarrow: 'c3', tansy: 'c4', holly: 'c5', larch: 'c6', ivy: 'c7', elder: 'c4', bracken: 'c2', willow: 'c3', poppy: 'c7', aspen: 'c5' };

type MarkSize = 'xs' | 'sm' | 'md' | 'lg';
const BOX: Record<MarkSize, string> = { xs: 'h-5 w-5', sm: 'h-7 w-7', md: 'h-10 w-10', lg: 'h-16 w-16' };

export function AgentMark({ name, avatar, size = 'md', className, fallbackShape = 'circle' }: { name: string; avatar: AgentAvatarValue | null | undefined; size?: MarkSize; className?: string; fallbackShape?: 'circle' | 'squircle' }) {
  const markup = avatar?.kind === 'builtin' ? RAVEN_MARKUP[avatar.key] : undefined;
  if (avatar?.kind === 'builtin' && markup) {
    const c = RAVEN_COLOUR[avatar.key] ?? 'c2';
    return (
      <span
        role="img"
        aria-label={`${name} (agent)`}
        title={`${name}, an agent`}
        data-testid="agent-mark"
        className={cn('inline-flex shrink-0 overflow-hidden rounded-[22%]', BOX[size], className)}
        style={{ background: `linear-gradient(150deg, color-mix(in srgb, var(--${c}) 72%, #000), var(--${c}))` }}
      >
        {/* Static markup of our own (raven-markup.ts), never user input. */}
        <svg viewBox="0 0 64 64" width="100%" height="100%" aria-hidden="true" dangerouslySetInnerHTML={{ __html: markup }} />
      </span>
    );
  }
  if (avatar?.kind === 'upload') {
    return (
      <span data-testid="agent-mark" className={cn('inline-flex shrink-0 overflow-hidden rounded-[22%] bg-card', BOX[size], className)}>
        <img src={avatar.url} alt={`${name} (agent)`} title={`${name}, an agent`} className="h-full w-full object-cover" />
      </span>
    );
  }
  return <AgentAvatar name={name} size={size === 'xs' ? 'sm' : size === 'sm' ? 'md' : 'lg'} shape={fallbackShape} className={className} />;
}
