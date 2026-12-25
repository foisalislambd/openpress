import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ContentModule } from '../content/content.module';
import { CommentsModule } from '../comments/comments.module';
import { GraphqlController } from './graphql.controller';

@Module({
  imports: [AuthModule, ContentModule, CommentsModule],
  controllers: [GraphqlController],
})
export class GraphqlModule {}
