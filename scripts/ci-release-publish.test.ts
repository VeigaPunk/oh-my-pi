import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { packages } from "./ci-release-publish.ts";

interface Manifest {
	name?: string;
	version?: string;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	workspaces?: { catalog?: Record<string, string> };
}

const repoRoot = path.join(import.meta.dir, "..");
const manifests = await Promise.all(
	packages.map(async pkg => ({
		pkg,
		manifest: (await Bun.file(path.join(repoRoot, pkg.dir, "package.json")).json()) as Manifest,
	})),
);

function runtimeDependencies(manifest: Manifest): string[] {
	return Object.keys({
		...manifest.dependencies,
		...manifest.optionalDependencies,
		...manifest.peerDependencies,
	});
}

describe("publish workspace registration", () => {
	test("every first-party runtime dependency is in the publish set", () => {
		const publishedNames = manifests.map(({ manifest }) => manifest.name);
		for (const { pkg, manifest } of manifests) {
			for (const dependency of runtimeDependencies(manifest)) {
				if (dependency.startsWith("@oh-my-pi/")) expect(publishedNames).toContain(dependency);
			}
			expect(manifest.name, pkg.dir).toBeString();
		}
	});

	test("open-design is prepared before every published consumer", () => {
		const openDesignIndex = packages.findIndex(pkg => pkg.dir === "packages/open-design");
		expect(openDesignIndex).toBeGreaterThanOrEqual(0);
		for (const [index, { manifest }] of manifests.entries()) {
			if (runtimeDependencies(manifest).includes("@oh-my-pi/open-design")) {
				expect(index, manifest.name).toBeGreaterThan(openDesignIndex);
			}
		}
	});

	test("catalog pins match the published workspace versions", async () => {
		const root = (await Bun.file(path.join(repoRoot, "package.json")).json()) as Manifest;
		const catalog = root.workspaces?.catalog ?? {};
		for (const { manifest } of manifests) {
			if (!manifest.name) throw new Error("Publish package is missing a name");
			expect(catalog[manifest.name], manifest.name).toBe(manifest.version);
		}
	});
});
