import { Module } from '@nestjs/common';
import { MediaController, UploadFilesGuard } from './media.controller';
import { MediaService } from './media.service';

@Module({
  controllers: [MediaController],
  providers: [MediaService, UploadFilesGuard],
  exports: [MediaService],
})
export class MediaModule {}
