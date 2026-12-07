import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';

export interface ToolContext {
  client: import('../panel-client.js').PanelClient;
  cf: import('../curseforge.js').CurseForgeClient;
  config: import('../config.js').Config;
}

export interface ToolSpec<S extends z.ZodRawShape> {
  title: string;
  description: string;
  input?: S;
  /** Read-only tools never change panel state. */
  readOnly?: boolean;
  /** Destructive tools delete data or overwrite user content. Clients should confirm these. */
  destructive?: boolean;
}

type Args<S extends z.ZodRawShape> = { [K in keyof S]: z.infer<S[K]> };

/** Register a tool with uniform result and error formatting. */
export function defineTool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  spec: ToolSpec<S>,
  handler: (args: Args<S>) => Promise<unknown>,
): void {
  server.registerTool(
    name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: (spec.input ?? {}) as S,
      annotations: {
        title: spec.title,
        readOnlyHint: spec.readOnly ?? false,
        destructiveHint: spec.destructive ?? false,
        openWorldHint: true,
      },
    },
    // The SDK's generic callback typing cannot follow a generic zod shape, so the
    // boundary is cast here. Inputs are already validated by the SDK against the shape.
    (async (args: Args<S>) => {
      try {
        const value = await handler(args);
        return textResult(value);
      } catch (err) {
        return errorResult(err);
      }
    }) as never,
  );
}

const MAX_RESULT_CHARS = 200_000;

export function textResult(value: unknown) {
  let text = typeof value === 'string' ? value : JSON.stringify(value ?? { ok: true }, null, 2);
  if (text.length > MAX_RESULT_CHARS) {
    text = text.slice(0, MAX_RESULT_CHARS) + `\n\n[truncated: ${text.length - MAX_RESULT_CHARS} more characters]`;
  }
  return { content: [{ type: 'text' as const, text }] };
}

export function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}

/** Guard for tools that delete or overwrite data. The client must pass `confirm: true`. */
export function requireConfirm(confirm: boolean | undefined, what: string): void {
  if (confirm !== true) {
    throw new Error(`Refusing to ${what} without confirm: true. Ask the user before retrying.`);
  }
}
