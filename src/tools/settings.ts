import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assertIdle, readAllVariables, serverPath } from '../operations.js';
import { deepMerge, isPlainObject } from '../util.js';
import { defineTool, type ToolContext } from './helpers.js';

const serverId = z.string().min(1).describe('Server ID');

/** Top-level definition keys that belong to the panel record, not the definition. */
const PANEL_ONLY_KEYS = ['name', 'node', 'users'];

export function registerSettingsTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;

  defineTool(
    server,
    'pp_get_definition',
    {
      title: 'Get server definition',
      readOnly: true,
      description:
        'Get a server\'s definition: the template-derived config that controls how it installs and runs (type, install steps, run command, stop command, autostart, environment, variable schema). Read this before pp_update_definition.',
      input: { serverId },
    },
    async (a) => client.request('GET', serverPath(a.serverId, '/definition')),
  );

  defineTool(
    server,
    'pp_update_definition',
    {
      title: 'Update server definition',
      destructive: true,
      description:
        'Change parts of a server\'s definition. `changes` is deep-merged into the current definition: nested objects merge key by key, and arrays or scalars are replaced. Example: { "run": { "autostart": true } }. The server must be stopped. Variable values belong in pp_set_variables, not here.',
      input: {
        serverId,
        changes: z.record(z.string(), z.any()).describe('Partial definition to merge in'),
      },
    },
    async (a) => {
      const rejected = PANEL_ONLY_KEYS.filter((k) => k in a.changes);
      if (rejected.length) {
        throw new Error(
          `Use the dedicated tool instead of setting ${rejected.join(', ')} here: rename with pp_rename_server; node and users are set at creation.`,
        );
      }
      if (!isPlainObject(a.changes) || Object.keys(a.changes).length === 0) {
        throw new Error('changes must be a non-empty object');
      }

      await assertIdle(client, a.serverId, 'edit the definition');
      const current = await client.request<Record<string, unknown>>('GET', serverPath(a.serverId, '/definition'));
      const merged = deepMerge(current, a.changes);
      await client.request('PUT', serverPath(a.serverId, '/definition'), { json: merged });
      return { id: a.serverId, updated: Object.keys(a.changes) };
    },
  );

  defineTool(
    server,
    'pp_get_variables',
    {
      title: 'Get server variables',
      readOnly: true,
      description:
        'Get all of a server\'s variables (its settings): current values, type, description, and whether users may edit each one. Includes admin-only variables such as modpack projectId and fileId.',
      input: { serverId },
    },
    async (a) => readAllVariables(client, a.serverId),
  );

  defineTool(
    server,
    'pp_set_variables',
    {
      title: 'Set server variables',
      destructive: true,
      description:
        'Set variable values, e.g. { "memory": 6144, "jvmArgs": "-Xmx6G" }, or { "projectId": 123, "fileId": 456 } for a modpack. Uses the admin endpoint, so it also works on variables marked non-user-editable. Changes take effect on the next start; for install-time variables, reinstall too. Setting "ip" or "port" also updates the panel record.',
      input: {
        serverId,
        values: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .refine((v) => Object.keys(v).length > 0, 'values must not be empty'),
      },
    },
    async (a) => {
      await client.request('PUT', serverPath(a.serverId, '/data'), { json: a.values });
      return { id: a.serverId, updated: Object.keys(a.values) };
    },
  );
}
