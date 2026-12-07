/**
 * Read-only CurseForge client used for modpack search and version lookups.
 * Needs a CurseForge API key (https://console.curseforge.com/). Minecraft is
 * game 432 and the "Modpacks" class is 4471.
 */

const MINECRAFT_GAME_ID = 432;
const MODPACK_CLASS_ID = 4471;
const FILE_STATUS_ALLOWED = new Set([4, 10]); // same statuses the panel's own installer accepts

export const RELEASE_TYPE_NAMES: Record<number, string> = { 1: 'release', 2: 'beta', 3: 'alpha' };

export interface ModpackSummary {
  projectId: number;
  name: string;
  slug: string;
  summary: string;
  downloads: number;
  url?: string;
}

export interface ModpackFile {
  fileId: number;
  displayName: string;
  fileName: string;
  releaseType: string;
  fileDate: string;
  gameVersions: string[];
  /** False when the mod author has disabled third-party distribution, which blocks installs. */
  downloadable: boolean;
  approved: boolean;
}

export class CurseForgeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'CurseForgeError';
  }
}

interface CfCall {
  path: string;
  query?: Record<string, string | number | undefined>;
}

export class CurseForgeClient {
  constructor(
    private readonly apiKey: string | undefined,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly baseUrl = 'https://api.curseforge.com/v1',
    private readonly timeoutMs = 30_000,
  ) {}

  get enabled(): boolean {
    return Boolean(this.apiKey);
  }

  private requireKey(): void {
    if (!this.apiKey) {
      throw new CurseForgeError(
        'CurseForge features need CURSEFORGE_API_KEY to be set in the MCP server environment.',
      );
    }
  }

  private async get<T>({ path, query }: CfCall): Promise<T> {
    this.requireKey();
    const qs = query
      ? '?' +
        Object.entries(query)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
          .join('&')
      : '';
    let res: Response;
    try {
      res = await this.fetchImpl(this.baseUrl + path + qs, {
        headers: { 'x-api-key': this.apiKey as string, Accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new CurseForgeError(`Could not reach the CurseForge API (${reason})`);
    }
    if (res.status === 403) {
      await res.body?.cancel();
      throw new CurseForgeError('CurseForge rejected the API key (HTTP 403)', 403);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new CurseForgeError(`CurseForge request ${path} failed with HTTP ${res.status}`, res.status);
    }
    return (await res.json()) as T;
  }

  async searchModpacks(query: string, limit: number): Promise<ModpackSummary[]> {
    const body = await this.get<{ data: CfMod[] }>({
      path: '/mods/search',
      query: {
        gameId: MINECRAFT_GAME_ID,
        classId: MODPACK_CLASS_ID,
        searchFilter: query,
        pageSize: limit,
      },
    });
    return body.data.map(toSummary);
  }

  async getModpack(projectId: number): Promise<ModpackSummary> {
    const body = await this.get<{ data: CfMod }>({ path: `/mods/${projectId}` });
    return toSummary(body.data);
  }

  async listFiles(projectId: number, limit: number): Promise<ModpackFile[]> {
    const body = await this.get<{ data: CfFile[] }>({
      path: `/mods/${projectId}/files`,
      query: { pageSize: limit },
    });
    return body.data.map(toFile).sort((a, b) => (a.fileDate < b.fileDate ? 1 : -1));
  }

  async getFile(projectId: number, fileId: number): Promise<ModpackFile> {
    const body = await this.get<{ data: CfFile }>({ path: `/mods/${projectId}/files/${fileId}` });
    return toFile(body.data);
  }

  /** Newest release file the panel's own installer would pick, or undefined if none. */
  async latestReleaseFile(projectId: number): Promise<ModpackFile | undefined> {
    const files = await this.listFiles(projectId, 50);
    return files.find((f) => f.releaseType === 'release' && f.approved && f.downloadable);
  }
}

interface CfMod {
  id: number;
  name: string;
  slug: string;
  summary: string;
  downloadCount: number;
  links?: { websiteUrl?: string };
}

interface CfFile {
  id: number;
  displayName: string;
  fileName: string;
  releaseType: number;
  fileDate: string;
  gameVersions: string[];
  fileStatus: number;
  downloadUrl: string | null;
}

function toSummary(mod: CfMod): ModpackSummary {
  return {
    projectId: mod.id,
    name: mod.name,
    slug: mod.slug,
    summary: mod.summary,
    downloads: mod.downloadCount,
    url: mod.links?.websiteUrl,
  };
}

function toFile(file: CfFile): ModpackFile {
  return {
    fileId: file.id,
    displayName: file.displayName,
    fileName: file.fileName,
    releaseType: RELEASE_TYPE_NAMES[file.releaseType] ?? `type ${file.releaseType}`,
    fileDate: file.fileDate,
    gameVersions: file.gameVersions,
    downloadable: file.downloadUrl !== null,
    approved: FILE_STATUS_ALLOWED.has(file.fileStatus),
  };
}
