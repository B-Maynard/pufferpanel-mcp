#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigError, loadConfig, loadHttpOptions, loadTransportMode } from './config.js';
import { startHttpServer } from './http.js';
import { createServer } from './server.js';

async function main(): Promise<void> {
  let config;
  let mode;
  try {
    config = loadConfig();
    mode = loadTransportMode();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`pufferpanel-mcp: ${err.message}`);
      process.exit(2);
    }
    throw err;
  }

  if (mode === 'http') {
    const httpOptions = loadHttpOptions();
    const running = await startHttpServer(config, httpOptions);
    const stop = (): void => {
      void running.close().then(() => process.exit(0));
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    console.error(
      `pufferpanel-mcp: serving MCP at http://${httpOptions.host}:${httpOptions.port}/mcp for ${config.panelUrl}`,
    );
    return;
  }

  const server = createServer(config);
  await server.connect(new StdioServerTransport());
  console.error(`pufferpanel-mcp: connected to ${config.panelUrl}`);
}

main().catch((err) => {
  if (err instanceof ConfigError) {
    console.error(`pufferpanel-mcp: ${err.message}`);
    process.exit(2);
  }
  console.error('pufferpanel-mcp: fatal error', err);
  process.exit(1);
});
