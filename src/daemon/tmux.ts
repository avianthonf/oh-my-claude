import { run } from "./exec.ts";
import type { TypeTarget } from "./expect.ts";

/** The tmux pane an omp session runs in (`$TMUX_PANE`). */
export class TmuxPane implements TypeTarget {
	constructor(readonly pane: string) {}

	async screen(): Promise<string> {
		const out = await tmux(["capture-pane", "-p", "-t", this.pane]);
		return out.replace(/\s+$/, "");
	}

	async type(text: string, enter: boolean): Promise<void> {
		await tmux(["send-keys", "-t", this.pane, "-l", "--", text]);
		if (enter) await tmux(["send-keys", "-t", this.pane, "Enter"]);
	}
}

async function tmux(args: string[]): Promise<string> {
	const r = await run(["tmux", ...args]);
	if (r.code !== 0) throw new Error(`tmux ${args[0]} failed: ${r.stderr.trim()}`);
	return r.stdout;
}
