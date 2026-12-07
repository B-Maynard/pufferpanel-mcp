import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Config } from './config.js';
import { CurseForgeClient } from './curseforge.js';
import { PanelClient } from './panel-client.js';
import { registerAllTools } from './tools/index.js';

export const SERVER_VERSION = '0.1.0';

export function createServer(config: Config, fetchImpl: typeof fetch = fetch): McpServer {
  const server = new McpServer(
    { name: 'pufferpanel', version: SERVER_VERSION },
    {
      instructions:
        'Tools for managing a PufferPanel instance. Servers are identified by their 8-character ID from pp_list_servers. ' +
        'Read before you write: use pp_get_definition, pp_get_variables, or pp_read_file first. Changes that delete or overwrite data need confirm: true, which you should only pass after the user agrees. ' +
        'Stop the server before editing its definition, restoring a backup, or changing a modpack. Install, modpack, and create actions can take minutes. Check progress with pp_get_server_status or pp_read_console. ' +
        'To install files the user provided: pp_list_uploads to find them, pp_upload to copy them to the server, pp_extract_archive for zip or tar.gz packs (it reports likely start scripts), then pp_update_definition to set run.command.',
    },
  );

  registerAllTools(server, {
    client: new PanelClient(config, fetchImpl),
    cf: new CurseForgeClient(config.curseforgeApiKey, fetchImpl, undefined, config.timeoutMs),
    config,
  });
  return server;
}
