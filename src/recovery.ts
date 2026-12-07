import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { guid, type SetupOptions } from "./options.js";

interface PolicyReplacement {
  servicePrincipalId: string;
  originalPolicyId: string;
  replacementPolicyId: string;
}

export interface PolicyRecovery {
  path: string;
  check(servicePrincipalId: string, policyId?: string): Promise<void>;
  save(replacement: PolicyReplacement): Promise<void>;
  clear(): Promise<void>;
}

// Keep this outside the working directory so restarting elsewhere still finds an interrupted swap.
export function policyRecovery(
  options: SetupOptions,
  directory = join(homedir(), ".entra-skody-setup")
): PolicyRecovery {
  const prefix = `${options.tenantId}-${options.appId}`;
  const path = join(directory, `${prefix}-${randomUUID()}.json`);
  const clear = async (): Promise<void> => rm(path, { force: true });

  return {
    path,
    clear,
    async check(servicePrincipalId, policyId) {
      let filenames: string[];
      try {
        filenames = await readdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw new Error(`Cannot read recovery directory ${directory}. Resolve it before continuing setup.`);
      }

      // Inspect every run for this app, including recovery files from older tool versions.
      for (const filename of filenames.sort()) {
        if (filename !== `${prefix}.json` && !(filename.startsWith(`${prefix}-`) && filename.endsWith(".json"))) {
          continue;
        }
        const pendingPath = join(directory, filename);
        let text: string;
        try {
          text = await readFile(pendingPath, "utf8");
        } catch (error) {
          // Its owner may have completed the swap since we listed the directory.
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw new Error(`Cannot read recovery file ${pendingPath}. Resolve it before continuing setup.`);
        }

        let replacement: PolicyReplacement;
        try {
          const value = JSON.parse(text);
          replacement = {
            servicePrincipalId: guid(value.servicePrincipalId, "Service principal ID"),
            originalPolicyId: guid(value.originalPolicyId, "Original policy ID"),
            replacementPolicyId: guid(value.replacementPolicyId, "Replacement policy ID"),
          };
        } catch {
          throw new Error(
            `Invalid recovery file ${pendingPath}. Verify the policy assignment before repairing this file.`
          );
        }

        if (replacement.servicePrincipalId !== servicePrincipalId) {
          throw new Error(
            `Service principal differs from recovery file ${pendingPath}. Inspect the assignment before continuing.`
          );
        }
        // Checking is read-only: another run may still be about to detach the original.
        if (policyId === replacement.originalPolicyId || policyId === replacement.replacementPolicyId) continue;
        throw new Error(
          `Policy recovery required for service principal ${servicePrincipalId}. ` +
            `Restore original policy ${replacement.originalPolicyId} or attach prepared policy ${replacement.replacementPolicyId}, then rerun. ` +
            `Recovery file: ${pendingPath}. No setup changes were made.`
        );
      }
    },
    async save(replacement) {
      await mkdir(directory, { recursive: true });
      // Each run writes and clears only its own file; a failed write must prevent detachment.
      await writeFile(path, JSON.stringify(replacement, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    },
  };
}
