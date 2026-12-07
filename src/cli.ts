import { chalk } from "zx";
import { connectToTenant } from "./azure.js";
import { readOptions, type CliOptions } from "./options.js";
import { policyRecovery } from "./recovery.js";
import {
  readConfiguration,
  prepareChanges,
  updateLoginSettings,
  updateEmployeeClaim,
  verifySetup,
  type Configuration,
  type Changes,
} from "./setup.js";

// Inspect and preview first. Only --apply enters the write-and-verify steps.
try {
  const options = readOptions();
  const graph = await connectToTenant(options.tenantId, options.login);
  const recovery = policyRecovery(options);
  const configuration = await readConfiguration(graph, options);
  await recovery.check(configuration.servicePrincipalId, configuration.policy?.id);
  const changes = prepareChanges(configuration, options);

  showChanges(configuration, changes, options);

  if (options.apply) {
    await updateLoginSettings(graph, options, configuration, changes);
    await updateEmployeeClaim(graph, options, configuration, changes, recovery);
    await verifySetup(graph, options, configuration, changes);
    console.log(chalk.green.bold("\nSetup verified.") + " Callbacks and employee_id claim are configured.\n");
  }
} catch (error) {
  console.error(`\n${chalk.red.bold("Error:")} ${error instanceof Error ? error.message : "Setup failed."}\n`);
  process.exitCode = 1;
}

function showChanges(configuration: Configuration, changes: Changes, options: CliOptions): void {
  const mode = options.apply ? chalk.yellow.bold("[APPLY]") : chalk.cyan.bold("[PREVIEW]");
  console.log(`\n${chalk.cyan.bold("Skody Entra setup")}  ${mode}`);
  console.log(chalk.dim("--------------------------------------------------------"));
  console.log(`  ${chalk.dim("Application")}  ${chalk.bold(JSON.stringify(configuration.application.displayName))}`);
  console.log(`  ${chalk.dim("Client ID")}    ${options.appId}`);
  console.log(`  ${chalk.dim("Tenant ID")}    ${options.tenantId}`);

  console.log(chalk.bold("\nChanges"));
  for (const uri of changes.addedRedirectUris) {
    console.log(`  ${chalk.yellow("+")} Add Web callback: ${chalk.cyan(uri)}`);
  }
  if (changes.enableMappedClaims) {
    console.log(`  ${chalk.yellow("+")} Enable mapped claims: ${chalk.bold("api.acceptMappedClaims = true")}`);
  }

  const actions = {
    none: "Employee claim already configured: employeeId -> employee_id",
    create: "Map employeeId -> employee_id: create and assign a policy",
    update: "Map employeeId -> employee_id: update this app's policy",
    clone: "Map employeeId -> employee_id: copy the shared policy for this app",
  };
  console.log(
    changes.policyAction === "none"
      ? chalk.dim(`  = ${actions.none}`)
      : `  ${chalk.yellow("+")} ${actions[changes.policyAction]}`
  );

  if (!changes.applicationPatch && changes.policyAction === "none") {
    console.log(chalk.green("\nNo changes needed.\n"));
  } else if (!options.apply) {
    console.log(chalk.bold("\nNext step"));
    console.log(`  ${chalk.yellow("Preview only.")} Run again with ${chalk.bold("--apply")} to make these changes.\n`);
  } else {
    console.log(chalk.yellow("\nApplying changes...\n"));
  }
}
