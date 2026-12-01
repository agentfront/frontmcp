import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { App, LogLevel } from '@frontmcp/sdk';

import { FrontMcpModule } from '../frontmcp.module';

@App({ name: 'empty' })
class EmptyApp {}

describe('FrontMcpModule', () => {
  it("shuts the FrontMCP server down on app.close(), running its providers' onShutdown()", async () => {
    const onShutdown = jest.fn();
    @Module({
      imports: [
        FrontMcpModule.forRoot({
          server: {
            info: { name: 'nest-close', version: '1.0.0' },
            apps: [EmptyApp],
            providers: [{ provide: Symbol('ShutdownProbe'), useValue: { onShutdown } }],
            http: { entryPath: '/mcp' },
            logging: { level: LogLevel.Warn },
          },
        }),
      ],
    })
    class AppModule {}
    const app = await NestFactory.create(AppModule, { logger: false });
    await app.init();

    expect(onShutdown).not.toHaveBeenCalled();
    await app.close();
    expect(onShutdown).toHaveBeenCalledTimes(1);
  });
});
