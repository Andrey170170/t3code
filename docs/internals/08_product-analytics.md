# Product analytics

[User promises and precedence](../user/telemetry.md) · [Tier resolution](../../packages/shared/src/otelEnvironment.ts)
· [Fleet decisions](../../apps/web/src/lib/telemetryFleet.logic.ts)

## Consent

- Only missing preferences default to Minimal. Unreadable consent means Off without a timestamp.
  An otherwise enabled desktop host sends nothing until the preferred shell answers. A working fallback PATH cannot establish consent.
- Only `server.setTelemetryTier` changes host consent. Keep the saved tier and timestamp together.
  Locks and pauses cap collection without changing saved choices.
  Check consent before and after reading IDs on web and desktop, including for remote connections.
- Until the primary host reports, [web and desktop](../../apps/web/src/lib/telemetryFleet.ts)
  apply the last stored lock, if any. A remote host that connects first can receive client details
  before a new Off lock takes effect or miss them until reconnect after that lock is removed.
- Background sync only lowers. Skip offline, legacy, locked and read-only hosts. Never propagate
  defaults or overwrite a newer choice. Ties favor privacy. Try each choice once per host
  per connection. Retry failed writes after reconnect.
- Raise only explicit, still-eligible targets. Review raises to Minimal. Full applies immediately
  unless a target host is Off, which requires review. Failed local saves can lower but never raise.
- Enforce the tier at collection and delivery. Never backfill past events on a raise.
  On reduction reproject queued batches or drop them, clear pending repeats and invalidate in-flight
  retries even if consent returns. Off neither flushes nor reports the change.
- Server relay tracing follows the saved tier and environment overrides independently of the product
  collector. Web relay tracing needs device and primary-host permission. Respect exporter kill switches.
  [End the consent interval](../../packages/shared/src/relayTracing.ts) immediately on withdrawal.
  Mobile usage follows each host. Mobile crash and trace switches are independent. Nitro sends no
  telemetry of its own.

## Data boundaries

- Generate a random install identity only when permitted. Never derive identity from provider
  accounts. Accept only [hashed IDs](../../packages/shared/src/telemetryId.ts) from clients.
  Resolve owners at query time and never merge distinct Connect accounts.
- Attribute fields to the originating socket. Never infer a client from the server.
  Count turns by command ID. Reconnecting inflates connection counts.
- This fork posts to the operator's PostHog-compatible `/batch/` endpoint. [AnalyticsService](../../apps/server/src/telemetry/AnalyticsService.ts)
  reads its host and key together at delivery because desktop shell discovery can supply them after
  startup. Product events require `T3CODE_TELEMETRY_ENABLED=true`, a host and a key. The flag permits
  the saved tier, including Off. Only an explicit tier override can raise a saved Off. Relay traces
  have separate credentials and default to Off on CI.
- Enforce each [sender field list](../../apps/server/src/telemetry/eventProjection.ts) independently
  of the caller and collector. No repository names, credentials, prompts or paths in usage events.
  At Minimal treat unverified model names as custom. [Provider routes](../../apps/server/src/telemetry/ProviderDimensions.ts)
  must distinguish direct sign-in from custom, tenant and unknown endpoints.
- Even at Full use closed tool names and setting names only. Aggregate calls. Per-call events
  once generated a million rows daily. Client errors need Full on both ends. Extract app frames
  on device after stripping the message. Never send messages or raw stacks.
- For `t3_thread_read` rates, use only `mcp.tool.invoked` rows with `batchSize` and sum that field
  by outcome. These are Full counts at the caller. `delivery` distinguishes local and linked reads.
  On `thread_not_found`, `mode` describes the ID form when known. Minimal and inbound peer
  failures have no denominator. A missing shell can also mean the thread was deleted.
- Keep agent feedback local. The operator's collector is not the T3 team, so the server hides the
  capability and analytics rejects reports even when an older client or saved setting requested one.
- Before downgrading to a build that ignores saved consent, set and verify
  `T3CODE_TELEMETRY_ENABLED=false`.
