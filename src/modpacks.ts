import type { PanelClient } from './panel-client.js';
import { isPlainObject } from './util.js';
import { assertIdle, backupBeforeChange, getStatus, runInstall, serverPath } from './operations.js';
import type { CurseForgeClient, ModpackFile } from './curseforge.js';

/** Variable names the minecraft-curseforge template uses to pick a modpack. */
export const PROJECT_VAR = 'projectId';
export const FILE_VAR = 'fileId';

export function isCurseforgeModpackDefinition(definition: Record<string, unknown>): boolean {
  const install = definition.install;
  return (
    Array.isArray(install) &&
    install.some((step) => isPlainObject(step) && step.type === 'curseforge')
  );
}

/** Read a variable's current value. The panel returns `{ value, ... }` objects; plain values are accepted too. */
export function variableValue(variables: Record<string, unknown>, name: string): unknown {
  const entry = variables[name];
  if (isPlainObject(entry)) {
    return entry.value;
  }
  return entry;
}

export function toInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

export interface ModpackSnapshot {
  projectId: number;
  fileId: number;
}

export async function readModpackSnapshot(client: PanelClient, serverId: string): Promise<{
  isModpack: boolean;
  snapshot: ModpackSnapshot;
}> {
  const definition = await client.request<Record<string, unknown>>('GET', serverPath(serverId, '/definition'));
  const variables = isPlainObject(definition.data) ? definition.data : {};
  return {
    isModpack: isCurseforgeModpackDefinition(definition),
    snapshot: {
      projectId: toInt(variableValue(variables, PROJECT_VAR)),
      fileId: toInt(variableValue(variables, FILE_VAR)),
    },
  };
}

export interface SetModpackArgs {
  serverId: string;
  projectId: number;
  /** 0 means "newest approved release" */
  fileId: number;
  backup: boolean;
  install: boolean;
  waitSeconds: number;
}

/**
 * Point a server at a CurseForge modpack, optionally back it up first and run the install.
 * Validates against CurseForge when an API key is configured.
 */
export async function setModpack(
  client: PanelClient,
  cf: CurseForgeClient,
  args: SetModpackArgs,
): Promise<Record<string, unknown>> {
  const { isModpack, snapshot: previous } = await readModpackSnapshot(client, args.serverId);
  if (!isModpack) {
    throw new Error(
      'This server has no CurseForge install step, so it is not a modpack server. Create it from the "minecraft-curseforge" template (pp_create_server), or check pp_get_definition.',
    );
  }
  await assertIdle(client, args.serverId, 'change the modpack');

  let fileId = args.fileId;
  let fileInfo: ModpackFile | undefined;
  const warnings: string[] = [];

  if (cf.enabled) {
    const mod = await cf.getModpack(args.projectId);
    if (fileId > 0) {
      fileInfo = await cf.getFile(args.projectId, fileId);
    } else {
      fileInfo = await cf.latestReleaseFile(args.projectId);
      if (!fileInfo) {
        throw new Error(`No approved release file was found for "${mod.name}" (project ${args.projectId}).`);
      }
      fileId = fileInfo.fileId;
    }
    if (!fileInfo.downloadable) {
      throw new Error(
        `File ${fileId} of "${mod.name}" has third-party distribution disabled by its author, so the panel cannot download it.`,
      );
    }
    if (!fileInfo.approved) {
      warnings.push(`File ${fileId} is not in an approved state on CurseForge; the install may fail.`);
    }
  } else if (fileId === 0) {
    warnings.push('No CURSEFORGE_API_KEY is set, so fileId 0 is stored as "latest" and the version was not checked.');
  }

  const result: Record<string, unknown> = {
    id: args.serverId,
    modpack: { projectId: args.projectId, fileId, fileName: fileInfo?.displayName ?? null },
    previous,
  };
  if (warnings.length) {
    result.warnings = warnings;
  }

  if (args.backup) {
    result.backup = await backupBeforeChange(client, args.serverId, `modpack-${args.projectId}`);
  }

  await client.request('PUT', serverPath(args.serverId, '/data'), {
    json: { [PROJECT_VAR]: args.projectId, [FILE_VAR]: fileId },
  });

  if (args.install) {
    result.install = await runInstall(client, args.serverId, args.waitSeconds);
    const status = await getStatus(client, args.serverId);
    result.status = status;
  } else {
    result.install = { state: 'not_run', message: 'Modpack saved. Run pp_install_server to apply it.' };
  }
  return result;
}
