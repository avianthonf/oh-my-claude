import { expect, test } from "bun:test";
import { connectorCount } from "../../src/remote/oauth.ts";
import { MemoryStore } from "../../src/remote/store.ts";

test("connectorCount counts distinct clients with an unrevoked token family", () => {
	const store = new MemoryStore();
	const state = store.read();
	state.families = {
		a: { clientId: "c1", revoked: false },
		b: { clientId: "c1", revoked: false },
		c: { clientId: "c2", revoked: true },
		d: { clientId: "c3", revoked: false },
	};
	store.write(state);
	expect(connectorCount(store)).toBe(2);
});

test("connectorCount is zero for a store with no families", () => {
	expect(connectorCount(new MemoryStore())).toBe(0);
});
