import { Body, Controller, Get, Inject, Param, Post } from '@nestjs/common';

import { GreetingService } from './greeting.service';

// tsx emits no decorator metadata, so each constructor parameter names its token
@Controller()
export class GreetingController {
  constructor(@Inject(GreetingService) private readonly greetings: GreetingService) {}

  @Get('health')
  health() {
    return { status: 'ok', servedBy: 'nest' };
  }

  @Get('greetings/:name')
  greeting(@Param('name') name: string) {
    return { message: this.greetings.greet(name) };
  }

  @Post('greetings')
  parsedBody(@Body() body: unknown) {
    return { parsedByNest: body };
  }
}
