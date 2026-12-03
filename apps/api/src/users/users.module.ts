import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { PreferencesController } from './preferences.controller';
import { PreferencesService } from './preferences.service';
import { DefaultWorkspaceService } from './default-workspace.service';

@Module({
  controllers: [UsersController, PreferencesController],
  providers: [PreferencesService, DefaultWorkspaceService],
  exports: [PreferencesService, DefaultWorkspaceService],
})
export class UsersModule {}
