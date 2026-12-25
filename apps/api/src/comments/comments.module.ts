import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { JobsModule } from '../jobs/jobs.module';
import { CommentsController } from './comments.controller';
import { CommentsService } from './comments.service';

@Module({
  // JobsModule provides MailService for reply notifications.
  imports: [AuthModule, JobsModule],
  controllers: [CommentsController],
  providers: [CommentsService],
  exports: [CommentsService],
})
export class CommentsModule {}
