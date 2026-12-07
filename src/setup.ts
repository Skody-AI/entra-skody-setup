import { isDeepStrictEqual } from "node:util";
import { GraphError, type Graph } from "./graph.js";
import { guid, type SetupOptions } from "./options.js";
import type { PolicyRecovery } from "./recovery.js";

type ObjectValue = Record<string, unknown>;

interface Application {
  id: string;
  appId: string;
  displayName: string;
  signInAudience: string;
  web: ObjectValue | null;
  api: ObjectValue | null;
}

interface Policy {
  id: string;
  displayName: string;
  definition: string[];
  isOrganizationDefault?: boolean;
}

export interface Configuration {
  application: Application;
  servicePrincipalId: string;
  policy: Policy | null;
  consumers: string[];
}

export interface Changes {
  applicationPatch: { web: ObjectValue; api: ObjectValue } | null;
  policyAction: "none" | "create" | "update" | "clone";
  definition: ObjectValue;
  addedRedirectUris: string[];
  enableMappedClaims: boolean;
}

function object(value: unknown, label: string): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}.`);
  return value as ObjectValue;
}

function uris(web: ObjectValue | null): string[] {
  const value = web?.redirectUris ?? [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error("Invalid existing Web redirect URIs.");
  }
  return value as string[];
}

function policyDefinition(policy: Policy | null): ObjectValue {
  if (!policy) return { ClaimsMappingPolicy: { Version: 1, IncludeBasicClaimSet: "true", ClaimsSchema: [] } };

  // Graph stores the policy document as a JSON string inside the definition array.
  if (!Array.isArray(policy.definition) || policy.definition.length !== 1 || typeof policy.definition[0] !== "string") {
    throw new Error("Expected one claims-mapping policy definition; inspect this policy before editing.");
  }
  try {
    return object(JSON.parse(policy.definition[0]), "claims-mapping policy definition");
  } catch {
    throw new Error("Cannot parse the existing claims-mapping policy definition.");
  }
}

const policyPath = (id: string): string => `/v1.0/policies/claimsMappingPolicies/${id}`;
const bindingsPath = (id: string): string => `/v1.0/servicePrincipals/${id}/claimsMappingPolicies`;
const reference = (id: string): ObjectValue => ({ "@odata.id": `https://graph.microsoft.com${policyPath(id)}` });

async function assignedIds(graph: Graph, spId: string): Promise<string[]> {
  return (await graph.list<{ id: string }>(bindingsPath(spId)))
    .map((value) => guid(value.id, "Assigned policy ID"))
    .sort();
}

export async function readConfiguration(graph: Graph, options: SetupOptions): Promise<Configuration> {
  // Callbacks belong to the app registration; claim policies attach to its service principal.
  const [application, sp] = await Promise.all([
    graph.request<Application>("GET", `/v1.0/applications(appId='${options.appId}')`),
    graph.request<{ id: string; appId: string; appOwnerOrganizationId?: string }>(
      "GET",
      `/v1.0/servicePrincipals(appId='${options.appId}')`
    ),
  ]);

  guid(application.id, "Application object ID");
  if (
    guid(application.appId, "Application client ID") !== options.appId ||
    guid(sp.appId, "Service principal client ID") !== options.appId
  ) {
    throw new Error("Microsoft Graph returned a different application.");
  }
  if (application.signInAudience !== "AzureADMyOrg") {
    throw new Error(
      "Only customer-owned single-tenant applications are supported; acceptMappedClaims must not be enabled on a multitenant app."
    );
  }
  if (sp.appOwnerOrganizationId && guid(sp.appOwnerOrganizationId, "Application owner tenant") !== options.tenantId) {
    throw new Error("The app belongs to another tenant.");
  }
  if (application.web != null) object(application.web, "Web settings");
  if (application.api != null) object(application.api, "API settings");

  const servicePrincipalId = guid(sp.id, "Service principal object ID");
  const ids = await assignedIds(graph, servicePrincipalId);
  if (ids.length > 1) throw new Error("Multiple claims-mapping policies are attached; inspect them before proceeding.");
  if (!ids.length) {
    // A new mapping policy would override portal claims, so check for them first.
    try {
      const portalPolicy = await graph.request<unknown>(
        "GET",
        `/beta/servicePrincipals/${servicePrincipalId}/claimsPolicy`
      );
      if (portalPolicy != null) {
        throw new Error(
          "An existing portal/custom claims policy would be overridden. Preserve its claims in a mapping policy before using this tool."
        );
      }
    } catch (error) {
      if (!(error instanceof GraphError && error.status === 404)) throw error;
    }
    return { application, servicePrincipalId, policy: null, consumers: [] };
  }

  const policy = await graph.request<Policy>("GET", policyPath(ids[0]!));
  if (guid(policy.id, "Policy ID") !== ids[0]) throw new Error("Microsoft Graph returned a different policy.");

  // Find every policy consumer before deciding whether to edit or clone it.
  const consumers = (await graph.list<{ id: string }>(`${policyPath(policy.id)}/appliesTo`))
    .map((value) => guid(value.id, "Policy consumer ID"))
    .sort();
  return { application, servicePrincipalId, policy, consumers };
}

