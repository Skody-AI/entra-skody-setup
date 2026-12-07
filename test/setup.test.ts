import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { GraphError, type Graph, type Method } from "../src/graph.js";
import {
  prepareChanges,
  readConfiguration,
  updateLoginSettings,
  updateEmployeeClaim,
  verifySetup,
} from "../src/setup.js";
import type { SetupOptions } from "../src/options.js";
import { policyRecovery, type PolicyRecovery } from "../src/recovery.js";

const tenant = "11111111-1111-4111-8111-111111111111";
const appId = "22222222-2222-4222-8222-222222222222";
const appObjectId = "33333333-3333-4333-8333-333333333333";
const spId = "44444444-4444-4444-8444-444444444444";
const oldId = "55555555-5555-4555-8555-555555555555";
const newId = "66666666-6666-4666-8666-666666666666";
const otherSp = "77777777-7777-4777-8777-777777777777";
const otherPolicy = "88888888-8888-4888-8888-888888888888";
const bindings = `/v1.0/servicePrincipals/${spId}/claimsMappingPolicies`;
const options: SetupOptions = { tenantId: tenant, appId, redirectUris: ["https://auth.skody.us/callback"] };
const temporaryRoot = fileURLToPath(new URL("../.agent/temp/", import.meta.url));
mkdirSync(temporaryRoot, { recursive: true });
const recoveryRoot = mkdtempSync(join(temporaryRoot, "recovery-tests-"));
after(() => rmSync(recoveryRoot, { recursive: true, force: true }));
const makeRecovery = (): PolicyRecovery => policyRecovery(options, mkdtempSync(join(recoveryRoot, "case-")));
type Policy = { id: string; displayName: string; definition: string[]; isOrganizationDefault: boolean };
const originalDefinition = {
  ClaimsMappingPolicy: {
    Version: 1,
    IncludeBasicClaimSet: "false",
    ClaimsSchema: [
      { Source: "user", ID: "department", JwtClaimType: "department", SamlClaimType: "urn:example:department" },
    ],
    ClaimsTransformation: [
      {
        ID: "keep-this",
        TransformationMethod: "Join",
        InputClaims: [{ ClaimTypeReferenceId: "a", TransformationClaimType: "inputClaim1" }],
      },
    ],
  },
};

// Model Graph state in memory so tests can inspect writes and simulate partial failures.
class MockGraph implements Graph {
  application = {
    id: appObjectId,
    appId,
    displayName: "Example application",
    signInAudience: "AzureADMyOrg",
    web: {
      redirectUris: ["https://app.example.com/old"],
      logoutUrl: "https://app.example.com/logout",
      implicitGrantSettings: { enableIdTokenIssuance: false },
    },
    api: {
      acceptMappedClaims: false,
      requestedAccessTokenVersion: 2,
      oauth2PermissionScopes: [{ id: "existing-scope", value: "read" }],
      preAuthorizedApplications: [{ appId: "another-app" }],
    },
  };
  policies = new Map<string, Policy>();
  attached: string[] = [];
  consumers = new Map<string, string[]>();
  portalPolicy: unknown = null;
  portalFailure: GraphError | undefined;
  writes: { method: Method; path: string; body: unknown }[] = [];
  // "after" simulates a committed write whose response never reached the caller.
  fault: { method: Method; path: string; after: boolean; remaining: number } | undefined;
  failReadsAfterFault = false;
  readsFailing = false;
  afterCreate: (() => void) | undefined;

  constructor(shared = false, existing = false) {
    if (existing || shared) {
      this.policies.set(oldId, {
        id: oldId,
        displayName: "Original policy",
        definition: [JSON.stringify(originalDefinition)],
        isOrganizationDefault: false,
      });
      this.attached = [oldId];
      this.consumers.set(oldId, shared ? [spId, otherSp] : [spId]);
    }
  }

