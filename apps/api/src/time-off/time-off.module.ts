import { Module } from '@nestjs/common';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { TimeOffController } from './time-off.controller';
import { TimeOffService } from './time-off.service';

/** Time off (ticket #1403): the team calendar, off until the workspace's admin turns it on (`workspaces.settings.time_off`). */
@Module({
  imports: [WorkspacesModule],
  controllers: [TimeOffController],
  providers: [TimeOffService],
})
export class TimeOffModule {}
