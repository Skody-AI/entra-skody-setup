# entra-skody-setup

Configure a customer's existing Microsoft Entra application for Skody sign-in.
Preview the changes, then apply them with one command.

The tool adds `https://auth.skody.us/callback` and maps the user's native
`employeeId` to the signed `employee_id` claim. Existing callbacks, Web/API
settings, and claims are preserved. A shared claims-mapping policy is copied before changing its
assignment for this application. Running the tool again produces no changes
when the configuration already matches.

## Run

Use a normal, non-elevated terminal. Azure CLI must be installed and configured
for **AzureCloud**. The first version supports Commercial Entra directories and
customer-owned, single-tenant app registrations (`AzureADMyOrg`).

Replace the sample GUIDs with the customer's tenant ID and application **client
ID** (not object ID). The Skody callback and employee claim mapping are built in.

With the Windows executable, preview:

```powershell
.\entra-skody-setup.exe --tenant 11111111-1111-4111-8111-111111111111 --app 22222222-2222-4222-8222-222222222222 --login
```

Apply the same configuration:

```powershell
.\entra-skody-setup.exe --tenant 11111111-1111-4111-8111-111111111111 --app 22222222-2222-4222-8222-222222222222 --apply
```

When using the JavaScript distribution, replace `.\entra-skody-setup.exe` with
`node .\entra-skody-setup.mjs`. That distribution requires Node.js 22.18 or newer.
The executable contains Node and the tool's dependencies; Azure CLI and the
platform shell are still required. Windows uses built-in Windows PowerShell.
The tool does not request local Windows administrator privileges.

For a different deployment, `--redirect-uri <https-url>` overrides the default
callback. Repeat the option to specify multiple callbacks. Existing registered
callbacks are preserved.

`--login` starts Azure CLI sign-in for the supplied directory. Without it the
tool uses the existing Azure CLI session and explicitly requests a token for
that directory. If another Azure cloud is selected, run
`az cloud set --name AzureCloud` yourself before retrying.

## Permissions and configuration

The signed-in person needs authority to update the selected application and
manage its claims policies. The documented Graph delegated permissions for
these operations include `Application.ReadWrite.All` and
`Policy.ReadWrite.ApplicationConfiguration`; policy-reading operations also
document `Policy.Read.All`. These are setup permissions for the administrator's
Graph client, not permissions this tool adds to the customer application. An
authorization failure stops the operation; the tool never grants itself more
permissions.

The resulting application has:

- The Skody callback added to the existing Web callbacks.
- `api.acceptMappedClaims = true`, permitted here only for single-tenant apps.
- A claims-mapping policy containing
  `{ "Source": "user", "ID": "employeeid", "JwtClaimType": "employee_id" }`.

Employees must already have their native `employeeId` populated if their tokens
should include a value. The application remains responsible for validating
tokens, enforcing tenant access and MFA, deciding roles, and resolving the
employee number against its own data.

This tool configures an existing app. It does not create or copy user accounts,
change MFA or Conditional Access, grant roles, rotate app credentials, read a
Key Vault, or deploy the relying application. Access tokens stay in memory and
are not printed or saved by this tool; Azure CLI manages its own authentication
cache.

## How changes are handled

1. Validate arguments and the signed-in token's directory.
2. Read the application, service principal, assigned policy, and every page of
   the policy's consumers.
3. Preserve the full policy definition and prepare the changes in memory.
4. Print the plan. Without `--apply`, make no Graph writes.
5. On apply, reread the configuration and stop if it changed after planning.
6. Update a policy only when this service principal is its sole consumer.
   Otherwise create a copy, detach the old reference, and attach the new one.
7. Read back the settings and policy to verify the result.

An existing correct `employee_id` mapping is reused. A conflicting mapping,
unsupported policy shape, more than one assigned policy, or a resulting policy
over Microsoft's 50-claim limit stops before writes. Before creating the first
mapping policy, the tool checks the beta `claimsPolicy` endpoint: an existing
portal/custom claims policy would be overridden, so it requires manual merging.
Permission errors during this check are not interpreted as an absent policy.

