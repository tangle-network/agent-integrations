# @tangle-network/agent-integrations

Integration infrastructure for agent products, sandbox apps, and generated
software.

Use this package when users connect external accounts and agents or apps need
controlled read/write access to those accounts. It gives products one stable
contract for connector discovery, OAuth/API-key connections, scoped sandbox
capabilities, action invocation, workflow triggers, approval, audit,
healthchecks, and provider/runtime adapters.

The product keeps ownership of UI, tenant policy, persistence, and secret
storage. `agent-integrations` keeps the runtime contract stable so generated
apps and agents do not depend on a specific OAuth broker, workflow vendor, or
provider SDK.

## Contents

- [What It Provides](#what-it-provides)
- [Architecture](#architecture)
- [Install](#install)
- [Quick Start](#quick-start)
- [Core Primitives](#core-primitives)
- [Worker-safe Imports](#worker-safe-imports)
- [Catalog Registry](#catalog-registry)
- [Product Adoption](#product-adoption)
- [Provider Strategy](#provider-strategy)
- [Executable Coverage](#executable-coverage)
- [Product Hub Ownership](#product-hub-ownership)
- [Examples](#examples)
- [Security Model](#security-model)
- [Development](#development)

## What It Provides

- A normalized connector/action/trigger catalog with Tangle contracts for
  every connector, and generated `IntegrationSpec`s for setup docs,
  permissions, healthchecks, and tool descriptions.
- User-owned connection records referencing secrets in vaults, never raw
  credentials in public shapes.
- Short-lived, scoped capability tokens for sandbox-safe access to a subset of
  a user's connection, with policy checks and invocation-envelope validation.
- First-party `ConnectorAdapter` and declarative REST factories for direct
  execution; gateway providers for hosted gateways, executor-style runtimes,
  and internal registries.
- A canonical registry that deduplicates overlapping catalogs, keeps support
  tiers explicit, and keeps executable backend state distinct from discovery.
- App/agent manifests, grants, and sandbox bundles so generated apps, domain
  agents, and runtimes reuse user-owned connections safely.
- Workflow trigger installation, normalized event dispatch, approvals, audit
  events, healthchecks, idempotency guards, webhook ingestion, consent copy,
  and sandbox/CLI bridge payloads.

## Architecture

```txt
connector contract
  -> user connection
  -> app/agent manifest
  -> grant
  -> scoped capability
  -> policy decision
  -> provider/action invocation
  -> audit-safe result or normalized trigger event
```

Main boundaries:

- `IntegrationHub`: product-facing facade for catalogs, connections,
  capabilities, and action invocation.
- `IntegrationProvider`: vendor or gateway implementation boundary.
- `ConnectorAdapter`: first-party connector boundary for direct API execution.
- `IntegrationActionGuard`: optional cross-cutting hook for idempotency,
  approval, audit logging, rate limits, and conflict handling.

## Install

```sh
pnpm add @tangle-network/agent-integrations
```

Consumers that need only OAuth protocol helpers can import the narrow entrypoint:

```ts
import {
  exchangeAuthorizationCode,
  refreshAccessToken,
  startOAuthFlow,
} from '@tangle-network/agent-integrations/connectors/oauth'
```

The hub entrypoint exposes capability issuance without loading concrete connectors. Both entrypoints keep the connector catalog out of consumers that only need runtime helpers.

## Quick Start

```ts
import {
  buildDefaultIntegrationRegistry,
  buildIntegrationToolCatalog,
  createIntegrationRuntime,
  createPlatformIntegrationPolicyPreset,
  InMemoryConnectionStore,
  IntegrationHub,
} from '@tangle-network/agent-integrations'

const registry = buildDefaultIntegrationRegistry({
  tangleCatalogRuntimeExecutable: false,
})

const hub = new IntegrationHub({
  providers: [/* native, gateway, or catalog-runtime providers */],
  store: productConnectionStore ?? new InMemoryConnectionStore(),
  capabilitySecret: process.env.INTEGRATION_CAPABILITY_SECRET!,
  policy: createPlatformIntegrationPolicyPreset(),
})

const runtime = createIntegrationRuntime({
  hub,
  grants: productGrantStore,
})

const tools = buildIntegrationToolCatalog(registry.connectors)
```

For a generated app or sandbox:

```ts
const resolution = await runtime.resolveManifest(manifest, user)

if (resolution.missing.length > 0) {
  // Show connect UI using IntegrationSpec renderers.
}

await runtime.createGrants({
  manifest,
  owner: user,
  grantee: { type: 'app', id: manifest.id },
})

const bundle = await runtime.buildSandboxBundle({
  manifestId: manifest.id,
  subject: { type: 'sandbox', id: sandboxId },
  ttlMs: 15 * 60_000,
})
```

Generated code calls your product integration endpoint with the scoped
capability bundle. It never receives provider refresh tokens, API keys, or raw
OAuth credentials.

Connector hosts keep browser/session proof, tenancy, account identity and encrypted
storage in the product. `IntegrationHub.startAuth` pins normalized provider metadata;
`completeAuth` uses its single-use state. Adapter-owned exchanges take precedence.
`listBundledConnectorAdapters({ envSource, includeUnconfigured: true })` supplies
configured factories plus catalog-only declarations that cannot execute.

## Core Primitives

| Primitive | Purpose |
|---|---|
| `IntegrationConnector` | Normalized catalog entry for a provider connection. |
| `IntegrationConnection` | User/team/agent-owned grant with scopes and secret references. |
| `IntegrationHub` | Facade for provider catalogs, connection storage, capabilities, and invocation. |
| `IntegrationCapability` | Short-lived authorization for a specific subject, connection, scope set, and action set. |
| `IntegrationManifest` | Generated app or agent requirements: connectors, actions, scopes, and reasons. |
| `IntegrationGrant` | Persistent grant from a user-owned connection to an app, agent, or sandbox consumer. |
| `createIntegrationRuntime` | Facade for manifest resolution, grant creation, and sandbox capability bundles. |
| `createIntegrationWorkflowRuntime` | Installs trigger workflows and dispatches normalized provider events. |
| `ApprovalBackedPolicyEngine` | Persists approval requests and allows approved invocations to resume. |
| `DefaultIntegrationActionGuard` | Adds idempotency replay, dry-run mutation handling, rate-limit hooks, and audit events. |
| `createConnectionCredentialResolver` | Resolves secret refs into in-memory connector credentials and refreshes expired OAuth credentials. An outage of the token endpoint leaves the connection active; a refused refresh token marks it `expired`. |
| `runIntegrationHealthchecks` | Checks connection status, registry executability, scope shape, and optional live provider tests. |
| `receiveIntegrationWebhook` | Verifies inbound webhooks, dedupes provider events, and dispatches normalized trigger events. |
| `buildIntegrationBridgeEnvironment` | Encodes scoped sandbox capabilities for sandbox processes or executor-style CLIs. |
| `mintDelegatedToolToken` / `verifyDelegatedToolToken` | Signed-claims bearer (workspace + tool allow-list + TTL) for an external agent that calls back into the product's tools mid-session. |
| `issueDelegatedToolLease` | Standardized lease (token + allow-list + expiry + callback URL) the product hands to its external agent. |
| `handleDelegatedToolCall` / `handleDelegatedToolRequest` | Transport-agnostic JSON-RPC 2.0 callback handler with fail-closed gates (token fresh, tool allow-listed, integration connected) via product-supplied seams. |
| `createTangleIntegrationsClient` | Tiny generated-app/sandbox client for platform `/v1/integrations/invoke`. |
| `inferIntegrationManifestFromTools` / `validateIntegrationManifest` | Deterministic manifest helpers for Builder and platform APIs. |
| `renderConsentSummary` | User-facing consent copy from manifests/actions. |
| `createPlatformIntegrationPolicyPreset` | Secure defaults: reads allowed after grant, writes need approval, destructive denied, passthrough disabled. |
| `buildCanonicalLaunchConnectors` | Product-ready launch action schemas for Calendar, Gmail, Drive, GitHub, and Slack. |
| `validateProviderPassthroughRequest` | Policy-gated provider-native HTTP escape hatch validation. |
| `buildIntegrationToolCatalog` | Converts connector actions into agent/tool definitions. |
| `discoverWorkspaceCapabilities` | Per-workspace capability discovery: scope-gated, MCP-shape tool descriptors for agent runtime binding. |
| `WebhookRouter` (+ `stripeWebhookProvider`, `docusealWebhookProvider`, `slackWebhookProvider`, `gmailWebhookProvider`, `gdriveWebhookProvider`, `telegramWebhookProvider`, `hellosignWebhookProvider`, `genericHmacWebhookProvider`) | Inbound webhook router: verify signature, parse, idempotency dedup, async deliver. |
| `searchIntegrationTools` | Intent search over normalized integration tools. |
| `buildDefaultIntegrationRegistry` | Composes setup specs and vendored catalog metadata into one deduplicated connector registry. |
| `composeIntegrationRegistry` | Merges arbitrary catalog sources with explicit aliases, precedence, support tiers, and conflict diagnostics. |
| `buildIntegrationCoverageConnectors` | Planning catalog for 100+ high-value integrations. |
| `buildTangleIntegrationCatalogConnectors` | Normalized imported catalog inventory for coverage analysis and native-adapter backlog planning. |
| `listTangleIntegrationContracts` | Tangle-owned action/trigger/auth contracts, with direct-adapter coverage marked from actual adapter exports. |
| `auditTangleIntegrationCatalogFreshness` | Release gate for catalog breadth, executable promotion, registry conflicts, and stale external ingestion. |
| `createGatewayCatalogProvider` | Normalizes 500+ gateway-backed connectors into the same provider contract. |
| `buildIntegrationInvocationEnvelope` | Sandbox-safe action envelope. |
| `validateIntegrationInvocationEnvelope` | Runtime validation for tool/action consistency and input limits. |
| `createHttpIntegrationProvider` | Adapter for hosted integration gateways. |
| `createConnectorAdapterProvider` | Connector execution, bounded OAuth exchange, API-key connect and credential probes. Supply `persistConnection` to encrypt initial credentials and return the canonical connection with its secret reference; completion fails closed without it. |
| `declarativeRestConnector` | Builds REST-backed first-party adapters from compact specs. |
| `listIntegrationSpecs` | Generates setup/execution specs from the coverage catalog and family defaults. |
| `renderRunbookMarkdown` / `renderConsoleSteps` | Render operator docs or admin UI steps from the same spec source. |
| `validateCredentialFormat` / `buildHealthcheckPlan` | Validate setup input and describe the correct healthcheck path. |

## Worker-safe Imports

Use `@tangle-network/agent-integrations/worker` for guard, audit, policy, and
core contracts in a Worker or other non-Node runtime.
This entry uses Web Crypto and contains no Node builtins.

Use `/specs` for setup metadata and `/catalog` for pure tool-catalog helpers.
These subpaths bundle static data without importing executable adapters or their
Node-only clients.

## Catalog Registry

Every catalog connector has a Tangle contract. Native adapters, hosted gateways,
and package runtimes are implementation backends behind that contract; product
code should route through `IntegrationHub` either way.

Use `buildDefaultIntegrationRegistry()` before creating tool catalogs or
connection pickers. It produces one canonical connector per integration,
dedupes aliases such as `notion-database -> notion`, keeps source provenance in
metadata, and marks the configured execution state for each connector:

```txt
catalogOnly < setupReady < gatewayExecutable < firstPartyExecutable < sandboxExecutable
```

Use `buildDefaultIntegrationRegistry({ tangleCatalogRuntimeExecutable: true })`
when the Tangle catalog runtime is deployed and should be exposed as executable
tools. These states describe the backend currently wired into a product. They
do not change the connector contract.

See [Catalog Registry](./docs/catalog-registry.md).

## Product Adoption

Use `IntegrationManifest` for any app or agent that needs integrations:
generated apps, domain agents, sandbox agents, workflow apps, and
executor-backed runtimes all use the same shape.

```ts
const runtime = createIntegrationRuntime({ hub, grants })

const resolution = await runtime.resolveManifest(manifest, user)
const grants = await runtime.createGrants({
  manifest,
  owner: user,
  grantee: { type: 'app', id: manifest.id },
})
const bundle = await runtime.buildSandboxBundle({
  manifestId: manifest.id,
  subject: { type: 'sandbox', id: sandboxId },
  ttlMs: 15 * 60_000,
})
```

Installed apps and published templates can bind to explicit pre-created grants:

```ts
const bundle = await runtime.buildSandboxBundle({
  grantIds: ['grant_calendar_read'],
  grantee: { type: 'app', id: installedAppId },
  subject: { type: 'sandbox', id: sandboxId },
  ttlMs: 15 * 60_000,
})
```

Generated apps and sandboxes receive scoped capability tokens and tool
definitions. They never receive OAuth refresh tokens, API keys, or raw secrets.
For sandbox processes, pass the bundle through `buildIntegrationBridgeEnvironment()`;
the payload contains short-lived capability tokens and tool names only.

Generated app code should use the tiny client instead of raw provider tokens:

```ts
const integrations = createTangleIntegrationsClient({
  endpoint: 'https://integrations.example.com',
  env: process.env,
})

await integrations.invoke({
  tool: 'google-calendar.events.list',
  input: { calendarId: 'primary', timeMin, timeMax },
})
```

The same manifest/grant model works for non-agent workflows:

```ts
await workflows.install({
  workflow,
  owner: user,
  grantee: { type: 'app', id: 'github-pr-sync' },
})
```

That installs provider trigger subscriptions against the user's connection and
lets the product dispatch normalized events to UI workflows, sync jobs, or
agent runs.

For a full product checklist, see
[External Product Integration](./docs/external-product-integration.md) and
[Platform Control Plane Adoption](./docs/platform-control-plane.md).

## Consuming a Hosted Hub

`createIntegrationRuntime` is for a product that *hosts* a hub — it owns the
stores, the vault, and OAuth. A product that instead *consumes* a hosted hub
(`id.tangle.tools`) from its backend talks to it over HTTP with
`createIntegrationHubClient`:

```ts
import { createIntegrationHubClient } from '@tangle-network/agent-integrations/consumer'

const hub = createIntegrationHubClient({
  product: 'blueprint-agent',
  auth: {
    mode: 'service',
    serviceToken: process.env.SERVICE_TOKEN!,
    serviceName: 'blueprint-agent',
  },
})

// Is the user's GitHub connected? (resolve-manifest under the hood — the
// raw connection list is intentionally not service-token-reachable.)
const github = await hub.checkConnector({ userId, connectorId: 'github' })

// Mint a scoped, short-lived capability bundle for a sandbox process.
const { env } = await hub.mintCapabilityBundle({
  userId,
  subject: { type: 'sandbox', id: sandboxId },
  manifestId: manifest.id,
})
```

The client speaks the platform's `/v1/integrations/*` surface and supports
both auth modes the route layer accepts — a `svc_*` service token
(`mode: 'service'`, acting user in `X-Platform-User-Id`) or a per-user
`sk-tan-*` key (`mode: 'user-key'`). It exposes the four service-token-reachable
operations — `resolveManifest`, `createGrants` / `listGrants`,
`mintCapabilityBundle`, `runHealthchecks` — plus the `checkConnector`
convenience. Provider credentials never cross this client; bundles carry only
short-lived capability tokens.

## Product Hub Ownership

Use a hosted hub when multiple apps intentionally share identity, billing,
consent, and connection custody. Use a product-owned hub when a standalone
deployment needs its own customer boundary, OAuth branding, vault, policy, or
data residency. Both modes use the same package contracts.

See [Product Hub Ownership](./docs/product-hub-ownership.md) for the
deployment model and launch gates.

## Provider Strategy

The package deliberately avoids vendor lock-in.

- Use a hosted gateway when it compresses long-tail OAuth/API coverage.
- Promote high-volume, sensitive, or strategically important integrations to
  first-party adapters.
- Keep product and sandbox code on `IntegrationHub` contracts so provider changes
  do not alter generated apps or agent tool calls.
- Treat catalog coverage and executable coverage as different states.

See [Provider Decision Matrix](./docs/provider-decision-matrix.md).
See [Google Ads](./docs/google-ads.md) for total-budget campaigns, account setup, and reporting.
See [paid advertising](./docs/paid-advertising.md) for the shared Hub execution path, supported platforms, credentials, campaign types, and provider budget limits.
See [voice tools](./docs/voice-tools.md) for voice memos, voices, self-clones, transcription and phone calls through ph0ny and ElevenLabs.
See [inbound mail](./docs/inbound-mail.md) to turn an email that arrives at your app into plain data with one call.
See [Scenario](./docs/scenario.md) to compare creative models and inspect their inputs through project-scoped MCP reads.
See [Integration Execution Audit](./docs/integration-execution-audit.md) for
the exact current split between catalog, setup, first-party execution, and
package-runtime execution.

### Readiness States

Copy names a connector's state instead of implying execution: **catalogued**
(discovery only), **configured** (product registered an adapter or gateway
backend), **connected** (user completed setup and owns a connection record),
**authorized** (a grant scopes actions to an app or agent), **executed** (a
provider call ran and returned a result). Catalog breadth is not a promise
that every action works for every customer: say "Available in the catalog;
account setup required" rather than a generic "Connected", and surface the
provider's own result — limits, failures, and revocation intact — for executed
writes. Tool descriptors carry `supportTier` and `runnable` so discovery
tools stay distinguishable from runtime tools.

## Executable Coverage

Current first-party adapters:

- Google Calendar
- Google Drive
- Google Sheets
- Gmail
- Microsoft Calendar
- Slack
- Slack Events
- HubSpot
- Notion database
- DocuSeal
- Stripe payments pack (customers, invoices, checkout, subscriptions, billing portal)
- Stripe webhook receiver
- Twilio SMS
- Generic webhook
- GitHub
- GitLab
- Airtable
- Asana
- Salesforce

Broad planning coverage is generated from
`buildIntegrationCoverageConnectors()` and tracked in
[Integration Coverage Checklist](./docs/integration-coverage-checklist.md).

## Examples

Runnable examples live in [`examples/`](./examples):

- [Compare search providers](./docs/host-search-and-phone.md#compare-search-providers) on the same questions, from saved results or live calls.
- [`examples/basic-hub.ts`](./examples/basic-hub.ts) - catalog search,
  connection storage, capability issue, and action invocation.
- [`examples/first-party-adapter.ts`](./examples/first-party-adapter.ts) -
  first-party adapter provider wiring.
- [`examples/declarative-rest.ts`](./examples/declarative-rest.ts) - compact
  REST connector spec.
- [`examples/calendar-exercise-app.ts`](./examples/calendar-exercise-app.ts) -
  generated-app golden path: manifest, consent copy, bridge env, and invoke.
- [`examples/discover-capabilities.ts`](./examples/discover-capabilities.ts) -
  per-workspace capability discovery for agent tool-registry binding.
- [`examples/webhook-router.ts`](./examples/webhook-router.ts) - inbound
  webhook router with Stripe, DocuSeal, and Slack providers wired in.

The README stays short; examples are separate so they can be copied and expanded
without obscuring the package contract.

## Security Model

- Capability tokens expire.
- Capability tokens do not contain provider credentials.
- Connection records carry secret references, not raw secrets.
- Secret stores are consumer-pluggable; the package only resolves secret refs at
  call time and keeps raw credentials in memory.
- Write and destructive actions can require approval.
- Approval records are bound to the subject, connection, connector, and action.
- Default guards provide idempotency replay and same-key drift detection. Calls
  that share a key take turns inside one process. Two processes can still both
  run a first call, so pass the key on to the provider.
- Approval and replay compare equal JSON input as equal, in any key order.
- Invocation envelopes validate action/tool consistency, idempotency keys,
  metadata shape, known tools, and input size.
- Webhook ingestion supports signature verification and provider-event dedupe.
- Provider-native passthrough is disabled by default and must be explicitly
  policy-enabled with method/path/body limits.
- Action invocation checks ownership, connection status, scopes, allowed actions,
  and expiration.
- `IntegrationActionGuard` can enforce idempotency, approval, audit logging,
  conflict handling, and rate limits across all providers.

## Development

For package code changes, merge `origin/main` and run the canonical local gate (the launcher performs the frozen install): `beelink-gate auto https://github.com/tangle-network/agent-integrations.git <full-sha> -- bash -lc 'pnpm typecheck && pnpm run release && pnpm exec vitest run <touched-integration-files>'`. Supply the touched integration test files; the release command builds and verifies the packed artifact before those tests run. Workflow and documentation changes use YAML and content checks.

`pnpm run release` builds the package, generates and checks bundled adapter
metadata, packs one exact archive, and tests that archive without publishing.
Use `pnpm run release -- --publish` for the npm release path; it publishes that
tested archive with lifecycle scripts disabled and skips an existing version only
when its registry integrity matches the tested archive.
Packaging rebuilds the distribution and rejects stale bundled adapter metadata.
The test suite packs the npm artifact and bundles `/worker`, `/specs`, and
`/catalog` for a browser Worker runtime.

## Prepare a release

Feature PRs must leave the package version and `CHANGELOG.md` unchanged.
After features merge, run the **Prepare Release** workflow and choose a patch, minor, or major bump.
The workflow reads the stable npm predecessor and uses Node and Git to open a `release/v<version>` PR from current `main`. An unpublished tag does not become the changelog baseline. Compatible releases after 1.0 use a patch; the shared archive admission check decides whether a change requires a major.
It does not install dependencies or publish a package.

Review that the release branch version matches the next package version.
Only the package version and generated changelog entry may change in that PR.
Existing changelog history must remain unchanged.
The generated notes describe the `main` snapshot used by the preparation workflow.
Before merging, compare the notes with the final release commits and update them if `main` advanced.
Read all reviews and the local gate receipt before merging the release PR.

After publication approval, tag the merged commit with `v<version>` to start the existing **Publish** workflow.
Confirm that the published archive installs and its intended consumer flow works before reporting availability.

## License

MIT

### Drive change-feed triggers

`google-drive.file.changed` reads metadata and removals through `get_start_page_token` and `list_changes`, using the existing `drive.readonly` grant. It does not request document contents or create watch channels. Its first poll obtains the current change-feed position; later polls consume one bounded page in provider order, independent of timestamp ties.

Hosts keep `HostedTriggerCursor.state` opaque. Pass a durable `checkpoint(cursor)` callback to `pollHostedTrigger`: the Drive provider freezes each pending page there before returning events. Admit every event with its stable `id`, then persist the returned cursor only after all admissions succeed. On interruption, retry the checkpoint cursor; it replays identical events without rereading mutable metadata. A missing checkpoint sink, invalid cursor, incomplete continuation or malformed page fails without resetting the feed. Existing timestamp-based definitions and callers keep their prior behavior. See Google's [change-feed contract](https://developers.google.com/workspace/drive/api/guides/manage-changes).

Timestamp providers retain all admitted IDs at the active timestamp boundary and discard them only when the boundary advances. The retained-key bound lives in `MAX_BOUNDARY_KEYS` in the trigger runner; overflow fails explicitly with the prior cursor intact. These definitions remain limited by each provider's existing listing/history contract; they do not provide Drive's token-based feed guarantees.
