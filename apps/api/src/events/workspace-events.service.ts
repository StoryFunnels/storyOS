import { Injectable } from '@nestjs/common';

/**
 * Ticket #1421 — a workspace's own settings changed in a way a projection must follow. Today one switch: Time off
 * (`settings.time_off`), whose projection (`TimeOffDbService`) provisions the Time off database when it goes on and removes it when
 * it goes off. Emitted by `WorkspacesService.update` after its write, never before.
 */
export interface WorkspaceEvent {
  type: 'time_off_switched';
  workspaceId: string;
}

type Listener = (event: WorkspaceEvent) => void;

/**
 * In-process bus, the same shape as {@link MembershipEventsService} and for the same reason: `WorkspacesModule` sits below the
 * modules a projection needs (Databases, Records, Fields, Relations all import it), so it cannot call the projection directly
 * without a cycle. Lives in the `@Global` `EventsModule`. Listeners are isolated: a failing one never fails the settings write.
 */
@Injectable()
export class WorkspaceEventsService {
  private listeners: Listener[] = [];

  subscribe(listener: Listener): void {
    this.listeners.push(listener);
  }

  emit(event: WorkspaceEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // isolated, as in MembershipEventsService
      }
    }
  }
}
