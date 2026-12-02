import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DaemonClient } from "./daemon-client.ts";
import { registerTools } from "./tools.ts";

/** Runs the oh-my-claude MCP server over stdio (Claude Code). */
export async function runStdio(): Promise<void> {
	const server = new McpServer({ name: "oh-my-claude", version: "0.1.0" });
	registerTools(server, new DaemonClient().call);
	await server.connect(new StdioServerTransport());
}
