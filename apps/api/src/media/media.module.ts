import { Module } from '@nestjs/common';
import { MediaController, PublicAttachmentController, UploadFilesGuard } from './media.controller';
import { MediaService } from './media.service';

@Module({
  controllers: [MediaController, PublicAttachmentController],
  providers: [MediaService, UploadFilesGuard],
  exports: [MediaService],
})
export class MediaModule {}
