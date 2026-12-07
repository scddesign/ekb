#!/usr/bin/env node
// stdout carries only the MCP protocol (T8e); diagnostics go to stderr.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './server.ts';

try {
  await buildServer().connect(new StdioServerTransport());
} catch (e) {
  process.stderr.write(`ekb-mcp: failed to start: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
  process.exit(1);
}
