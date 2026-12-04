import type { SetupStep } from "./wizard.ts";

/** The wizard's steps, in order (SPEC §7). */
export async function defaultSteps(): Promise<SetupStep[]> {
	return [];
}
