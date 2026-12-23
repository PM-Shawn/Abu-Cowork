import type { ToolDefinition } from '../../../types';
import { TOOL_NAMES } from '../toolNames';

/** What the model sees of `manage_mcp_server`, on this computer and in a cloud task that calls it here. */
export const mcpServerToolSpec: Pick<ToolDefinition, 'name' | 'description' | 'inputSchema'> = {
  name: TOOL_NAMES.MANAGE_MCP_SERVER,
  description: 'Search for, install, or ensure an MCP tool server is available; can also open Abu setup for a first-party capability or add a private/internal MCP service directly by URL. Note: this is not a general-purpose software installer.',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['search', 'install', 'ensure', 'open_setup', 'add_custom'],
        description: 'Operation type: search, install, ensure, open_setup (open the matching Abu first-party setup guide), or add_custom',
      },
      query: { type: 'string', description: 'Search keywords (required when action=search), e.g. "github", "slack", "database"' },
      name: { type: 'string', description: 'MCP server name (required when action=install/ensure/add_custom)' },
      env: {
        type: 'object',
        description: 'Environment variable key-value pairs (optional when action=install, e.g. API keys)',
      },
      args: {
        type: 'array',
        items: { type: 'string' },
        description: "Positional arguments for the server's configurable slots, in order (optional when action=install), e.g. the PostgreSQL connection string for \"postgres\"",
      },
      url: { type: 'string', description: 'MCP service URL (required when action=add_custom), e.g. "http://10.0.0.1:8080/mcp"' },
      headers: {
        type: 'object',
        description: 'HTTP request headers (optional when action=add_custom), e.g. {"Authorization": "Bearer token"}',
      },
    },
    required: ['action'],
  },
};
