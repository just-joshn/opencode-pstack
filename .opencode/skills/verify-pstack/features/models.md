# Configure models

## Sub-features

| Entry                  | Journey                                                                          |
| ---------------------- | -------------------------------------------------------------------------------- |
| `skill:setup-pstack`   | Detect choices, select a budget and role pins, then report the saved resolution. |
| `command:setup-pstack` | Enter the setup interview through the slash command.                             |

`pstack_models` supports `detect`, `read`, and `write`. Role, seat, effort, speed, fallback, and provider rules apply when a worker starts.

## How to get to it (user POV)

Enter `/setup-pstack`, or ask the model to call `pstack_models`. Start a worker with a role to use the configured model.

## Driving it with OpenCode

1. Run `node --test --test-timeout=300000 test/integration/tools.test.ts test/integration/features.test.ts test/integration/provider-wire.test.ts test/unit/models-tool.test.ts test/unit/models.test.ts test/unit/role-agents.test.ts`.
2. Check that `detect` reports enabled chat models, variants, collisions, and missing native capabilities. Read an earlier role file and verify that the response identifies its revision and removed roles.
3. Check that a confirmed `write` saves the complete role file, changes role resolution, and refreshes mode instructions. A bad role reference or denied external directory leaves the file unchanged. Check the request and readback, not the assistant's summary.
4. In a private live `session`, enter `/setup-pstack`. Choose `small` and pin an offered model for bug fixes. Read `pstack/models.json` under the directory printed by `opencode debug paths config`. Run `pstack_models read`, then spawn a bug-fix worker. Use its returned session ID with `opencode api session.get --param "sessionID=$WORKER"` and compare `model` to the configured reference.
5. Run `npm run test:e2e:providers -- --catalog-only` for provider catalog membership. With authorized test keys, run `npm run test:e2e:providers` for account access, exact effort, and the provider-reported speed. The loopback wire tests prove outbound parameters independently of paid access.

## Gotchas

Catalog membership, an outbound effort setting, and a successful paid generation are different checks. Without `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` or `GOOGLE_GENERATIVE_AI_API_KEY`, record the affected paid probes as blocked. Never save the role file in the operator's real config.
