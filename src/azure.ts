import { $, chalk, usePowerShell } from "zx";
import { guid } from "./options.js";
import { createGraph, type Graph } from "./graph.js";

// Azure CLI manages sign-in and its credential cache; this tool keeps the Graph token in memory.
export async function connectToTenant(tenantId: string, login: boolean): Promise<Graph> {
  if (process.platform === "win32") usePowerShell();
  $.verbose = false;
  $.quiet = true;
  console.log(chalk.cyan("\nConnecting to Microsoft Entra..."));

  let cloud: string;
  try {
    cloud = (await $`az cloud show --query name --output tsv`.quiet()).stdout.trim();
  } catch {
    throw new Error("Azure CLI is required. Install it and make sure az is available in this terminal.");
  }
  if (cloud !== "AzureCloud") {
    throw new Error(
      "Select the Commercial cloud first: az cloud set --name AzureCloud. This tool does not change your Azure CLI cloud automatically."
    );
  }

  if (login) {
    console.log(chalk.cyan.bold("\nAzure CLI sign-in"));
    console.log(chalk.dim("Follow the terminal or browser prompts.\n"));
    try {
      // Set stdio before zx starts the process so prompts and input reach the terminal.
      await $({ stdio: "inherit" })`az login --tenant ${tenantId} --allow-no-subscriptions --output none`;
    } catch {
      throw new Error(
        "Azure CLI sign-in failed. Sign in with an account authorized to manage the customer's app and claims policies."
      );
    }
  }

  // Never log ProcessOutput: it includes the access token on stdout.
  try {
    // Request this tenant explicitly; the CLI's active subscription may belong elsewhere.
    const output =
      await $`az account get-access-token --tenant ${tenantId} --resource https://graph.microsoft.com/ --output json`.quiet();
    const value = JSON.parse(output.stdout) as { tenant?: unknown; accessToken?: unknown };
    if (
      guid(value.tenant, "Token tenant") !== tenantId ||
      typeof value.accessToken !== "string" ||
      !value.accessToken.trim()
    ) {
      throw new Error("Invalid token response.");
    }

    return createGraph(value.accessToken);
  } catch {
    throw new Error(
      "Cannot obtain a Graph token for the requested tenant. Re-run with --login; token output has been suppressed."
    );
  }
}
