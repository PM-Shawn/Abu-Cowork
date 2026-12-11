import type { ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import type { ToolDefinition, ToolParameter, ToolResult, ToolResultContent } from '@/types';
import { parseToolUiMetadata } from './appResources';

// How an MCP tool appears to the model and how its answer comes back: shared by the
// desktop's MCPClientManager and the server's connector sessions, so a connector's tools
// carry the same names, schemas and results in both places.

type McpTool = ListToolsResult['tools'][number];

/** A tool's model-facing fields; the caller adds `execute`. */
export type McpToolDescription = Pick<ToolDefinition, 'name' | 'description' | 'externalEffect' | 'inputSchema' | 'ui'>;

/** What `callTool` answers, as far as the conversion reads it. */
export interface McpCallResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}

/** Extract the primary type string from a JSON Schema property (handles type arrays) */
function getPropType(prop: Record<string, unknown>): string {
  const t = prop.type;
  if (typeof t === 'string') return t;
  if (Array.isArray(t)) {
    // e.g. ["number", "null"] — pick first non-null entry
    const nonNull = (t as string[]).find((x) => x !== 'null');
    return nonNull ?? 'string';
  }
  return 'string';
}

/** Build ToolParameter map from an MCP inputSchema */
function buildToolProperties(
  inputSchema: { properties?: Record<string, Record<string, unknown>>; required?: string[] },
): Record<string, ToolParameter> {
  const properties: Record<string, ToolParameter> = {};
  if (inputSchema.properties) {
    for (const [key, prop] of Object.entries(inputSchema.properties)) {
      properties[key] = {
        ...prop,
        type: getPropType(prop),
        description: (prop.description as string) ?? '',
      } as ToolParameter;
    }
  }
  return properties;
}

/**
 * The tool as the model sees it: named `<server>__<tool>`, with a write assumed unless
 * the server marks the tool read-only (the MCP default).
 */
export function describeMcpTool(serverName: string, tool: McpTool): McpToolDescription {
  const ui = parseToolUiMetadata(tool._meta);
  const properties = buildToolProperties(tool.inputSchema as Parameters<typeof buildToolProperties>[0]);
  return {
    name: `${serverName}__${tool.name}`,
    description: tool.description ?? '',
    externalEffect: tool.annotations?.readOnlyHint === true ? 'none' : 'always',
    inputSchema: { type: 'object', properties, required: tool.inputSchema.required },
    ...(ui ? { ui } : {}),
  };
}

/**
 * Coerce string values → number where the tool schema declares a numeric type.
 * LLMs occasionally pass large integer IDs (e.g. Chrome tabId) as quoted strings.
 * Returns the original object unchanged if no coercion was needed.
 */
export function coerceNumericArgs(
  tool: Pick<ToolDefinition, 'inputSchema'>,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const props = tool.inputSchema?.properties;
  if (!props) return args;

  let changed = false;
  const result: Record<string, unknown> = { ...args };

  for (const [key, param] of Object.entries(props)) {
    const type = (param as ToolParameter).type;
    const isNumeric = type === 'number' || type === 'integer';
    if (isNumeric && typeof result[key] === 'string') {
      const coerced = Number(result[key]);
      if (!isNaN(coerced)) {
        result[key] = coerced;
        changed = true;
      }
    }
  }

  return changed ? result : args;
}

/** Text results join into one string; a result with an image keeps every block. */
export function toToolResult(result: McpCallResult): ToolResult {
  if (result.content && Array.isArray(result.content)) {
    const hasImages = result.content.some((c) => c.type === 'image' && c.data);
    if (hasImages) {
      // Return rich content blocks so images are preserved for LLM and UI
      const blocks: ToolResultContent[] = result.content.map((c) => {
        if (c.type === 'image' && c.data) {
          return {
            type: 'image' as const,
            source: {
              type: 'base64' as const,
              media_type: c.mimeType ?? 'image/png',
              data: c.data,
            },
          };
        }
        if (c.type === 'text') {
          return { type: 'text' as const, text: c.text ?? '' };
        }
        return { type: 'text' as const, text: JSON.stringify(c) };
      });
      return blocks;
    }
    // Text-only results — return as plain string
    return result.content
      .map((c) => {
        if (c.type === 'text') return c.text;
        return JSON.stringify(c);
      })
      .join('\n');
  }

  return JSON.stringify(result);
}
