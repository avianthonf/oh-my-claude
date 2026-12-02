/** Anything that shows a screen and accepts typed input: a PTY child or a tmux pane. */
export interface TypeTarget {
	screen(): Promise<string>;
	type(text: string, enter: boolean): Promise<void>;
}

/**
 * Types `text` only once `re` matches the current screen. Polls until `timeoutMs`; never types
 * when the pattern does not appear, and returns the screen so the caller can report it.
 */
export async function expectThenType(
	target: TypeTarget,
	re: RegExp,
	text: string,
	timeoutMs: number,
	enter = true,
): Promise<{ ok: true } | { ok: false; screen: string }> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const screen = await target.screen();
		if (re.test(screen)) {
			await target.type(text, enter);
			return { ok: true };
		}
		if (Date.now() >= deadline) return { ok: false, screen };
		await Bun.sleep(100);
	}
}
