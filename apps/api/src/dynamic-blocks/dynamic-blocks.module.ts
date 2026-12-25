import { Global, Module } from '@nestjs/common';
import { DynamicBlocksController } from './dynamic-blocks.controller';
import { DynamicBlocksService } from './dynamic-blocks.service';

/**
 * Global (like Db/Capabilities) so ContentService can inject the
 * service for public decoration without a module import cycle.
 */
@Global()
@Module({
  controllers: [DynamicBlocksController],
  providers: [DynamicBlocksService],
  exports: [DynamicBlocksService],
})
export class DynamicBlocksModule {}
