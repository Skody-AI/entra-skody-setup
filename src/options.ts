import { parseArgs } from "node:util";

const SKODY_CALLBACK = "https://auth.skody.us/callback";

export interface SetupOptions {
  tenantId: string;
  appId: string;
  redirectUris: string[];
}

export interface CliOptions extends SetupOptions {
  apply: boolean;
  login: boolean;
}

export const HELP = `entra-skody-setup

Configure an existing single-tenant Microsoft Entra application for Skody.
Preview is the default; --apply performs the displayed changes.

Usage:
  entra-skody-setup --tenant <tenant-id> --app <client-id> [--login] [--apply] [--redirect-uri <https-url>]

  --tenant         Customer directory GUID, not an email domain or subscription ID
  --app            Existing application's client ID
  --redirect-uri   Override the callback; repeat to set multiple URLs
  --login          Sign in with Azure CLI before reading configuration
  --apply          Apply changes and verify the resulting configuration
  --help           Show this help

Default callback: ${SKODY_CALLBACK}
Maps native employeeId to the employee_id token claim.
Requires Azure CLI in AzureCloud and an account authorized to manage this app
and its claims policies. Run in a normal, non-elevated terminal.
`;

export function guid(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)) {
    throw new Error(`${label} must be a GUID.`);
  }
  return value.toLowerCase();
}

export function parseOptions(args: string[]): CliOptions | null {
  const { values } = parseArgs({
    args,
    options: {
      tenant: { type: "string" },
      app: { type: "string" },
      "redirect-uri": { type: "string", multiple: true },
      login: { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) return null;

  // Overrides replace our default; existing callbacks in Entra are preserved when applying.
  const redirectUris = [...new Set(values["redirect-uri"] ?? [SKODY_CALLBACK])];
  for (const uri of redirectUris) {
    let url: URL;
    try {
      url = new URL(uri);
    } catch {
      throw new Error("Each --redirect-uri must be an absolute HTTPS URL.");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.hash || /[\s\\]/.test(uri)) {
      throw new Error("Callback URLs must use HTTPS without credentials, fragments, whitespace, or backslashes.");
    }
  }

  return {
    tenantId: guid(values.tenant, "--tenant"),
    appId: guid(values.app, "--app"),
    redirectUris,
    login: values.login === true,
    apply: values.apply === true,
  };
}

export function readOptions(): CliOptions {
  const options = parseOptions(process.argv.slice(2));
  if (!options) {
    console.log(HELP);
    process.exit(0);
  }
  return options;
}
