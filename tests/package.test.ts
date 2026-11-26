import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { installPluginLocal } from "../scripts/install-plugin-local.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = path.join(root, "dist");

test("built dist passes local installer admission and loads backend.cjs via native createRequire", () => {
	assert.ok(fs.existsSync(path.join(dist, "manifest.json")), "Run npm run build before testing package output");
	assert.ok(fs.existsSync(path.join(dist, "main.js")));
	assert.ok(fs.existsSync(path.join(dist, "backend.cjs")));
	assert.ok(fs.existsSync(path.join(dist, "styles.css")));

	const tmpPlugins = fs.mkdtempSync(path.join(os.tmpdir(), "lh-anki-install-test-"));
	try {
		const res = installPluginLocal({ project: root, pluginsDirectory: tmpPlugins });
		assert.equal(res.id, "anki-export");
		assert.equal(res.copied, true);
		assert.ok(fs.existsSync(path.join(res.directory, "manifest.json")));

		const backendPath = path.join(res.directory, "backend.cjs");
		const loaded = createRequire(backendPath)(backendPath) as { activate?: unknown };
		assert.equal(typeof loaded.activate, "function");
	} finally {
		fs.rmSync(tmpPlugins, { recursive: true, force: true });
	}
});
