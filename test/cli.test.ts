import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = join(root, "dist", "entra-skody-setup.mjs");
// Run the same checks against either the JS bundle or the standalone executable.
const executable = process.env.ENTRA_SKODY_SETUP_TEST_EXE;
const command = executable ?? process.execPath;
const prefix = executable ? [] : [bundle];
const args = ["--tenant", "11111111-1111-4111-8111-111111111111", "--app", "22222222-2222-4222-8222-222222222222"];

test("distribution --help works without an Azure CLI invocation", () => {
  const result = spawnSync(command, [...prefix, "--help"], {
    encoding: "utf8",
    env: { ...process.env, PATH: "" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Preview is the default/);
  assert.ok(result.stdout.includes("https://auth.skody.us/callback"));
});

test("distribution reports argument errors before authentication", () => {
  const result = spawnSync(command, [...prefix, "--tenant", "not-a-guid"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--tenant must be a GUID/);
  assert.doesNotMatch(result.stderr, /at main|ProcessOutput/);
});

for (const login of [false, true]) {
  test(
    login
      ? "interactive Azure login shows prompts and receives terminal input"
      : "Azure CLI token failures cannot leak captured credentials",
    () => {
      const temporaryRoot = join(root, ".agent", "temp");
      mkdirSync(temporaryRoot, { recursive: true });
      const directory = mkdtempSync(join(temporaryRoot, "mock-az-"));
      const fixture = join(directory, "azure-cli.cjs");
      const log = join(directory, "commands.jsonl");
      writeFileSync(
        fixture,
        `const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === 'cloud') {
  console.log('AzureCloud');
} else if (args[0] === 'login') {
  process.stderr.write('MOCK SIGN-IN PROMPT\\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', input => {
    if (input.includes('continue')) {
      console.log('MOCK SIGN-IN COMPLETE');
      process.exit(0);
    }
  });
  setTimeout(() => process.exit(7), 3000);
} else {
  console.log(JSON.stringify({tenant: '99999999-9999-4999-8999-999999999999', accessToken: 'TOKEN-MUST-STAY-PRIVATE'}));
}`
      );
      const windows = process.platform === "win32";
      const launcher = join(directory, windows ? "az.cmd" : "az");
      const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
      writeFileSync(
        launcher,
        windows
          ? `@"${process.execPath}" "${fixture}" %*\r\n`
          : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`
      );
      chmodSync(launcher, 0o755);
      try {
        // Put the fake az first on PATH; these tests never use a real Azure session.
        const result = spawnSync(command, [...prefix, ...args, ...(login ? ["--login"] : [])], {
          encoding: "utf8",
          input: login ? "continue\n" : undefined,
          timeout: 20_000,
          env: { ...process.env, PATH: `${directory}${windows ? ";" : ":"}${process.env.PATH ?? ""}` },
        });
        assert.ifError(result.error);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Cannot obtain a Graph token/, result.stderr);
        assert.doesNotMatch(result.stdout + result.stderr, /TOKEN-MUST-STAY-PRIVATE/);
        if (login) {
          assert.match(result.stderr, /MOCK SIGN-IN PROMPT/);
          assert.match(result.stdout, /MOCK SIGN-IN COMPLETE/);
        }
        const calls = readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        assert.deepEqual(calls[0], ["cloud", "show", "--query", "name", "--output", "tsv"]);
        assert.ok(calls[login ? 2 : 1]?.includes("11111111-1111-4111-8111-111111111111"));
        if (login) assert.equal(calls[1]?.[0], "login");
        assert.equal(calls.length, login ? 3 : 2);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );
}
