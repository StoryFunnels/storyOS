'use client';

import { useParams } from 'next/navigation';
import { Avatar } from '@/components/ui/avatar';
import { AgentMark } from '@/components/runners/agent-mark';
import { pickAvatar, useAgentAvatars } from '@/lib/runners/agent-avatars';
import { type Who } from './caused-by';

/**
 * The avatar beside a notification's "who" (ticket #1193): the agent's mark for an agent-caused approval (the rule author's photo would
 * name the wrong party), the person's avatar for a person, and the plain bare disc for StoryOS. Ticket #1544: the agent's OWN picture
 * (its raven) from the agents list already read for the page, so there is no request per row; with none, the general `AgentAvatar`
 * mark (via `AgentMark`), resized here, so no surface re-draws it.
 */
const BOX = { 18: 'h-[18px] w-[18px]', 24: 'h-6 w-6', 32: 'h-8 w-8' } as const;

export function WhoAvatar({ who, size }: { who: Who; size: keyof typeof BOX }) {
  const { ws } = useParams<{ ws: string }>();
  const avatars = useAgentAvatars(ws ?? '');
  if (who.kind === 'agent') {
    // 18px is the dense Inbox row (ticket #1279): the same mark at the "sm" glyph size, not a re-drawn one.
    return <AgentMark name={who.name} avatar={pickAvatar(null, avatars, who.agentId)} size={size === 18 ? 'xs' : size === 24 ? 'sm' : 'md'} fallbackShape="squircle" className={BOX[size]} />;
  }
  if (who.kind === 'person') {
    return <Avatar userId={who.actor.id} name={who.actor.name} image={who.actor.image} size={size} />;
  }
  return <span className={`${BOX[size]} rounded-full bg-hover`} />;
}
