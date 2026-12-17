import { Global, Module } from '@nestjs/common';
import { DomainEventsService } from './domain-events.service';
import { MembershipEventsService } from './membership-events.service';
import { WorkspaceEventsService } from './workspace-events.service';

@Global()
@Module({
  providers: [DomainEventsService, MembershipEventsService, WorkspaceEventsService],
  exports: [DomainEventsService, MembershipEventsService, WorkspaceEventsService],
})
export class EventsModule {}
