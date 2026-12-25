import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AuthorsController, UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [AuthModule],
  controllers: [UsersController, AuthorsController],
  providers: [UsersService],
})
export class UsersModule {}
