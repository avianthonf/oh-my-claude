#!/usr/bin/env bun
import { runStdio } from "./mcp/stdio.ts";

const USAGE = `usage: oh-my-claude <command>

  mcp [--remote NAME [--token-env VAR]]
                       run the MCP server over stdio (--remote: proxy to a remote server)
  remote <sub>         setup|enable|disable|status|pair|allow <cidr>|token|revoke --all
  daemon               run the session daemon in the foreground
  wrap <cmd> [args]    run <cmd> on a PTY that exposes screen/type over OMC_WRAP_SOCK
  install-shim [--dir] write the omp shim and the oh-my-claude launcher (both to ~/.local/bin by default)
  setup [--yes] [--dry-run]
                       guided first-time setup (PATH, shim, sidecar, remote, pairing, connector settings); re-runnable
  install-claude-code  print the command that registers this server with Claude Code
  dev install-stable [<commit>]
                       install the plugin from a committed revision (frozen worktree; default HEAD)
`;

const [command] = process.argv.slice(2);

switch (command) {
	case "mcp": {
		const i = process.argv.indexOf("--remote");
		if (i < 0) {
			await runStdio();
			break;
		}
		// Lazy: the remote proxy and its sidecar plumbing are only needed for --remote.
		const { runRemoteMcp } = await import("./remote-cli/mcp-remote.ts");
		const t = process.argv.indexOf("--token-env");
		const remote = process.argv[i + 1] ?? "";
		if (!remote || remote.startsWith("--")) {
			process.stderr.write("usage: oh-my-claude mcp --remote NAME [--token-env VAR]\n");
			process.exit(2);
		}
		process.exit(await runRemoteMcp({ remote, tokenEnv: t >= 0 ? (process.argv[t + 1] ?? "OMC_TOKEN") : "OMC_TOKEN" }));
	}
	case "setup": {
		// Lazy: the wizard pulls in the remote and install code.
		const { runSetup, terminalIo } = await import("./setup/wizard.ts");
		const { defaultSteps } = await import("./setup/steps.ts");
		const args = process.argv.slice(3);
		const r = await runSetup(await defaultSteps(), terminalIo(), { yes: args.includes("--yes"), dryRun: args.includes("--dry-run") });
		process.exit(r.exitCode);
	}
	case "remote": {
		// Lazy: setup downloads and verifies the sidecar; nothing else needs that code.
		const { runRemote, defaultDeps } = await import("./remote-cli/commands.ts");
		const { version } = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as { version: string };
		process.exit(await runRemote(process.argv.slice(3), defaultDeps(version)));
	}
	case "daemon":
		// Lazy: importing the daemon starts it, so only the `daemon` subcommand may load it.
		await import("./daemon/main.ts");
		break;
	case "install-claude-code": {
		// Lazy, like every subcommand here: the tool list pulls in the MCP SDK, which other commands don't need.
		const { claudeCodeLines } = await import("./setup/instructions.ts");
		for (const line of claudeCodeLines()) console.log(line);
		break;
	}
	case "wrap": {
		// Lazy: pulls in the headless terminal, which only this subcommand needs.
		const { runWrap } = await import("./wrap/run.ts");
		await runWrap(process.argv.slice(3));
		break;
	}
	case "install-launcher": {
		// Lazy, like every subcommand here: keeps CLI startup cost per command.
		const { installLauncher } = await import("./wrap/launcher.ts");
		const i = process.argv.indexOf("--dir");
		const launcher = installLauncher(i >= 0 ? process.argv[i + 1] : undefined);
		console.log(`installed ${launcher.target}`);
		if (!launcher.onPath) console.log(`add to PATH: export PATH="${launcher.dir}:$PATH"`);
		break;
	}
	case "install-shim": {
		// Lazy: keeps the shim writer out of every other subcommand's startup path.
		const { installShim } = await import("./wrap/shim.ts");
		const { installLauncher } = await import("./wrap/launcher.ts");
		const i = process.argv.indexOf("--dir");
		const dirArg = i >= 0 ? process.argv[i + 1] : undefined;
		const { target, dir, onPath } = installShim(dirArg);
		const launcher = installLauncher(dirArg);
		console.log(`installed ${target}`);
		console.log(`installed ${launcher.target}`);
		console.log(`alias for this shell (optional): alias omp='${target}'`);
		if (!onPath) console.log(`add to PATH before the real omp: export PATH="${dir}:$PATH"`);
		break;
	}
	case "dev": {
		if (process.argv[3] !== "install-stable") {
			process.stderr.write("usage: oh-my-claude dev install-stable [<commit>]\n");
			process.exit(2);
		}
		const { installStable } = await import("./dev/install-stable.ts");
		const repo = new URL("..", import.meta.url).pathname;
		const r = installStable(repo, process.argv[4]);
		console.log(`installed ${r.commit} from ${r.dir} (code hash ${r.hash})`);
		break;
	}
	default:
		process.stderr.write(USAGE);
		process.exit(command ? 2 : 0);
}