export function prepareChanges(configuration: Configuration, options: SetupOptions): Changes {
  const { application, policy, consumers, servicePrincipalId } = configuration;

  // Copy the existing settings, preserving unrelated fields and the preview's baseline.
  const web = structuredClone(application.web ?? {});
  const api = structuredClone(application.api ?? {});
  const previousUris = uris(web);
  const addedRedirectUris = options.redirectUris.filter((uri) => !previousUris.includes(uri));
  const enableMappedClaims = api.acceptMappedClaims !== true;
  web.redirectUris = [...previousUris, ...addedRedirectUris];
  api.acceptMappedClaims = true;

  // Add the employee claim without replacing existing claims or transformations.
  const definition = policyDefinition(policy);
  const mapping = object(definition.ClaimsMappingPolicy, "ClaimsMappingPolicy");
  if (mapping.Version !== 1) throw new Error("Unsupported claims-mapping policy version.");
  const schema = mapping.ClaimsSchema ?? [];
  if (!Array.isArray(schema)) throw new Error("Invalid existing ClaimsSchema.");
  const claims = schema.map((claim) => object(claim, "claim entry"));
  const existing = claims.filter((claim) => claim.JwtClaimType === "employee_id");

  if (
    existing.length > 1 ||
    (existing.length === 1 &&
      (existing[0]!.Source !== "user" || String(existing[0]!.ID).toLowerCase() !== "employeeid"))
  ) {
    throw new Error("employee_id already has a different mapping; refusing to change its meaning.");
  }
  if (!existing.length) claims.push({ Source: "user", ID: "employeeid", JwtClaimType: "employee_id" });
  if (claims.length > 50) throw new Error("The resulting policy exceeds Microsoft's 50-claim limit.");
  mapping.ClaimsSchema = claims;

  // Edit only this app's private policy; clone shared or organization-default policies.
  const exclusive = consumers.length === 1 && consumers[0] === servicePrincipalId && !policy?.isOrganizationDefault;
  return {
    applicationPatch: addedRedirectUris.length || enableMappedClaims ? { web, api } : null,
    policyAction: existing.length ? "none" : !policy ? "create" : exclusive ? "update" : "clone",
    definition,
    addedRedirectUris,
    enableMappedClaims,
  };
}

// Compare settings that affect the plan; display-name changes are harmless.
function relevantState(configuration: Configuration): unknown {
  return {
    application: {
      id: configuration.application.id,
      appId: configuration.application.appId,
      signInAudience: configuration.application.signInAudience,
      web: configuration.application.web,
      api: configuration.application.api,
    },
    servicePrincipalId: configuration.servicePrincipalId,
    policy: configuration.policy
      ? {
          id: configuration.policy.id,
          definition: policyDefinition(configuration.policy),
          isOrganizationDefault: configuration.policy.isOrganizationDefault,
        }
      : null,
    consumers: configuration.consumers,
  };
}

