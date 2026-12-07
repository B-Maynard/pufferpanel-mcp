import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readModpackSnapshot, setModpack } from '../modpacks.js';
import { defineTool, type ToolContext } from './helpers.js';

const serverId = z.string().min(1).describe('Server ID');

export function registerModpackTools(server: McpServer, ctx: ToolContext): void {
  const { client, cf } = ctx;

  defineTool(
    server,
    'pp_get_modpack',
    {
      title: 'Get server modpack',
      readOnly: true,
      description:
        'Show which CurseForge modpack a server uses (projectId and fileId). With CURSEFORGE_API_KEY set, also shows the modpack name, the installed file, and whether a newer release exists.',
      input: { serverId },
    },
    async (a) => {
      const { isModpack, snapshot } = await readModpackSnapshot(client, a.serverId);
      const result: Record<string, unknown> = {
        id: a.serverId,
        isModpackServer: isModpack,
        projectId: snapshot.projectId,
        fileId: snapshot.fileId,
      };
      if (snapshot.fileId === 0) {
        result.fileNote = 'fileId 0 means the newest approved release is used at install time';
      }
      if (isModpack && cf.enabled && snapshot.projectId > 0) {
        try {
          const mod = await cf.getModpack(snapshot.projectId);
          result.modpackName = mod.name;
          result.modpackUrl = mod.url;
          if (snapshot.fileId > 0) {
            result.installedFile = (await cf.getFile(snapshot.projectId, snapshot.fileId)).displayName;
          }
          const latest = await cf.latestReleaseFile(snapshot.projectId);
          if (latest) {
            result.latestRelease = { fileId: latest.fileId, displayName: latest.displayName, fileDate: latest.fileDate };
            result.updateAvailable = snapshot.fileId !== 0 && latest.fileId !== snapshot.fileId;
          }
        } catch (err) {
          result.curseforgeError = err instanceof Error ? err.message : String(err);
        }
      }
      return result;
    },
  );

  defineTool(
    server,
    'pp_search_modpacks',
    {
      title: 'Search CurseForge modpacks',
      readOnly: true,
      description:
        'Search CurseForge for Minecraft modpacks by name. Returns projectId values for pp_set_modpack. Requires CURSEFORGE_API_KEY.',
      input: {
        query: z.string().min(2).max(100),
        limit: z.number().int().min(1).max(50).default(10),
      },
    },
    async (a) => cf.searchModpacks(a.query, a.limit),
  );

  defineTool(
    server,
    'pp_list_modpack_files',
    {
      title: 'List modpack files',
      readOnly: true,
      description:
        'List the downloadable versions (files) of a CurseForge modpack, newest first, with release type, Minecraft versions, and whether the panel can install them. Requires CURSEFORGE_API_KEY.',
      input: {
        projectId: z.number().int().positive(),
        limit: z.number().int().min(1).max(50).default(20),
      },
    },
    async (a) => cf.listFiles(a.projectId, a.limit),
  );

  defineTool(
    server,
    'pp_set_modpack',
    {
      title: 'Set or update server modpack',
      destructive: true,
      description:
        'Point a modpack server at a CurseForge modpack version and install it. The server must be stopped. By default it backs up first, saves the new projectId and fileId, and runs the install. fileId 0 means the newest approved release; with CURSEFORGE_API_KEY set it resolves to a concrete file ID so the install is reproducible. Reports the install outcome. Installs can overwrite files, so the backup is the rollback path. Use pp_get_modpack first to see the current version.',
      input: {
        serverId,
        projectId: z.number().int().positive().describe('CurseForge project ID (see pp_search_modpacks)'),
        fileId: z.number().int().min(0).default(0).describe('CurseForge file ID, or 0 for the newest approved release'),
        backup: z.boolean().default(true).describe('Back up the server before changing the modpack'),
        install: z.boolean().default(true).describe('Run the install after saving the modpack'),
        waitSeconds: z.number().int().min(0).max(900).default(180),
      },
    },
    async (a) =>
      setModpack(client, cf, {
        serverId: a.serverId,
        projectId: a.projectId,
        fileId: a.fileId,
        backup: a.backup,
        install: a.install,
        waitSeconds: a.waitSeconds,
      }),
  );
}