Graph does not offer a transaction across these writes. Replacing a shared
policy's reference briefly leaves the app without that policy. Before detaching,
the tool saves the service principal and both policy IDs to
`~/.entra-skody-setup/<tenant-id>-<client-id>-<run-id>.json` (under the user profile
on Windows). Each run uses a unique file containing no tokens or credentials.

If attaching the copy fails, the tool checks the assignment and restores the
original when the app is still unbound. If recovery cannot be confirmed, the
file remains and subsequent runs check every pending file for that tenant/app
before any setup writes. Restore the original policy or attach the prepared copy
using the IDs in the error, then rerun under the same OS user. Each run clears
only its own file after a confirmed attachment or restoration; previews never
delete recovery files. Remove a failed run's file manually only after that run
has ended and its assignment is resolved. Share its IDs if recovery must be
performed from another computer.

Earlier application changes or an unattached copy can remain after a failure.
Avoid concurrent edits to the same app.

The tool does not fetch users or exercise an actual login. Verify a fresh
application login separately after setup.

## Develop

This directory is an independent package; it can be copied into its own
repository. From this directory:

```sh
npm ci
npm test
npm run dev -- --help
npm run build
```

Both build scripts use TypeScript and zx and run directly in Node. `npm run typecheck`
checks the scripts alongside the application and tests.

The build bundles TypeScript and zx into the ES module `dist/entra-skody-setup.mjs`
and creates third-party license notices. The executable embeds the same ES
module. Tests use mocked Azure CLI/Graph responses and do not contact a
directory or alter Azure resources.

`licenses/zx-8.8.0.txt` contains the original notices for dependencies already
bundled inside zx. The build includes them in `THIRD_PARTY_NOTICES.txt`, which
also becomes an executable asset. Update the versioned file when upgrading zx;
a missing file stops the build. Builds do not download license texts.

### Build the executable

Use **Node.js 25.5 or newer** for its built-in `--build-sea` command. Supply the
`LICENSE` from that exact Node distribution. On Windows:

```powershell
npm run build:exe -- --node-license C:\path\to\node\LICENSE
```

The result is `dist/entra-skody-setup.exe`. The script builds the JS bundle, embeds
it and the license texts into the Node executable, and runs `--help` as a smoke
test. It does not download or install anything. Distribute the executable with
this project's license, `dist/THIRD_PARTY_NOTICES.txt`, and
`dist/NODE_LICENSE.txt`; sign the final Windows executable as part of release.

To run the CLI integration tests against the executable on Windows:

```powershell
$env:ENTRA_SKODY_SETUP_TEST_EXE = (Resolve-Path .\dist\entra-skody-setup.exe).Path
node .\test\cli.test.ts
Remove-Item Env:ENTRA_SKODY_SETUP_TEST_EXE
```

These checks exercise argument handling and Windows PowerShell with a mocked
Azure CLI, including interactive sign-in prompts and input, and suppression of
credentials in failure output.

For a different target runtime, pass `--target-node <path-to-node.exe>`. Its
version must exactly match the builder and it must be runnable on the build
host so the script can check its version and smoke-test the result. Cross-builds
disable code caching and snapshots. Node SEA is still marked active development.

## References

- [Microsoft claims mapping and employee ID](https://learn.microsoft.com/en-us/entra/identity-platform/claims-customization-powershell)
- [Mapped claims and single-tenant applications](https://learn.microsoft.com/en-us/entra/identity-platform/jwt-claims-customization#update-the-application-manifest)
- [Policy precedence](https://learn.microsoft.com/en-us/entra/identity-platform/reference-claims-customization)
- [Node single executable applications](https://nodejs.org/api/single-executable-applications.html)

## License

[MIT](LICENSE). Bundled dependencies retain their own licenses.
