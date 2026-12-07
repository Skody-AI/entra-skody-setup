import { build } from "esbuild";
import { chalk, fs } from "zx";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "dist", "entra-skody-setup.mjs");
await fs.ensureDir(dirname(output));

// Bundle the CLI and its dependencies into one distributable ES module.
const result = await build({
  absWorkingDir: root,
  entryPoints: ["src/cli.ts"],
  outfile: output,
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  metafile: true,
  legalComments: "external",
  // Bundled CommonJS dependencies use require() to load Node's built-in modules.
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire as __bundleCreateRequire } from "node:module";\nconst require = __bundleCreateRequire(import.meta.url);',
  },
  logLevel: "warning",
});

// Keep dependency license texts alongside the self-contained JS distribution.
interface PackageMetadata {
  name: string;
  version: string;
  license?: string;
}

const packages = new Map<string, PackageMetadata>();
// Collect licenses only for dependencies that actually enter the bundle.
for (const input of Object.keys(result.metafile.inputs)) {
  if (!input.replaceAll("\\", "/").includes("node_modules/")) continue;
  let directory = dirname(resolve(root, input));
  while (dirname(directory) !== directory) {
    try {
      const pkg: PackageMetadata = await fs.readJson(join(directory, "package.json"));
      if (pkg.name) packages.set(directory, pkg);
      break;
    } catch {
      directory = dirname(directory);
    }
  }
}

const notices: string[] = [];
for (const [directory, pkg] of [...packages].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
  notices.push(`${pkg.name} ${pkg.version}\nLicense: ${pkg.license ?? "see license text"}`);
  const filenames: string[] = await fs.readdir(directory);
  const licenses = filenames.filter((name) => /^(license|copying|notice)(?:[._-].*)?$/i.test(name));
  if (!licenses.length) throw new Error(`Missing bundled dependency license text: ${pkg.name}`);
  for (const name of licenses) notices.push(await fs.readFile(join(directory, name), "utf8"));
  if (pkg.name === "zx") {
    // zx already bundles its dependencies; esbuild cannot discover their package licenses.
    notices.push(await fs.readFile(join(root, "licenses", `zx-${pkg.version}.txt`), "utf8"));
  }
}

await fs.writeFile(join(root, "dist", "THIRD_PARTY_NOTICES.txt"), notices.join("\n\n--------------------\n\n") + "\n");
await fs.chmod(output, 0o755);
console.log(chalk.green(`Built ${output}`));
