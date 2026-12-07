export type Method = "GET" | "POST" | "PATCH" | "DELETE";

export interface Graph {
  request<T>(method: Method, path: string, body?: unknown): Promise<T>;
  list<T>(path: string): Promise<T[]>;
}

export class GraphError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    path: string
  ) {
    super(
      `Microsoft Graph ${status} (${code}) at ${path}.` +
        (status === 403 ? " Check the signed-in account's application and policy permissions." : "")
    );
  }
}

// Validate pagination links too, so the bearer token never goes to another host.
function graphUrl(path: string): URL {
  const url = new URL(path, "https://graph.microsoft.com");
  if (
    url.origin !== "https://graph.microsoft.com" ||
    url.username ||
    url.password ||
    url.hash ||
    !/^\/(v1\.0|beta)\//.test(url.pathname)
  ) {
    throw new Error("Refusing a request outside the Microsoft Graph endpoint.");
  }
  return url;
}

export function createGraph(token: string, fetcher: typeof fetch = fetch): Graph {
  const graph: Graph = {
    async request<T>(method: Method, path: string, body?: unknown): Promise<T> {
      const url = graphUrl(path);
      let response: Response;
      try {
        response = await fetcher(url, {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(30_000),
          redirect: "error",
        });
      } catch {
        // Do not retry writes: the server may have committed before the connection failed.
        throw new Error(
          `Microsoft Graph ${method} request failed at ${url.pathname}; its outcome may be unknown. Run preview to inspect the current configuration.`
        );
      }

      if (!response.ok) {
        // Report only a status and safe code; raw error text may contain sensitive data.
        const error = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
        const code = error?.error?.code;
        throw new GraphError(
          response.status,
          typeof code === "string" && /^[\w.-]{1,100}$/.test(code) ? code : "request_failed",
          url.pathname
        );
      }

      if (response.status === 204) return undefined as T;
      const text = await response.text();
      return (text ? JSON.parse(text) : undefined) as T;
    },

    async list<T>(path: string): Promise<T[]> {
      // Read every page; a partial consumer list could make a shared policy look exclusive.
      const values: T[] = [];
      const visited = new Set<string>();
      let next: string | undefined = path;
      while (next) {
        const url = graphUrl(next).href;
        if (visited.has(url) || visited.size >= 1_000) throw new Error("Invalid Microsoft Graph pagination.");
        visited.add(url);
        const page: { value: T[]; "@odata.nextLink"?: unknown } = await graph.request("GET", url);
        if (!page || !Array.isArray(page.value)) throw new Error("Microsoft Graph returned an invalid collection.");
        values.push(...page.value);
        const link: unknown = page["@odata.nextLink"];
        if (link != null && typeof link !== "string") {
          throw new Error("Microsoft Graph returned an invalid next-page link.");
        }
        next = typeof link === "string" ? link : undefined;
      }
      return values;
    },
  };
  return graph;
}
