import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("distribution includes licenses for dependencies bundled inside zx", async () => {
  const require = createRequire(import.meta.url);
  const zxRoot = dirname(require.resolve("zx/package.json"));
  const notices = await readFile(fileURLToPath(new URL("../dist/THIRD_PARTY_NOTICES.txt", import.meta.url)), "utf8");
  const packages = new Set<string>();
  for (const filename of await readdir(join(zxRoot, "build"))) {
    if (!filename.endsWith(".cjs")) continue;
    const source = await readFile(join(zxRoot, "build", filename), "utf8");
    for (const match of source.matchAll(/^\/\/ node_modules\/((?:@[^/\s]+\/)?[^/\s]+)/gm)) packages.add(match[1]!);
  }
  assert.ok(packages.has("chalk"));
  for (const name of packages) assert.ok(notices.includes(`\n${name}@`), `Missing notice for ${name}`);

  // Check actual license text, including a dependency that node-fetch-native bundles itself.
  for (const copyright of ["Sindre Sorhus", "Isaac Z. Schlueter", "Node Fetch Team", "Anton Golub"]) {
    assert.ok(notices.includes(copyright), `Missing copyright notice for ${copyright}`);
  }
});
