import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolContext } from './helpers.js';
import { registerCatalogTools } from './catalog.js';
import { registerFileTools } from './files.js';
import { registerModpackTools } from './modpacks.js';
import { registerOperationTools } from './operations.js';
import { registerServerTools } from './servers.js';
import { registerSettingsTools } from './settings.js';
import { registerUploadTools } from './uploads.js';

export function registerAllTools(server: McpServer, ctx: ToolContext): void {
  registerServerTools(server, ctx);
  registerSettingsTools(server, ctx);
  registerModpackTools(server, ctx);
  registerFileTools(server, ctx);
  registerOperationTools(server, ctx);
  registerUploadTools(server, ctx);
  registerCatalogTools(server, ctx);
}
