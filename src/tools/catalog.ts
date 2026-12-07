import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { defineTool, type ToolContext } from './helpers.js';

export function registerCatalogTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;

  defineTool(
    server,
    'pp_list_templates',
    {
      title: 'List templates',
      readOnly: true,
      description:
        'Without `repo`, list the template repos. With `repo`, list the templates in that repo (name, display name, server type). Use pp_get_template for the full definition.',
      input: {
        repo: z.number().int().min(0).optional().describe('Repo ID; 0 is the local repo'),
      },
    },
    async (a) => {
      if (a.repo === undefined) {
        return client.request('GET', '/api/templates');
      }
      const templates = await client.request<Array<Record<string, unknown>>>('GET', `/api/templates/${a.repo}`);
      return templates.map((t) => ({ name: t.name, display: t.display, type: t.type, icon: t.icon }));
    },
  );

  defineTool(
    server,
    'pp_get_template',
    {
      title: 'Get template',
      readOnly: true,
      description: 'Get a template\'s full definition: variables with defaults, install steps, and run command.',
      input: {
        repo: z.number().int().min(0).default(0).describe('Repo ID; 0 is the local repo'),
        name: z.string().min(1),
      },
    },
    async (a) => client.request('GET', `/api/templates/${a.repo}/${encodeURIComponent(a.name)}`),
  );
}
