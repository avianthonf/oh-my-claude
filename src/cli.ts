#!/usr/bin/env bun
import { runStdio } from "./mcp/stdio.ts";

const USAGE = `usage: oh-my-claude <command>

  mcp                  run the MCP server over stdio
  daemon               run the session daemon in the foreground
  wrap <cmd> [args]    run <cmd> on a PTY that exposes screen/type over OMC_WRAP_SOCK
  install-shim [--dir] write an omp shim that runs omp under wrap in interactive shells
  install-claude-code  print the command that registers this server with Claude Code
`;

const [command] = process.argv.slice(2);

switch (command) {
	case "mcp":
		await runStdio();
		break;
	case "daemon":
		// Lazy: importing the daemon starts it, so only the `daemon` subcommand may load it.
		await import("./daemon/main.ts");
		break;
	case "install-claude-code":
		console.log("claude mcp add oh-my-claude -- bunx github:<owner>/oh-my-claude mcp");
		break;
	case "wrap": {
		// Lazy: pulls in the headless terminal, which only this subcommand needs.
		const { runWrap } = await import("./wrap/run.ts");
		await runWrap(process.argv.slice(3));
		break;
	}
	case "install-shim": {
		// Lazy: keeps the shim writer out of every other subcommand's startup path.
		const { installShim } = await import("./wrap/shim.ts");
		const i = process.argv.indexOf("--dir");
		const { target, dir, onPath } = installShim(i >= 0 ? process.argv[i + 1] : undefined);
		console.log(`installed ${target}`);
		console.log(`alias for this shell (optional): alias omp='${target}'`);
		if (!onPath) console.log(`add to PATH before the real omp: export PATH="${dir}:$PATH"`);
		break;
	}
	default:
		process.stderr.write(USAGE);
		process.exit(command ? 2 : 0);
}
