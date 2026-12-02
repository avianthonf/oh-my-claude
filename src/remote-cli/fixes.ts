/** Sidecar status events the CLI renders (contract: `{"event":"error","code",...}` on the sidecar's stdout). */
export interface SidecarError {
	code: "https_disabled" | "funnel_not_allowed" | "already_running" | "other";
	message: string;
	fixURL?: string;
}

export const DNS_ADMIN_URL = "https://login.tailscale.com/admin/dns";
export const ACL_ADMIN_URL = "https://login.tailscale.com/admin/acls/file";
export const FUNNEL_ACL_SNIPPET = `"nodeAttrs": [{"target": ["autogroup:member"], "attr": ["funnel"]}]`;

/** Human-readable lines telling the user exactly what to change in the Tailscale admin console. */
export function fixLinesFor(err: SidecarError): string[] {
	switch (err.code) {
		case "https_disabled":
			return [
				`fix: enable HTTPS certificates for your tailnet: ${DNS_ADMIN_URL}`,
				`then rerun: oh-my-claude remote setup`,
			];
		case "funnel_not_allowed":
			return [
				`fix: allow Funnel for your devices in the ACL policy: ${ACL_ADMIN_URL}`,
				`add to the policy: ${FUNNEL_ACL_SNIPPET}`,
				`then rerun: oh-my-claude remote setup`,
			];
		default:
			return [`error: ${err.message}`, ...(err.fixURL ? [`see: ${err.fixURL}`] : [])];
	}
}

/** The stable connector URL: the sidecar's public (Funnel) base URL plus `/mcp`. */
export function connectorURL(readyURL: string): string {
	return `${readyURL.replace(/\/+$/, "")}/mcp`;
}
