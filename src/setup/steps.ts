import { claudeAiStep, claudeCodeStep } from "./instructions.ts";
import { pathStep, shimStep } from "./path.ts";
import { pairStep, remoteStep } from "./remote.ts";
import { sidecarStep } from "./sidecar.ts";
import type { SetupStep } from "./wizard.ts";

/** The wizard's steps, in order (SPEC §7). */
export async function defaultSteps(): Promise<SetupStep[]> {
	return [pathStep(), shimStep(), sidecarStep(), remoteStep(), pairStep(), claudeAiStep(), claudeCodeStep()];
}
