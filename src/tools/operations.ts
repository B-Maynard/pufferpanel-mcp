import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assertIdle, serverPath } from '../operations.js';
import { defineTool, requireConfirm, type ToolContext } from './helpers.js';

const serverId = z.string().min(1).describe('Server ID');
const backupId = z.union([z.string(), z.number()]).describe('Backup ID from pp_list_backups');
const email = z.string().email();

export function registerOperationTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;

  defineTool(server, 'pp_list_backups', {
    title: 'List backups',
    readOnly: true,
    description: 'List a server\'s backups, newest first if the panel returns them that way.',
    input: { serverId },
  }, async (a) => client.request('GET', serverPath(a.serverId, '/backup')));

  defineTool(server, 'pp_create_backup', {
    title: 'Create backup',
    description:
      'Create a named backup of a server\'s files. Backups are the way back out of a bad change, so take one before risky edits or modpack changes.',
    input: {
      serverId,
      name: z
        .string()
        .min(1)
        .max(60)
        .regex(/^[A-Za-z0-9._-]+$/, 'Use letters, digits, dot, dash, or underscore'),
    },
  }, async (a) => {
    const res = await client.request('POST', serverPath(a.serverId, '/backup/create'), {
      query: { name: a.name },
    });
    return { id: a.serverId, name: a.name, result: res ?? { created: true } };
  });

  defineTool(server, 'pp_restore_backup', {
    title: 'Restore backup',
    destructive: true,
    description:
      'Restore a server from a backup. This overwrites the server\'s current files. The server must be stopped. Requires confirm: true, and the user should agree first.',
    input: { serverId, backupId, confirm: z.boolean().describe('Must be true') },
  }, async (a) => {
    requireConfirm(a.confirm, `restore backup ${a.backupId} over server ${a.serverId}`);
    await assertIdle(client, a.serverId, 'restore a backup');
    await client.request('POST', serverPath(a.serverId, `/backup/restore/${encodeURIComponent(String(a.backupId))}`));
    return { id: a.serverId, backupId: a.backupId, restored: true };
  });

  defineTool(server, 'pp_delete_backup', {
    title: 'Delete backup',
    destructive: true,
    description: 'Delete a backup permanently. Requires confirm: true, and the user should agree first.',
    input: { serverId, backupId, confirm: z.boolean().describe('Must be true') },
  }, async (a) => {
    requireConfirm(a.confirm, `delete backup ${a.backupId}`);
    await client.request('DELETE', serverPath(a.serverId, `/backup/${encodeURIComponent(String(a.backupId))}`));
    return { id: a.serverId, backupId: a.backupId, deleted: true };
  });

  defineTool(server, 'pp_list_tasks', {
    title: 'List scheduled tasks',
    readOnly: true,
    description: 'List a server\'s scheduled tasks (for example, a nightly restart or a backup job).',
    input: { serverId },
  }, async (a) => client.request('GET', serverPath(a.serverId, '/tasks')));

  defineTool(server, 'pp_run_task', {
    title: 'Run scheduled task',
    description: 'Run a server\'s scheduled task now.',
    input: { serverId, taskId: z.string().min(1) },
  }, async (a) => {
    await client.request('POST', serverPath(a.serverId, `/tasks/${encodeURIComponent(a.taskId)}/run`));
    return { id: a.serverId, taskId: a.taskId, started: true };
  });

  defineTool(server, 'pp_list_server_users', {
    title: 'List server users',
    readOnly: true,
    description: 'List the panel users who have access to a server and their scopes on it.',
    input: { serverId },
  }, async (a) => client.request('GET', serverPath(a.serverId, '/user')));

  defineTool(server, 'pp_set_server_user', {
    title: 'Grant or change user access',
    destructive: true,
    description:
      'Set a panel user\'s scopes on a server, replacing their current set. Common scopes: server.view, server.start, server.stop, server.console, server.console.send, server.files.view, server.files.edit, server.data.edit, server.data.edit.admin, server.definition.edit, server.backup.view, server.backup.create, server.backup.restore, server.users.view, server.users.edit, server.admin (full rights). Only grant what the user asked for.',
    input: {
      serverId,
      email,
      scopes: z.array(z.string().min(1)).min(1).describe('Full replacement list of scope names'),
    },
  }, async (a) => {
    await client.request('PUT', serverPath(a.serverId, `/user/${encodeURIComponent(a.email)}`), {
      json: { scopes: a.scopes },
    });
    return { id: a.serverId, email: a.email, scopes: a.scopes };
  });

  defineTool(server, 'pp_remove_server_user', {
    title: 'Remove user access',
    destructive: true,
    description: 'Remove a panel user\'s access to a server. Requires confirm: true, and the user should agree first.',
    input: { serverId, email, confirm: z.boolean().describe('Must be true') },
  }, async (a) => {
    requireConfirm(a.confirm, `remove ${a.email} from server ${a.serverId}`);
    await client.request('DELETE', serverPath(a.serverId, `/user/${encodeURIComponent(a.email)}`));
    return { id: a.serverId, email: a.email, removed: true };
  });
}
