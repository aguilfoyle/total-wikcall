import { startServer } from './server.js';

export { createMcpServer, startServer } from './server.js';

// Start when run directly (via node dist/mcp-server/index.js or tsx)
startServer().catch((err: unknown) => {
  console.error('Failed to start MCP server:', err);
  process.exit(1);
});
