import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MARKER } from "../../src/wrap/shim.ts";
import { parseModelRef, resolveOmp } from "../../src/daemon/omp.ts";
import { applySettings, getSetting, readConfig, setSetting, writeConfig } from "../../src/daemon/settings.ts";

function binDir(name: string, body: string): string {
	const dir = mkdtempSync(join(tmpdir(), `omc-${name}-`));
	const file = join(dir, "omp");
	writeFileSync(file, body);
	chmodSync(file, 0o755);
	return dir;
}

describe("resolveOmp", () => {
	test("skips a shim earlier on PATH and returns the real binary", () => {
		const shim = binDir("shim", `#!/bin/sh\n${MARKER}\nexec omp "$@"\n`);
		const real = binDir("real", "#!/bin/sh\necho real\n");
		try {
			expect(resolveOmp([shim, real].join(":"))).toBe(join(real, "omp"));
		} finally {
			rmSync(shim, { recursive: true, force: true });
			rmSync(real, { recursive: true, force: true });
		}
	});
	test("returns undefined when only a shim is on PATH", () => {
		const shim = binDir("only", `#!/bin/sh\n${MARKER}\n`);
		try {
			expect(resolveOmp(shim)).toBeUndefined();
		} finally {
			rmSync(shim, { recursive: true, force: true });
		}
	});
});

describe("parseModelRef", () => {
	test("accepts provider/modelId and undefined", () => {
		expect(parseModelRef("anthropic/claude-haiku-5-5")).toBe("anthropic/claude-haiku-5-5");
		expect(parseModelRef(undefined)).toBeUndefined();
	});
	test("rejects bare model ids and malformed refs", () => {
		expect(() => parseModelRef("gpt-5")).toThrow("provider/modelId");
		expect(() => parseModelRef("/x")).toThrow();
		expect(() => parseModelRef(42)).toThrow();
	});
});

describe("settings config.yml", () => {
	test("set creates nested keys, get reads them, and restartRequired is reported", () => {
		const dir = mkdtempSync(join(tmpdir(), "omc-cfg-"));
		const path = join(dir, "config.yml");
		try {
			writeFileSync(path, "symbolPreset: unicode\nretry:\n  enabled: true\n");
			const r = applySettings({ set: { "retry.maxRetries": 5, "bash.timeout": 9 }, get: ["retry.enabled", "retry.maxRetries"] }, path);
			expect(r.get).toEqual({ "retry.enabled": true, "retry.maxRetries": 5 });
			expect(r.set).toHaveLength(2);
			expect(r.restartRequired).toBe(true);
			const doc = readConfig(path);
			expect(getSetting(doc, "symbolPreset")).toBe("unicode");
			expect(getSetting(doc, "bash.timeout")).toBe(9);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("get-only requests write nothing and report restartRequired false", () => {
		const dir = mkdtempSync(join(tmpdir(), "omc-cfg-"));
		const path = join(dir, "missing.yml");
		try {
			const r = applySettings({ get: ["a.b"] }, path);
			expect(r).toEqual({ get: { "a.b": undefined }, set: [], restartRequired: false });
			expect(() => readConfig(path)).not.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("setSetting refuses to descend through a scalar", () => {
		const dir = mkdtempSync(join(tmpdir(), "omc-cfg-"));
		const path = join(dir, "config.yml");
		try {
			writeFileSync(path, "retry: 3\n");
			expect(() => setSetting(readConfig(path), "retry.enabled", true)).toThrow("not a mapping");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("a comment survives a set", () => {
		const dir = mkdtempSync(join(tmpdir(), "omc-cfg-"));
		const path = join(dir, "config.yml");
		try {
			writeFileSync(path, "# keep me\nretry:\n  enabled: true # inline\n");
			applySettings({ set: { "retry.maxRetries": 5 } }, path);
			const text = readFileSync(path, "utf8");
			expect(text).toContain("# keep me");
			expect(text).toContain("# inline");
			expect(getSetting(readConfig(path), "retry.maxRetries")).toBe(5);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("writeConfig round-trips a document", () => {
		const dir = mkdtempSync(join(tmpdir(), "omc-cfg-"));
		const path = join(dir, "nested", "config.yml");
		try {
			const doc = readConfig(path);
			doc.setIn(["a", "b"], [1, "x"]);
			writeConfig(doc, path);
			expect(readConfig(path).toJSON()).toEqual({ a: { b: [1, "x"] } });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
