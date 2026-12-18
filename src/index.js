#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { SonicPiController } from './controller.js';
import { McpStdioServer } from './mcp.js';
import { registerSonicPiCapabilities } from './tools.js';

export function createSonicPiMcpServer(env = process.env) {
  const config = loadConfig(env);
  const controller = new SonicPiController(config);
  const server = new McpStdioServer({
    name: 'sonic-pi-mcp',
    version: '1.0.0',
    instructions:
      'Drive a local Sonic Pi v4.x synthesizer and live-coding environment. ' +
      'Call get_status first to verify whether GUI Bridge (for an already-running Sonic Pi GUI) ' +
      'or Headless Daemon mode is active. Use search_catalog to look up exact installed synths, FX, samples, scales, and chords before composing.',
  });

  registerSonicPiCapabilities(server, controller);
  server.onShutdown(() => controller.shutdown());
  return { server, controller, config };
}

function isInvokedAsMain() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const invokedPath = path.resolve(process.argv[1]);
  if (process.platform === 'win32') {
    return selfPath.toLowerCase() === invokedPath.toLowerCase();
  }
  return selfPath === invokedPath;
}

if (isInvokedAsMain()) {
  const { server, controller } = createSonicPiMcpServer(process.env);
  const { shutdown } = server.listen(process.stdin, process.stdout);

  const handleSignal = async () => {
    await shutdown();
    process.exit(0);
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);
  process.once('uncaughtException', async (err) => {
    console.error('[sonic-pi-mcp] Uncaught exception:', err);
    await controller.shutdown().catch(() => {});
    process.exit(1);
  });
}
