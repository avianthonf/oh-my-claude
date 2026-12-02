import { run } from "./exec.ts";
import type { TypeTarget } from "./expect.ts";

/** The tmux pane an omp session runs in (`$TMUX_PANE`) on the server at `socket` (`$TMUX`), if known. */
export class TmuxPane implements TypeTarget {
	constructor(readonly pane: string, readonly socket?: string) {}

	async screen(): Promise<string> {
		const out = await tmux(this.socket, ["capture-pane", "-p", "-t", this.pane]);
		return out.replace(/\s+$/, "");
	}

	async type(text: string, enter: boolean): Promise<void> {
		await tmux(this.socket, ["send-keys", "-t", this.pane, "-l", "--", text]);
		if (enter) await tmux(this.socket, ["send-keys", "-t", this.pane, "Enter"]);
	}
}

async function tmux(socket: string | undefined, args: string[]): Promise<string> {
	const r = await run(["tmux", ...(socket ? ["-S", socket] : []), ...args]);
	if (r.code !== 0) throw new Error(`tmux ${args[0]} failed: ${r.stderr.trim()}`);
	return r.stdout;
}
