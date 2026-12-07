import { $, chalk, fs, usePowerShell } from "zx";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  usePowerShell();
  // PowerShell needs the call operator for quoted executable paths.
  $.prefix = "& ";
}
$.verbose = false;

interface RuntimeInfo {
  version: string;
  platform: NodeJS.Platform;
  arch: string;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: {
    "target-node": { type: "string" },
    "node-license": { type: "string" },
    help: { type: "boolean" },
  },
});

if (values.help) {
  console.log(
    "Build a Node SEA with Node >=25.5.0. Optional: --target-node <node.exe> --node-license <LICENSE>. Target and builder versions must match. No downloads or installs are performed."
  );
} else {
  // The SEA builder and the embedded Node runtime must use the same version.
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major < 25 || (major === 25 && minor < 5)) {
    throw new Error(
      "Building the executable requires Node >=25.5.0 for --build-sea. The CLI itself supports Node >=22.18.0."
    );
  }
  const runtime = resolve(values["target-node"] ?? process.execPath);
  const target = await $({
    quiet: true,
  })`${runtime} -p ${"JSON.stringify({version:process.version,platform:process.platform,arch:process.arch})"}`.json<RuntimeInfo>();
  if (target.version !== process.version) throw new Error("Target Node and builder Node versions must match exactly.");

  const license = resolve(values["node-license"] ?? join(dirname(runtime), "LICENSE"));
  const licenseText = await fs.readFile(license, "utf8");
  if (!licenseText.trim()) throw new Error("The target Node distribution's LICENSE file is required.");

  // Rebuild first so the executable contains the current source.
  await $({ stdio: "inherit" })`${process.execPath} ${join(root, "scripts", "build.ts")}`;

  const temporary = join(root, ".agent", "temp", "sea");
  await fs.ensureDir(temporary);
  const output = join(root, "dist", target.platform === "win32" ? "entra-skody-setup.exe" : "entra-skody-setup");
  const config = join(temporary, "sea-config.json");

  // Embed the same ES module and license texts into the target Node executable.
  await fs.writeJson(
    config,
    {
      main: join(root, "dist", "entra-skody-setup.mjs"),
      mainFormat: "module",
      executable: runtime,
      output,
      disableExperimentalSEAWarning: true,
      // Leave runtime-specific snapshots and code caches out of cross-builds.
      useSnapshot: false,
      useCodeCache: false,
      execArgvExtension: "none",
      assets: {
        LICENSE: join(root, "LICENSE"),
        THIRD_PARTY_NOTICES: join(root, "dist", "THIRD_PARTY_NOTICES.txt"),
        NODE_LICENSE: license,
      },
    },
    { spaces: 2 }
  );

  await $({ stdio: "inherit" })`${process.execPath} --build-sea ${config}`;
  await fs.copyFile(license, join(root, "dist", "NODE_LICENSE.txt"));

  // Launch the packaged tool to catch startup or bundling failures.
  await $({ stdio: "inherit" })`${output} --help`;
  console.log(chalk.green(`Built and checked ${target.platform}-${target.arch} executable: ${output}`));
}
