import { Module } from '@nestjs/common';

import { FrontMcpModule } from '@frontmcp/nestjs';

import { frontMcpConfig } from './mcp/frontmcp.config';
import { GreetingController } from './nest/greeting.controller';
import { GreetingModule } from './nest/greeting.module';
import { GreetingService } from './nest/greeting.service';

@Module({
  imports: [
    GreetingModule,
    FrontMcpModule.forRootAsync({
      imports: [GreetingModule],
      inject: [GreetingService],
      useFactory: (greetings: GreetingService) => ({ server: frontMcpConfig(greetings) }),
    }),
  ],
  controllers: [GreetingController],
})
export class AppModule {}