// Graph allows one mapping policy per service principal, so replacement needs detach/attach.
async function bindPolicy(
  graph: Graph,
  recovery: PolicyRecovery,
  spId: string,
  newId: string,
  oldId?: string
): Promise<void> {
  const path = bindingsPath(spId);
  const previous = oldId ? [oldId] : [];
  if (!isDeepStrictEqual(await assignedIds(graph, spId), previous)) {
    throw new Error(`Policy assignment changed concurrently. New policy ${newId} was left unattached.`);
  }

  // Save before DELETE so a lost connection or process exit cannot erase the recovery IDs.
  if (oldId) {
    await recovery.save({ servicePrincipalId: spId, originalPolicyId: oldId, replacementPolicyId: newId });
  }
  let restored = false;
  try {
    if (oldId) {
      try {
        await graph.request("DELETE", `${path}/${oldId}/$ref`);
      } catch (error) {
        // A failed response can follow a successful DELETE. Continue only if unbound.
        if ((await assignedIds(graph, spId)).length) throw error;
      }
    }

    try {
      await graph.request("POST", `${path}/$ref`, reference(newId));
    } catch {
      const actual = await assignedIds(graph, spId);
      if (!isDeepStrictEqual(actual, [newId])) {
        // Restore only while unbound, preserving any concurrent policy assignment.
        if (actual.length || !oldId) {
          throw new Error(`Could not attach policy ${newId}. No concurrent policy assignment was overwritten.`);
        }
        try {
          await graph.request("POST", `${path}/$ref`, reference(oldId));
        } catch {
          if (!isDeepStrictEqual(await assignedIds(graph, spId), [oldId])) {
            throw new Error(`Could not attach ${newId} or restore ${oldId}.`);
          }
        }
        restored = true;
      }
    }
  } catch (error) {
    if (!oldId) throw error;
    throw new Error(
      `Policy replacement is incomplete or unverified for service principal ${spId}. ` +
        `Original policy: ${oldId}. Prepared policy: ${newId}. Recovery file: ${recovery.path}. ` +
        `Setup will stop on rerun until either policy is confirmed attached.`
    );
  }

  if (oldId) await recovery.clear();
  if (restored) {
    throw new Error(`Could not attach policy ${newId}; original policy ${oldId} was restored.`);
  }
}

export async function updateLoginSettings(
  graph: Graph,
  options: SetupOptions,
  configuration: Configuration,
  changes: Changes
): Promise<void> {
  // Recheck the preview's baseline immediately before the first write.
  const current = await readConfiguration(graph, options);
  if (!isDeepStrictEqual(relevantState(current), relevantState(configuration))) {
    throw new Error("Configuration changed after preview. Run again to review the current settings.");
  }
  if (changes.applicationPatch) {
    await graph.request("PATCH", `/v1.0/applications/${configuration.application.id}`, changes.applicationPatch);
  }
}

export async function updateEmployeeClaim(
  graph: Graph,
  options: SetupOptions,
  configuration: Configuration,
  changes: Changes,
  recovery: PolicyRecovery
): Promise<void> {
  if (changes.policyAction === "update") {
    await graph.request("PATCH", policyPath(configuration.policy!.id), {
      definition: [JSON.stringify(changes.definition)],
    });
  } else if (changes.policyAction === "create" || changes.policyAction === "clone") {
    // Create the replacement before detaching the original, leaving other consumers untouched.
    const created = await graph.request<{ id: string }>("POST", "/v1.0/policies/claimsMappingPolicies", {
      displayName: `employee_id for ${options.appId}`,
      isOrganizationDefault: false,
      definition: [JSON.stringify(changes.definition)],
    });
    const newId = guid(created.id, "Created policy ID");
    await bindPolicy(graph, recovery, configuration.servicePrincipalId, newId, configuration.policy?.id);
  }
}

export async function verifySetup(
  graph: Graph,
  options: SetupOptions,
  configuration: Configuration,
  changes: Changes
): Promise<void> {
  // Check Microsoft's stored result, including preserved callbacks and claims.
  const after = await readConfiguration(graph, options);
  const expectedUris = [...new Set([...uris(configuration.application.web), ...options.redirectUris])].sort();
  if (
    !isDeepStrictEqual([...new Set(uris(after.application.web))].sort(), expectedUris) ||
    after.application.api?.acceptMappedClaims !== true ||
    !after.policy ||
    !isDeepStrictEqual(policyDefinition(after.policy), changes.definition)
  ) {
    throw new Error(
      "Result verification failed. Run preview to inspect the configuration before making further changes."
    );
  }
}