  async list<T>(path: string): Promise<T[]> {
    if (this.readsFailing) throw new Error("Simulated follow-up GET network failure.");
    if (path === bindings) return this.attached.map((id) => ({ id })) as T[];
    const match = path.match(/^\/v1\.0\/policies\/claimsMappingPolicies\/([^/]+)\/appliesTo$/);
    if (match) return (this.consumers.get(match[1]!) ?? []).map((id) => ({ id })) as T[];
    throw new Error(`Unexpected collection ${path}`);
  }

  async request<T>(method: Method, path: string, body?: unknown): Promise<T> {
    const fault =
      this.fault?.method === method && this.fault.path === path && this.fault.remaining > 0 ? this.fault : undefined;
    if (fault) fault.remaining--;
    if (fault && this.failReadsAfterFault) this.readsFailing = true;
    if (method !== "GET") this.writes.push({ method, path, body: structuredClone(body) });
    if (fault && !fault.after) throw new Error("Simulated transport failure.");
    const result = this.respond(method, path, body);
    if (fault?.after) throw new Error("Response lost after successful write.");
    return structuredClone(result) as T;
  }

  private respond(method: Method, path: string, body?: unknown): unknown {
    if (method === "GET") {
      if (path.startsWith("/v1.0/applications")) return this.application;
      if (path.startsWith("/v1.0/servicePrincipals(appId=")) return { id: spId, appId, appOwnerOrganizationId: tenant };
      if (path === `/beta/servicePrincipals/${spId}/claimsPolicy`) {
        if (this.portalFailure) throw this.portalFailure;
        if (this.portalPolicy !== null) return this.portalPolicy;
        throw new GraphError(404, "Request_ResourceNotFound", path);
      }
      const id = path.split("/").at(-1)!;
      if (this.policies.has(id)) return this.policies.get(id);
    }
    if (method === "PATCH" && path === `/v1.0/applications/${appObjectId}`) {
      assert.deepEqual(Object.keys(body as object).sort(), ["api", "web"]);
      Object.assign(this.application, structuredClone(body));
      return;
    }
    if (method === "PATCH" && path === `/v1.0/policies/claimsMappingPolicies/${oldId}`) {
      const policy = this.policies.get(oldId)!;
      policy.definition = (body as { definition: string[] }).definition;
      return;
    }
    if (method === "POST" && path === "/v1.0/policies/claimsMappingPolicies") {
      const policy = { ...structuredClone(body as Omit<Policy, "id">), id: newId };
      this.policies.set(newId, policy);
      this.consumers.set(newId, []);
      this.afterCreate?.();
      return { id: newId };
    }
    if (method === "DELETE" && path === `${bindings}/${oldId}/$ref`) {
      this.attached = this.attached.filter((id) => id !== oldId);
      this.consumers.set(
        oldId,
        (this.consumers.get(oldId) ?? []).filter((id) => id !== spId)
      );
      return;
    }
    if (method === "POST" && path === `${bindings}/$ref`) {
      assert.equal(this.attached.length, 0, "Graph permits only one attached policy");
      const id = (body as { "@odata.id": string })["@odata.id"].split("/").at(-1)!;
      assert.ok(this.policies.has(id));
      this.attached = [id];
      this.consumers.set(id, [...(this.consumers.get(id) ?? []), spId]);
      return;
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  }
}

async function apply(graph: MockGraph, recovery = makeRecovery()): Promise<void> {
  const configuration = await readConfiguration(graph, options);
  await recovery.check(configuration.servicePrincipalId, configuration.policy?.id);
  const changes = prepareChanges(configuration, options);
  await updateLoginSettings(graph, options, configuration, changes);
  await updateEmployeeClaim(graph, options, configuration, changes, recovery);
  await verifySetup(graph, options, configuration, changes);
}

test("preview is read-only and does not mutate the source configuration", async () => {
  const graph = new MockGraph(true);
  const configuration = await readConfiguration(graph, options);
  const original = structuredClone(configuration);
  const changes = prepareChanges(configuration, options);
  assert.equal(changes.policyAction, "clone");
  assert.deepEqual(configuration, original);
  assert.deepEqual(graph.writes, []);
});

test("creates a mapping and preserves all existing Web/API sibling settings", async () => {
  const graph = new MockGraph();
  const original = structuredClone(graph.application);
  await apply(graph);
  assert.deepEqual(graph.application.web.redirectUris, [...original.web.redirectUris, ...options.redirectUris]);
  assert.deepEqual(graph.application.web.implicitGrantSettings, original.web.implicitGrantSettings);
  assert.equal(graph.application.web.logoutUrl, original.web.logoutUrl);
  assert.deepEqual(graph.application.api.oauth2PermissionScopes, original.api.oauth2PermissionScopes);
  assert.deepEqual(graph.application.api.preAuthorizedApplications, original.api.preAuthorizedApplications);
  assert.equal(graph.application.api.acceptMappedClaims, true);
  assert.deepEqual(graph.attached, [newId]);
  assert.equal(graph.policies.get(newId)!.isOrganizationDefault, false);
  const definition = JSON.parse(graph.policies.get(newId)!.definition[0]!);
  assert.deepEqual(definition.ClaimsMappingPolicy.ClaimsSchema, [
    { Source: "user", ID: "employeeid", JwtClaimType: "employee_id" },
  ]);
});

test("patches an exclusive policy while retaining existing claims and transformations", async () => {
  const graph = new MockGraph(false, true);
  await apply(graph);
  assert.deepEqual(graph.attached, [oldId]);
  assert.equal(graph.policies.size, 1);
  const mapping = JSON.parse(graph.policies.get(oldId)!.definition[0]!).ClaimsMappingPolicy;
  assert.equal(mapping.IncludeBasicClaimSet, "false");
  assert.deepEqual(mapping.ClaimsTransformation, originalDefinition.ClaimsMappingPolicy.ClaimsTransformation);
  assert.deepEqual(mapping.ClaimsSchema[0], originalDefinition.ClaimsMappingPolicy.ClaimsSchema[0]);
  assert.equal(mapping.ClaimsSchema[1].JwtClaimType, "employee_id");
});

test("copies a shared policy without modifying its definition or other assignments", async () => {
  const graph = new MockGraph(true);
  const original = structuredClone(graph.policies.get(oldId));
  await apply(graph);
  assert.deepEqual(graph.policies.get(oldId), original);
  assert.deepEqual(graph.consumers.get(oldId), [otherSp]);
  assert.deepEqual(graph.attached, [newId]);
  assert.deepEqual(
    graph.writes.map((entry) => [entry.method, entry.path]),
    [
      ["PATCH", `/v1.0/applications/${appObjectId}`],
      ["POST", "/v1.0/policies/claimsMappingPolicies"],
      ["DELETE", `${bindings}/${oldId}/$ref`],
      ["POST", `${bindings}/$ref`],
    ]
  );
});

test("a second apply is a no-op", async () => {
  const graph = new MockGraph();
  await apply(graph);
  graph.writes = [];
  await apply(graph);
  assert.deepEqual(graph.writes, []);
});

test("an existing shared correct mapping is reused without cloning", async () => {
  const graph = new MockGraph();
  await apply(graph);
  graph.consumers.set(newId, [spId, otherSp]);
  graph.writes = [];
  await apply(graph);
  assert.deepEqual(graph.writes, []);
  assert.equal(graph.policies.size, 1);
});

test("conflicting employee_id is rejected before writes", async () => {
  const graph = new MockGraph(false, true);
  graph.policies.get(oldId)!.definition = [
    JSON.stringify({
      ClaimsMappingPolicy: { Version: 1, ClaimsSchema: [{ Source: "user", ID: "mail", JwtClaimType: "employee_id" }] },
    }),
  ];
  await assert.rejects(apply(graph), /different mapping/);
  assert.deepEqual(graph.writes, []);
});

test("a full 50-claim policy cannot silently lose the added employee claim", async () => {
  const graph = new MockGraph(false, true);
  graph.policies.get(oldId)!.definition = [
    JSON.stringify({
      ClaimsMappingPolicy: {
        Version: 1,
        ClaimsSchema: Array.from({ length: 50 }, (_, index) => ({
          Source: "user",
          ID: `id${index}`,
          JwtClaimType: `claim${index}`,
        })),
      },
    }),
  ];
  await assert.rejects(apply(graph), /50-claim limit/);
  assert.deepEqual(graph.writes, []);
});

test("portal claims are not silently overridden", async () => {
  const graph = new MockGraph();
  graph.portalPolicy = { id: "portal-policy", claims: [{ name: "department" }] };
  await assert.rejects(apply(graph), /portal\/custom claims policy/);
  assert.deepEqual(graph.writes, []);
});

test("portal policy permission failures are not treated as absent policies", async () => {
  const graph = new MockGraph();
  graph.portalFailure = new GraphError(403, "Authorization_RequestDenied", "/claimsPolicy");
  await assert.rejects(apply(graph), /403/);
  assert.deepEqual(graph.writes, []);
});

test("multitenant applications fail before changes", async () => {
  const graph = new MockGraph();
  graph.application.signInAudience = "AzureADMultipleOrgs";
  await assert.rejects(apply(graph), /single-tenant/);
  assert.deepEqual(graph.writes, []);
});

test("configuration changes after planning stop apply", async () => {
  const graph = new MockGraph(false, true);
  const configuration = await readConfiguration(graph, options);
  const changes = prepareChanges(configuration, options);
  graph.consumers.set(oldId, [spId, otherSp]);
  await assert.rejects(updateLoginSettings(graph, options, configuration, changes), /changed after preview/);
  assert.deepEqual(graph.writes, []);
});

test("failed clone creation never detaches the original policy", async () => {
  const graph = new MockGraph(true);
  graph.fault = { method: "POST", path: "/v1.0/policies/claimsMappingPolicies", after: false, remaining: 1 };
  await assert.rejects(apply(graph), /transport failure/);
  assert.deepEqual(graph.attached, [oldId]);
  assert.ok(graph.writes.every((entry) => entry.method !== "DELETE"));
});

test("failed attachment restores the original shared policy", async () => {
  const graph = new MockGraph(true);
  graph.fault = { method: "POST", path: `${bindings}/$ref`, after: false, remaining: 1 };
  await assert.rejects(apply(graph), /original policy .* was restored/);
  assert.deepEqual(graph.attached, [oldId]);
  assert.ok(graph.consumers.get(oldId)!.includes(otherSp));
  assert.deepEqual(JSON.parse(graph.policies.get(oldId)!.definition[0]!), originalDefinition);
});

test("a lost POST response does not undo a successful assignment", async () => {
  const graph = new MockGraph(true);
  graph.fault = { method: "POST", path: `${bindings}/$ref`, after: true, remaining: 1 };
  await apply(graph);
  assert.deepEqual(graph.attached, [newId]);
  assert.equal(graph.writes.filter((entry) => entry.path === `${bindings}/$ref`).length, 1);
});

test("a lost DELETE response proceeds only after checking the app is unbound", async () => {
  const graph = new MockGraph(true);
  graph.fault = { method: "DELETE", path: `${bindings}/${oldId}/$ref`, after: true, remaining: 1 };
  await apply(graph);
  assert.deepEqual(graph.attached, [newId]);
});

test("a concurrent assignment is never detached", async () => {
  const graph = new MockGraph(true);
  graph.afterCreate = () => {
    graph.attached = [otherPolicy];
  };
  await assert.rejects(apply(graph), /changed concurrently/);
  assert.deepEqual(graph.attached, [otherPolicy]);
  assert.ok(graph.writes.every((entry) => entry.method !== "DELETE"));
});

for (const fault of [
  { method: "POST" as const, path: `${bindings}/$ref`, after: false },
  { method: "DELETE" as const, path: `${bindings}/${oldId}/$ref`, after: true },
]) {
  test(`${fault.method} failure followed by a failed read blocks a fresh policy on restart`, async () => {
    const graph = new MockGraph(true);
    const recovery = makeRecovery();
    graph.fault = { ...fault, remaining: 1 };
    graph.failReadsAfterFault = true;
    await assert.rejects(apply(graph, recovery), (error: Error) => {
      for (const value of [spId, oldId, newId, recovery.path]) assert.ok(error.message.includes(value));
      return true;
    });
    assert.deepEqual(graph.attached, []);
    assert.deepEqual(JSON.parse(readFileSync(recovery.path, "utf8")), {
      servicePrincipalId: spId,
      originalPolicyId: oldId,
      replacementPolicyId: newId,
    });

    graph.readsFailing = false;
    const writes = graph.writes.length;
    // A new store instance proves the guard survives restarting the tool.
    const restarted = policyRecovery(options, dirname(recovery.path));
    await assert.rejects(apply(graph, restarted), /Policy recovery required/);
    assert.equal(graph.writes.length, writes);

    // Once an administrator restores the original assignment, normal setup can resume.
    await graph.request("POST", `${bindings}/$ref`, {
      "@odata.id": `https://graph.microsoft.com/v1.0/policies/claimsMappingPolicies/${oldId}`,
    });
    await apply(graph, restarted);
    const mapping = JSON.parse(graph.policies.get(newId)!.definition[0]!).ClaimsMappingPolicy;
    assert.deepEqual(mapping.ClaimsSchema[0], originalDefinition.ClaimsMappingPolicy.ClaimsSchema[0]);
    assert.deepEqual(mapping.ClaimsTransformation, originalDefinition.ClaimsMappingPolicy.ClaimsTransformation);
    assert.equal(existsSync(recovery.path), true);
    assert.equal(existsSync(restarted.path), false);
  });
}

test("restart confirms a successful attachment whose response and inspection both failed", async () => {
  const graph = new MockGraph(true);
  const recovery = makeRecovery();
  graph.fault = { method: "POST", path: `${bindings}/$ref`, after: true, remaining: 1 };
  graph.failReadsAfterFault = true;
  await assert.rejects(apply(graph, recovery), /incomplete or unverified/);
  assert.deepEqual(graph.attached, [newId]);
  assert.equal(existsSync(recovery.path), true);

  graph.readsFailing = false;
  const writes = graph.writes.length;
  await apply(graph, policyRecovery(options, dirname(recovery.path)));
  assert.equal(graph.writes.length, writes);
  assert.equal(existsSync(recovery.path), true);
});

test("failure to save recovery details prevents detaching the original policy", async () => {
  const graph = new MockGraph(true);
  const recovery = makeRecovery();
  recovery.save = async () => {
    throw new Error("Recovery storage is unavailable.");
  };
  await assert.rejects(apply(graph, recovery), /Recovery storage is unavailable/);
  assert.deepEqual(graph.attached, [oldId]);
  assert.ok(graph.writes.every((entry) => entry.method !== "DELETE"));
});

test("a corrupt recovery record blocks setup without writing to Graph", async () => {
  const graph = new MockGraph();
  const recovery = makeRecovery();
  writeFileSync(recovery.path, "incomplete JSON");
  await assert.rejects(apply(graph, recovery), /Invalid recovery file/);
  assert.deepEqual(graph.writes, []);
});

test("recovery never clears or overwrites an unrelated policy assignment", async () => {
  const recovery = makeRecovery();
  await recovery.save({ servicePrincipalId: spId, originalPolicyId: oldId, replacementPolicyId: newId });
  await assert.rejects(recovery.check(spId, otherPolicy), /Policy recovery required/);
  assert.equal(existsSync(recovery.path), true);
});

test("an overlapping preview preserves recovery protection after a failed swap", async () => {
  const graph = new MockGraph(true);
  const recovery = makeRecovery();
  const save = recovery.save;
  recovery.save = async (replacement) => {
    await save(replacement);
    const contents = readFileSync(recovery.path, "utf8");
    const writes = graph.writes.length;
    // Pause before detachment while a second CLI previews the still-attached original.
    const preview = await readConfiguration(graph, options);
    const observer = policyRecovery(options, dirname(recovery.path));
    await observer.check(preview.servicePrincipalId, preview.policy?.id);
    prepareChanges(preview, options);
    assert.equal(readFileSync(recovery.path, "utf8"), contents);
    assert.equal(graph.writes.length, writes);
  };
  graph.fault = { method: "POST", path: `${bindings}/$ref`, after: false, remaining: 1 };
  graph.failReadsAfterFault = true;
  await assert.rejects(apply(graph, recovery), /incomplete or unverified/);
  assert.deepEqual(graph.attached, []);
  assert.equal(existsSync(recovery.path), true);

  graph.readsFailing = false;
  const writes = graph.writes.length;
  await assert.rejects(apply(graph, policyRecovery(options, dirname(recovery.path))), /Policy recovery required/);
  assert.equal(graph.writes.length, writes);
  assert.deepEqual(JSON.parse(graph.policies.get(oldId)!.definition[0]!), originalDefinition);
});

test("each run saves and clears only its own recovery file", async () => {
  const first = makeRecovery();
  const second = policyRecovery(options, dirname(first.path));
  assert.notEqual(first.path, second.path);
  const replacement = { servicePrincipalId: spId, originalPolicyId: oldId, replacementPolicyId: newId };
  await first.save(replacement);
  await second.save(replacement);
  await first.clear();
  assert.equal(existsSync(first.path), false);
  assert.deepEqual(JSON.parse(readFileSync(second.path, "utf8")), replacement);
});

test("a resolved recovery record cannot hide another unresolved record for the app", async () => {
  const recovery = makeRecovery();
  const other = policyRecovery(options, dirname(recovery.path));
  const [first, second] = [recovery, other].sort((a, b) => a.path.localeCompare(b.path));
  await first!.save({ servicePrincipalId: spId, originalPolicyId: oldId, replacementPolicyId: newId });
  await second!.save({ servicePrincipalId: spId, originalPolicyId: otherPolicy, replacementPolicyId: otherSp });
  await assert.rejects(recovery.check(spId, oldId), /Policy recovery required/);
  assert.equal(existsSync(first!.path), true);
  assert.equal(existsSync(second!.path), true);
});

test("pending recovery records for other tenants or apps do not block setup", async () => {
  const recovery = makeRecovery();
  for (const otherOptions of [
    { ...options, appId: otherSp },
    { ...options, tenantId: otherPolicy },
  ]) {
    const other = policyRecovery(otherOptions, dirname(recovery.path));
    await other.save({ servicePrincipalId: otherSp, originalPolicyId: oldId, replacementPolicyId: newId });
    await recovery.check(spId);
    assert.equal(existsSync(other.path), true);
  }
});

test("recovery files from earlier versions still block unsafe reruns", async () => {
  const recovery = makeRecovery();
  const legacyPath = join(dirname(recovery.path), `${tenant}-${appId}.json`);
  const contents = JSON.stringify({ servicePrincipalId: spId, originalPolicyId: oldId, replacementPolicyId: newId });
  writeFileSync(legacyPath, contents);
  await assert.rejects(recovery.check(spId), /Policy recovery required/);
  await recovery.check(spId, oldId);
  assert.equal(readFileSync(legacyPath, "utf8"), contents);
});
