# Privacy and telemetry

This build sends no product usage events by default. To opt a server in, set `T3CODE_TELEMETRY_ENABLED=true`, `T3CODE_TELEMETRY_HOST` to the base URL of a trusted PostHog-compatible collector, and `T3CODE_TELEMETRY_KEY` to its project key before startup. All three are required, including on servers that used the previous default collector. Once enabled, choose a level in **Settings → General → Privacy & telemetry** on web or desktop. Usage events exclude prompts, replies, file contents and repository names.

- **Minimal** (default) sends individual events with device and app details, provider, catalog model, permissions, tool names, outcomes, timings and token counts. Vendor lists can include early-access models. Custom names become labels. Connection diagnostics require separate credentials.
- **Full** adds filtered custom model names, sign-in type, enabled providers, changed setting names, tool counts, performance and automatic error reports. **Assume a custom name can identify your company or deployment.**
- **Off** stops usage events, automatic error reports and connection diagnostics. Queued events are dropped. In-flight requests can finish. Provider requests, update checks, mobile reports, local logs and your own exports have separate controls.

## Check other devices

Settings lists computers that differ from this device. Changes apply to connected, writable, unlocked hosts. Check which hosts accepted the change. Applying Full can immediately raise connected hosts on Minimal. Raising a host from Off needs confirmation. Reconnecting can lower a host's level if your choice is newer, never raise it.

Check offline or read-only hosts directly. Hosts that predate the three levels ignore your saved choice. To opt out, set `T3CODE_TELEMETRY_ENABLED=false` on those hosts.

## Environment variables and managed policies

Set `T3CODE_TELEMETRY_ENABLED=false` before starting a server. For a service put it in [`service.env`](./background-service.md#configure-the-service-environment) and run `t3 service restart`. For desktop set it in your login shell or PowerShell profile and restart. For WSL set it in Windows user environment variables. Check that Settings shows a locked level.

A [managed policy](./managed-policy.md#other-capabilities), `DO_NOT_TRACK=1` or `T3CODE_TELEMETRY_ENABLED=false` turns telemetry off. Without the required opt-in, host and key, product usage stays locked Off. On an opted-in server, `T3CODE_TELEMETRY_TIER=off|minimal|full` locks the level and overrides the saved choice. An unknown value means Off. Leave this variable unset to choose the level in Settings.

## Separate diagnostics

- On mobile disable **Send crash reports** and **Send connection traces** in **Settings → About T3 Code → Diagnostics**. Host settings don't control these. Crash reports can include messages, stack traces and IDs. Review local reports before sharing.
- When configured with relay credentials, Connect traces include timings, request paths, thread and environment IDs, session ID, version and error types. The relay sends traces and mobile reports to Axiom, with about 30 days' retention.
- **Settings → Sharing & access → Publish agent activity** shares project and thread titles, models and status with the relay for [phone alerts](./remote-access.md#mobile-notifications). Turn it off separately on each host.

## Your data

Hashed IDs link installations, devices and Connect accounts over time. Turning telemetry off leaves previous data in place. The server sends usage events only to the collector you configure. Its operator determines how long usage events and network details are kept. Ask the collector operator for a copy of your usage data or to delete it.

## Agent feedback

This build disables agent feedback. It never forwards reports intended for the T3 team to your collector.

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is separate from T3 Code telemetry, and Off does not stop it.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`T3CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
