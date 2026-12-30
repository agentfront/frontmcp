---
name: binary-startup-test
reference: test-cli-binary
level: basic
description: 'Verify that a compiled CLI binary starts correctly and responds to health checks.'
tags: [testing, cli, binary, startup]
features:
  - 'Using `execSync` to test that `--help` flag exits with code 0 and prints usage info'
  - 'Starting the server with the `serve` command and its `--port` option'
  - 'Waiting for the "MCP HTTP" log line before sending requests'
  - 'Testing the `/health` endpoint for server readiness'
  - 'Cleaning up the child process with `child.kill()`'
---

# Testing CLI Binary Startup and Health Check

Verify that a compiled CLI binary starts correctly and responds to health checks.

## Code

```typescript
// src/__tests__/cli-binary.spec.ts
import { execSync, spawn } from 'child_process';
import * as path from 'path';

const BINARY = path.resolve(__dirname, '../../dist/cli/my-server');

describe('CLI Binary', () => {
  it('should exit with code 0 on --help', () => {
    const output = execSync(`${BINARY} --help`, { encoding: 'utf-8' });
    expect(output).toContain('Usage');
  });

  it('should start and respond to health check', async () => {
    // Without a command the program prints its help; `serve` starts the server
    const port = 3001;
    const child = spawn(BINARY, ['serve', '--port', String(port)], {
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server did not start within 10s')), 10_000);
      child.stdout.on('data', (data: Buffer) => {
        if (data.toString().includes('MCP HTTP')) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    try {
      const res = await fetch(`http://localhost:${port}/health`);
      expect(res.ok).toBe(true);
    } finally {
      child.kill();
    }
  });
});
```

## What This Demonstrates

- Using `execSync` to test that `--help` flag exits with code 0 and prints usage info
- Starting the server with the `serve` command and its `--port` option
- Waiting for the "MCP HTTP" log line before sending requests
- Testing the `/health` endpoint for server readiness
- Cleaning up the child process with `child.kill()`

## Related

- See `test-cli-binary` for the full CLI binary testing reference
