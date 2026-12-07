import assert from "node:assert/strict";
import { test } from "node:test";
import { createGraph } from "../src/graph.js";
import { parseOptions } from "../src/options.js";

test("Graph pagination includes all policy consumers", async () => {
  const seen: string[] = [];
  const graph = createGraph("test-token", (async (url: URL, init: RequestInit) => {
    seen.push(url.href);
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer test-token");
    return Response.json(
      seen.length === 1
        ? { value: [{ id: "one" }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/policies/next" }
        : { value: [{ id: "two" }] }
    );
  }) as typeof fetch);
  assert.deepEqual(await graph.list("/v1.0/policies/first"), [{ id: "one" }, { id: "two" }]);
  assert.equal(seen.length, 2);
});

test("foreign next-page links cannot receive the Graph token", async () => {
  let requests = 0;
  const graph = createGraph("secret", (async () => {
    requests++;
    return Response.json({ value: [], "@odata.nextLink": "https://attacker.example/v1.0/next" });
  }) as typeof fetch);
  await assert.rejects(graph.list("/v1.0/policies"), /outside the Microsoft Graph endpoint/);
  assert.equal(requests, 1);
});

test("pagination loops fail without indefinite reads", async () => {
  const graph = createGraph("test-token", (async () =>
    Response.json({ value: [], "@odata.nextLink": "https://graph.microsoft.com/v1.0/policies" })) as typeof fetch);
  await assert.rejects(graph.list("/v1.0/policies"), /pagination/);
});

test("PATCH serializes JSON once and handles empty 204 responses", async () => {
  const body = { definition: [JSON.stringify({ employee_id: 'a"b' })] };
  const graph = createGraph("test-token", (async (_url: URL, init: RequestInit) => {
    assert.equal(init.method, "PATCH");
    assert.deepEqual(JSON.parse(String(init.body)), body);
    assert.equal(init.redirect, "error");
    return new Response(null, { status: 204 });
  }) as typeof fetch);
  assert.equal(await graph.request("PATCH", "/v1.0/policies/example", body), undefined);
});

test("error messages do not expose token or arbitrary server response text", async () => {
  const graph = createGraph("TOKEN-SECRET", (async () =>
    Response.json(
      { error: { code: "Authorization_RequestDenied", message: "TOKEN-SECRET" } },
      { status: 403 }
    )) as typeof fetch);
  await assert.rejects(graph.request("GET", "/v1.0/policies"), (error: Error) => {
    assert.match(error.message, /403.*Authorization_RequestDenied/);
    assert.doesNotMatch(error.message, /TOKEN-SECRET/);
    return true;
  });
});

test("transport exceptions are sanitized and writes are not retried", async () => {
  let calls = 0;
  const graph = createGraph("TOKEN-SECRET", (async () => {
    calls++;
    throw new Error("TOKEN-SECRET");
  }) as typeof fetch);
  await assert.rejects(graph.request("POST", "/v1.0/policies", {}), (error: Error) => {
    assert.doesNotMatch(error.message, /TOKEN-SECRET/);
    assert.match(error.message, /outcome may be unknown/);
    return true;
  });
  assert.equal(calls, 1);
});

const args = ["--tenant", "11111111-1111-4111-8111-111111111111", "--app", "22222222-2222-4222-8222-222222222222"];

test("CLI defaults to Skody in preview mode and supports callback overrides", () => {
  const defaults = parseOptions(args);
  assert.equal(defaults?.apply, false);
  assert.equal(defaults?.login, false);
  assert.deepEqual(defaults?.redirectUris, ["https://auth.skody.us/callback"]);
  const options = parseOptions([
    ...args,
    "--redirect-uri",
    "https://app.example.com/callback",
    "--redirect-uri",
    "https://app.example.com/other",
    "--redirect-uri",
    "https://app.example.com/callback",
  ]);
  assert.equal(options?.apply, false);
  assert.equal(options?.login, false);
  assert.deepEqual(options?.redirectUris, ["https://app.example.com/callback", "https://app.example.com/other"]);
  assert.equal(parseOptions([...args, "--apply"])?.apply, true);
});

test("CLI rejects unsafe callbacks and unexpected arguments", () => {
  for (const callback of [
    "http://app.example.com/callback",
    "https://name:password@app.example.com",
    "https://app.example.com/#fragment",
    "https://app.example.com/with space",
    "https://app.example.com\\callback",
  ]) {
    assert.throws(() => parseOptions([...args, "--redirect-uri", callback]), /HTTPS/);
  }
  assert.throws(() => parseOptions([...args, "--secret", "secret"]));
  assert.throws(() => parseOptions(["--tenant", "example.onmicrosoft.com", ...args.slice(2)]), /GUID/);
  assert.equal(parseOptions(["--help"]), null);
});
