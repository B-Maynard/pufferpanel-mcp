import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  assertIdle,
  backupBeforeChange,
  getStatus,
  readConsole,
  runInstall,
  serverPath,
} from '../operations.js';
import { tailLines } from '../util.js';
import { defineTool, requireConfirm, type ToolContext } from './helpers.js';

const serverId = z.string().min(1).describe('Server ID (8-character identifier from pp_list_servers)');

export function registerServerTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;

  defineTool(
    server,
    'pp_list_servers',
    {
      title: 'List servers',
      readOnly: true,
      description:
        'List game servers on the PufferPanel instance. Filter by name (* is a wildcard), node ID, or username. Paged.',
      input: {
        name: z.string().optional().describe('Name filter; * is a wildcard'),
        nodeId: z.number().int().min(0).optional().describe('Only servers on this node (0 is the built-in LocalNode)'),
        username: z.string().optional().describe('Only servers this user can access'),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(100).default(20),
      },
    },
    async (a) =>
      client.request('GET', '/api/servers', {
        query: { name: a.name, node: a.nodeId, username: a.username, page: a.page, limit: a.limit },
      }),
  );

  defineTool(
    server,
    'pp_get_server',
    {
      title: 'Get server',
      readOnly: true,
      description: 'Get a server\'s panel record: name, type, node, IP, port, and optionally its permission scopes for the current client.',
      input: {
        serverId,
        includePermissions: z.boolean().default(false).describe('Also return the current client\'s scopes on this server'),
      },
    },
    async (a) =>
      client.request('GET', serverPath(a.serverId), {
        query: a.includePermissions ? { perms: '' } : undefined,
      }),
  );

  defineTool(
    server,
    'pp_get_server_status',
    {
      title: 'Get server status',
      readOnly: true,
      description:
        'Get whether a server is running or installing, plus CPU and memory stats when it is running.',
      input: { serverId },
    },
    async (a) => {
      const status = await getStatus(client, a.serverId);
      if (!status.running) {
        return { id: a.serverId, ...status };
      }
      try {
        const stats = await client.request('GET', serverPath(a.serverId, '/stats'));
        return { id: a.serverId, ...status, stats };
      } catch (err) {
        return { id: a.serverId, ...status, statsError: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  defineTool(
    server,
    'pp_power',
    {
      title: 'Start, stop, restart, or kill a server',
      description:
        'Change a server\'s power state. "stop" is graceful, "kill" forces the process to exit. Returns once the request is accepted, not when the state has changed. Check with pp_get_server_status.',
      input: {
        serverId,
        action: z.enum(['start', 'stop', 'restart', 'kill']),
      },
    },
    async (a) => {
      const warnings: string[] = [];
      if (a.action === 'stop' || a.action === 'restart') {
        const def = await client.request<{ run?: { stop?: string; stopCode?: number } }>(
          'GET',
          serverPath(a.serverId, '/definition'),
        );
        if (!def.run?.stop && !def.run?.stopCode) {
          warnings.push(
            'This server\'s definition has no stop command (run.stop), so a graceful stop cannot end it. Use action "kill" to force it down, or set run.stop with pp_update_definition.',
          );
        }
      }
      await client.request('POST', serverPath(a.serverId, `/${a.action}`));
      return { id: a.serverId, action: a.action, accepted: true, ...(warnings.length ? { warnings } : {}) };
    },
  );

  defineTool(
    server,
    'pp_read_console',
    {
      title: 'Read server console',
      readOnly: true,
      description:
        'Read recent console output. Returns the last `tail` lines plus a cursor (`epoch`). Pass the cursor back as `since` to fetch only new output.',
      input: {
        serverId,
        since: z.number().int().min(0).optional().describe('Cursor from a previous call; omit for the full buffer'),
        tail: z.number().int().min(1).max(2000).default(200),
      },
    },
    async (a) => {
      const { epoch, text } = await readConsole(client, a.serverId, a.since ?? 0);
      const { lines, dropped } = tailLines(text, a.tail);
      return { id: a.serverId, epoch, droppedLines: dropped, lines };
    },
  );

  defineTool(
    server,
    'pp_send_command',
    {
      title: 'Send console command',
      description: 'Send a command to a running server\'s console (stdin).',
      input: {
        serverId,
        command: z.string().min(1).max(2000),
      },
    },
    async (a) => {
      await client.request('POST', serverPath(a.serverId, '/console'), { text: a.command });
      return { id: a.serverId, sent: a.command };
    },
  );

  defineTool(
    server,
    'pp_list_nodes',
    {
      title: 'List nodes',
      readOnly: true,
      description: 'List the nodes (machines that run game servers) registered with the panel.',
      input: {},
    },
    async () => client.request('GET', '/api/nodes'),
  );

  defineTool(
    server,
    'pp_create_server',
    {
      title: 'Create server from template',
      description:
        'Create a new server from a template. Variable values override the template defaults. Unknown variable names are rejected. Set install=true to run the install (for example, a CurseForge modpack download). The server is created stopped, so it does not start until you call pp_power.',
      input: {
        name: z.string().min(1).max(100),
        nodeId: z.number().int().min(0).describe('Node to host the server on (see pp_list_nodes; 0 is the built-in LocalNode)'),
        templateRepo: z.number().int().min(0).default(0).describe('Template repo ID. 0 is the local repo.'),
        templateName: z.string().min(1).describe('Template name, e.g. "minecraft-curseforge"'),
        variables: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .default({})
          .describe('Variable values keyed by name, e.g. { "projectId": 123, "fileId": 0, "memory": 4096 }'),
        users: z.array(z.string().email()).default([]).describe('Emails of panel users to grant access to'),
        install: z.boolean().default(false).describe('Run the install right after creation'),
        waitSeconds: z.number().int().min(0).max(900).default(120).describe('When install=true, how long to wait for it to finish'),
      },
    },
    async (a) => {
      const repo = a.templateRepo;
      const template = await client.request<Record<string, unknown> & { data?: Record<string, { value?: unknown }> }>(
        'GET',
        `/api/templates/${repo}/${encodeURIComponent(a.templateName)}`,
      );
      const templateData = template.data ?? {};

      const unknown = Object.keys(a.variables).filter((k) => !(k in templateData));
      if (unknown.length) {
        throw new Error(
          `Unknown variables for template "${a.templateName}": ${unknown.join(', ')}. Valid names: ${Object.keys(templateData).join(', ')}`,
        );
      }

      const variables: Record<string, unknown> = {};
      for (const [key, def] of Object.entries(templateData)) {
        variables[key] = { ...def, value: key in a.variables ? a.variables[key] : def.value };
      }

      const { name: _name, readme: _readme, ...definition } = template;
      void _name;
      void _readme;

      // Same 8-character identifier shape the panel generates for itself.
      const id = randomBytes(4).toString('hex');
      await client.request('PUT', serverPath(id), {
        json: { ...definition, name: a.name, node: a.nodeId, users: a.users, data: variables },
      });

      const result: Record<string, unknown> = { id, name: a.name, template: a.templateName };
      if (a.install) {
        result.install = await runInstall(client, id, a.waitSeconds);
      }
      return result;
    },
  );

  defineTool(
    server,
    'pp_rename_server',
    {
      title: 'Rename server',
      description: 'Change a server\'s display name in the panel.',
      input: { serverId, name: z.string().min(1).max(100) },
    },
    async (a) => {
      await client.request('PUT', serverPath(a.serverId, `/name/${encodeURIComponent(a.name)}`));
      return { id: a.serverId, name: a.name };
    },
  );

  defineTool(
    server,
    'pp_install_server',
    {
      title: 'Install or reinstall server',
      description:
        'Run the server\'s install steps (download files, write config). The server must be stopped. Takes a backup first by default, because install steps can overwrite files. Waits up to waitSeconds and reports the outcome from the console. Set waitSeconds=0 to start the install and return right away.',
      input: {
        serverId,
        backup: z.boolean().default(true).describe('Back up the server before installing'),
        waitSeconds: z.number().int().min(0).max(900).default(120),
      },
    },
    async (a) => {
      await assertIdle(client, a.serverId, 'install');
      const result: Record<string, unknown> = { id: a.serverId };
      if (a.backup) {
        result.backup = await backupBeforeChange(client, a.serverId, 'install');
      }
      result.install = await runInstall(client, a.serverId, a.waitSeconds);
      return result;
    },
  );

  defineTool(
    server,
    'pp_delete_server',
    {
      title: 'Delete server',
      destructive: true,
      description:
        'Permanently delete a server from the panel and its node. Its files and backups are removed. Requires confirm: true, and the user should explicitly agree first.',
      input: {
        serverId,
        confirm: z.boolean().describe('Must be true'),
      },
    },
    async (a) => {
      requireConfirm(a.confirm, `delete server ${a.serverId}`);
      await client.request('DELETE', serverPath(a.serverId));
      return { id: a.serverId, deleted: true };
    },
  );
}

