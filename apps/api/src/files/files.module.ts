import { Module } from '@nestjs/common';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { FileDownloadController, FilesController, PublicFilesController } from './files.controller';
import { FilesService } from './files.service';

@Module({
  imports: [WorkspacesModule],
  controllers: [FilesController, PublicFilesController, FileDownloadController],
  providers: [FilesService],
  exports: [FilesService], // ticket #1478: the Linear image copy stores what it fetches as editor images
})
export class FilesModule {}
