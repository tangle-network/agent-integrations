# Scenario model discovery

Connect one Scenario project in Hub. A user who grants `models.list` can inspect the models available to that project. Grant `models.schema` separately to look up accepted inputs, constraints and defaults for one of those models.

For example, ask an agent to compare the input requirements for two video models before committing to a production workflow. It can page through the list with `modality: "video"` and `page_token`, then pass each selected `model_id` to the schema lookup. It cannot start a job, spend generation credits, change assets or invoke an arbitrary MCP tool.

## Connect a project

Use the **Scenario** connection in a Hub deployment with this adapter. Enter the project's API key and secret together as `KEY:SECRET` in the protected API key field. Keep both out of chat and agent configuration. Use a separate connection for a different project.

The [Scenario authentication guide](https://mcp.scenario.com/docs#using-an-api-key) describes the Basic header used by the adapter. The [server-side setup guide](https://github.com/scenario-labs/skills/blob/main/skills/scenario/references/setup.md#server-side-applications) explains the origin approval required for web OAuth. This adapter uses project keys only.

The connection check requests one model. The two grants use [models_list](https://mcp.scenario.com/docs/tools/models-list) and [model_schema_get](https://mcp.scenario.com/docs/tools/model-schema-get) on the fixed Streamable HTTP endpoint. The project comes from the stored key. No prompt, file or team override is accepted. Any future generation action needs its own permission, cost review and approval flow.

## Verify the package

Run `pnpm build`, `pnpm run check:bundled-manifest-freshness` and `node scripts/check-scenario.mjs`. The last command uses the built adapter and a loopback HTTP peer to check connection admission, project isolation, allowed calls and refusals. It exercises no live Scenario account.
