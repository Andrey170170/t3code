import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { sendingTelemetryTier } from "@t3tools/contracts/server";
import type { ServerSettings as Settings } from "@t3tools/contracts/settings";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

const collector = {
  T3CODE_TELEMETRY_ENABLED: "true",
  T3CODE_TELEMETRY_HOST: "https://collector.example",
  T3CODE_TELEMETRY_KEY: "phc_test_key",
};
const SentBatch = Schema.fromJsonString(
  Schema.Struct({
    api_key: Schema.Literal(collector.T3CODE_TELEMETRY_KEY),
    batch: Schema.Array(
      Schema.Struct({
        uuid: Schema.String,
        event: Schema.String,
        distinct_id: Schema.String,
        timestamp: Schema.String,
        properties: Schema.Record(Schema.String, Schema.Unknown),
      }),
    ),
  }),
);
type SentBatch = typeof SentBatch.Type;
const decodeSentBatch = Schema.decodeSync(SentBatch);

interface Harness {
  readonly env?: NodeJS.ProcessEnv;
  readonly policy?: ManagedPolicyDocument;
  readonly settings?: Partial<Pick<Settings, "telemetryTier" | "telemetryTierUpdatedAt">>;
  /** The status the endpoint answers each send with, in order; the last one repeats. */
  readonly statuses?: ReadonlyArray<number>;
  /** The first send waits for this before the endpoint answers it. */
  readonly holdFirstSend?: Effect.Effect<void>;
}

/** Runs `program` against the service and returns every batch it posted. */
const sentBy = <E>(
  program: (
    analytics: AnalyticsService.AnalyticsService["Service"],
  ) => Effect.Effect<void, E, never>,
  { env = { ...collector }, policy, settings = {}, statuses = [204], holdFirstSend }: Harness = {},
) =>
  Effect.gen(function* () {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        const index = requests.length;
        requests.push(request);
        if (index === 0 && holdFirstSend !== undefined) yield* holdFirstSend;
        const status = statuses[Math.min(index, statuses.length - 1)]!;
        return HttpClientResponse.fromWeb(request, new Response(null, { status }));
      }),
    );
    yield* Effect.flatMap(AnalyticsService.AnalyticsService, program).pipe(
      Effect.provide(
        AnalyticsService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-telemetry-" }),
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  // A name its user chose; only the family may leave the machine.
                  WSL_DISTRO_NAME: "Acme-Client-Secret-Ubuntu",
                }),
              ),
              Layer.succeed(HostProcess.Environment, env),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.Architecture, "arm64"),
              Layer.succeed(HttpClient.HttpClient, client),
              ManagedPolicy.layerTest(policy),
              ServerSettings.layerTest(settings),
            ),
          ),
        ),
      ),
    );
    // Decode outside the sender so best-effort delivery cannot hide an unexpected request.
    return requests.map(({ url, body, method }) => {
      assert.equal(method, "POST");
      assert.equal(url, `${collector.T3CODE_TELEMETRY_HOST}/batch/`);
      if (body._tag !== "Uint8Array") assert.fail("Expected a JSON body");
      return decodeSentBatch(new TextDecoder().decode(body.body));
    });
  });

const eventNames = (batch: SentBatch) => batch.batch.map((event) => event.event);

// A provider turn with fields only Full may send.
const TURN = {
  provider: "codex",
  model: "custom:codex",
  rawModel: "acme-internal-model",
  commandExecutionCount: 3,
  toolNameCounts: { Read: 2, "t3.delegate_task": 1, "mcp__acme-internal__deploy": 4 },
  providerCliVersion: "2.1.34",
  repo: "never listed, so never sent",
  prompt: "never listed, so never sent",
};

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AnalyticsService", (it) => {
  it.effect("batches thread reads by route, provider and result only at Full", () =>
    Effect.gen(function* () {
      const read = {
        tool: "t3_thread_read",
        callerProvider: "codex",
        delivery: "local",
        outcome: "ok",
      };
      const miss = {
        ...read,
        outcome: "error",
        errorCode: "thread_not_found",
        mode: "environment_id",
      };
      const batches = yield* sentBy(
        (analytics) =>
          Effect.gen(function* () {
            for (const properties of [
              read,
              miss,
              { ...read, delivery: "linked" },
              read,
              miss,
              { ...miss, mode: "missing_prefix" },
              { ...read, callerProvider: "claudeAgent" },
            ]) {
              yield* analytics.record("mcp.tool.invoked", {
                ...properties,
                durationMs: 42,
                threadId: "private",
              });
            }
            yield* analytics.flush;
            yield* analytics.record("mcp.tool.invoked", read);
            yield* analytics.setTier({ tier: "minimal" });
            assert.isFalse(yield* analytics.record("mcp.tool.invoked", read));
            yield* analytics.record("mcp.tool.invoked", miss);
          }),
        { settings: { telemetryTier: "full" } },
      );
      // This fork's PostHog batches merge host context into each event's properties.
      const fields = [
        "tool",
        "callerProvider",
        "delivery",
        "outcome",
        "errorCode",
        "mode",
        "batchSize",
      ];
      assert.deepEqual(
        batches.flatMap((batch) =>
          batch.batch.map(({ properties }) =>
            Object.fromEntries(
              fields.flatMap((key) => (key in properties ? [[key, properties[key]]] : [])),
            ),
          ),
        ),
        [
          { ...read, batchSize: 2 },
          { ...miss, batchSize: 2 },
          { ...read, delivery: "linked", batchSize: 1 },
          { ...miss, mode: "missing_prefix", batchSize: 1 },
          { ...read, callerProvider: "claudeAgent", batchSize: 1 },
          miss,
        ],
      );
    }),
  );

  it.effect("Minimal keeps only the listed fields and sends them in batches of one tier", () =>
    Effect.gen(function* () {
      const batches = yield* sentBy((analytics) =>
        Effect.gen(function* () {
          for (let index = 0; index < 45; index += 1) {
            yield* analytics.record("provider.turn.completed", { ...TURN, inputTokens: index });
          }
          assert.isFalse(yield* analytics.record("not.a.listed.event", { index: 1 }));
          assert.isFalse(yield* analytics.record("perf.signal", { kind: "event_loop_stall" }));
          yield* analytics.flush;
        }),
      );
      assert.deepEqual(
        batches.map((batch) => [batch.batch[0]?.properties.telemetryTier, batch.batch.length]),
        [
          ["minimal", 20],
          ["minimal", 20],
          ["minimal", 5],
        ],
      );
      const turn = batches[0]?.batch[3];
      assert.match(turn?.distinct_id ?? "", /^[0-9a-f]{64}$/);
      assert.deepEqual(turn?.properties, {
        provider: "codex",
        model: "custom:codex",
        inputTokens: 3,
        installId: turn?.distinct_id,
        telemetryTier: "minimal",
        $process_person_profile: false,
        platform: "linux",
        wsl: "other",
        arch: "arm64",
        t3CodeVersion: turn?.properties.t3CodeVersion,
        telemetryChannel: ServerConfig.telemetryChannel,
        serverOs: "Linux",
        serverArch: "arm64",
        serverWslDistro: "other",
        serverAppVersion: turn?.properties.t3CodeVersion,
        serverMode: "web",
        clientType: "cli-web-client",
      });
      assert.notInclude(JSON.stringify(batches), "Acme-Client-Secret-Ubuntu");
    }),
  );

  it.effect("a drop from Full to Minimal removes the Full fields of queued events", () =>
    Effect.gen(function* () {
      const batches = yield* sentBy(
        (analytics) =>
          Effect.gen(function* () {
            yield* analytics.record("provider.turn.completed", TURN);
            yield* analytics.recordError({
              runtime: "server",
              source: "defect",
              errorTag: "TypeError",
            });
            yield* analytics.setTier({ tier: "minimal" });
            yield* analytics.flush;
          }),
        { settings: { telemetryTier: "full" } },
      );
      assert.deepEqual(
        batches.map((batch) => batch.batch[0]?.properties.telemetryTier),
        ["minimal"],
      );
      assert.deepEqual(batches.map(eventNames), [["provider.turn.completed"]]);
      const turn = batches[0]?.batch[0]?.properties;
      assert.deepInclude(turn, { provider: "codex", model: "custom:codex" });
      assert.isUndefined(turn?.rawModel);
      assert.isUndefined(turn?.commandExecutionCount);
      assert.isUndefined(turn?.toolNameCounts);
    }),
  );

  it.effect("Full sends the Full fields and one error report per fingerprint", () =>
    Effect.gen(function* () {
      const batches = yield* sentBy(
        (analytics) =>
          Effect.gen(function* () {
            yield* analytics.record("provider.turn.completed", TURN);
            const report = {
              runtime: "server",
              source: "defect",
              errorTag: "TypeError",
              appFrames: ["apps/server/src/ws.ts:12", "/home/someone/secret.ts:1"],
              rawModel: "https://user:pw@models.internal/v1",
            } as const;
            assert.isTrue(yield* analytics.recordError(report));
            assert.isFalse(yield* analytics.recordError(report));
            yield* analytics.recordError({ ...report, errorTag: "user@private.example" });
            yield* analytics.flush;
          }),
        { settings: { telemetryTier: "full" } },
      );
      assert.equal(batches[0]?.batch[0]?.properties.telemetryTier, "full");
      const [turn, error, unsafeName] = batches[0]?.batch ?? [];
      assert.equal(unsafeName?.properties.errorTag, "Error");
      assert.deepInclude(turn?.properties, {
        rawModel: "acme-internal-model",
        commandExecutionCount: 3,
        // A tool name outside the closed list never leaves the device.
        toolNameCounts: { Read: 2, "t3.delegate_task": 1 },
        providerCliVersion: "2.1.34",
      });
      assert.isUndefined(turn?.properties.repo);
      assert.isUndefined(turn?.properties.prompt);
      assert.deepInclude(error?.properties, {
        runtime: "server",
        source: "defect",
        errorTag: "TypeError",
        appFrames: ["apps/server/src/ws.ts:12"],
      });
      assert.isUndefined(error?.properties.rawModel);
    }),
  );

  it.effect(
    "Off sends no event and discards queued events and retries even after re-enabling",
    () =>
      Effect.gen(function* () {
        const batches = yield* sentBy(
          (analytics) =>
            Effect.gen(function* () {
              // Leave one batch waiting for a retry and another event in the queue.
              yield* analytics.record("provider.turn.completed", TURN);
              yield* analytics.flush;
              yield* analytics.recordOwners(
                [{ source: "device", ownerId: "a".repeat(64) }],
                "client",
              );
              const status = yield* analytics.setTier({ tier: "off" });
              assert.equal(status.effectiveTier, "off");
              assert.isFalse(yield* analytics.record("provider.turn.completed", TURN));
              yield* TestClock.adjust("1 hour");
              yield* analytics.flush;
              yield* analytics.setTier({ tier: "minimal", raise: true });
              yield* analytics.record("feature.used", { feature: "terminal.open" });
              yield* analytics.flush;
            }),
          { settings: { telemetryTier: "full" }, statuses: [503, 204] },
        );
        assert.deepEqual(
          batches.map((batch) => [batch.batch[0]?.properties.telemetryTier, eventNames(batch)]),
          [
            ["full", ["provider.turn.completed"]],
            ["minimal", ["feature.used"]],
          ],
        );
      }),
  );

  it.effect.each([
    { during: ["off", "full"], name: "turned off and on again" },
    { during: ["minimal", "full"], name: "lowered and raised again" },
  ] as const)("a send that fails after telemetry was $name is not tried again", ({ during }) =>
    Effect.gen(function* () {
      const sendStarted = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const batches = yield* sentBy(
        (analytics) =>
          Effect.gen(function* () {
            yield* analytics.record("provider.turn.completed", TURN);
            const flushing = yield* analytics.flush.pipe(Effect.forkChild);
            yield* Deferred.await(sendStarted);
            // Consent ends and returns while the request waits for its answer.
            for (const tier of during) yield* analytics.setTier({ tier, raise: true });
            yield* Deferred.succeed(answer, undefined);
            yield* Fiber.join(flushing);
            yield* TestClock.adjust("1 hour");
            yield* analytics.flush;
            // Sending still works for what is recorded after the choice.
            yield* analytics.record("feature.used", { feature: "terminal.open" });
            yield* analytics.flush;
          }),
        {
          settings: { telemetryTier: "full" },
          statuses: [503, 204],
          holdFirstSend: Deferred.succeed(sendStarted, undefined).pipe(
            Effect.andThen(Deferred.await(answer)),
          ),
        },
      );
      assert.deepEqual(batches.map(eventNames), [["provider.turn.completed"], ["feature.used"]]);
    }),
  );

  it.effect("turning telemetry on again observes connected clients afresh", () =>
    Effect.gen(function* () {
      const batches = yield* sentBy((analytics) =>
        Effect.gen(function* () {
          yield* analytics.watchOwners([{ source: "device", ownerId: "a".repeat(64) }], "client");
          yield* analytics.flush;
          yield* analytics.setTier({ tier: "off" });
          yield* analytics.setTier({ tier: "minimal", raise: true });
          yield* analytics.flush;
        }).pipe(Effect.scoped),
      );
      assert.deepEqual(batches.map(eventNames), [
        ["install.owner_observed"],
        ["install.owner_observed"],
      ]);
      assert.notEqual(batches[0]?.batch[0]?.uuid, batches[1]?.batch[0]?.uuid);
    }),
  );

  it.effect("another device's choice only lowers, and loses to a newer choice saved here", () =>
    sentBy(
      (analytics) =>
        Effect.gen(function* () {
          const sync = (tier: "off" | "minimal" | "full", updatedAt: string) =>
            analytics
              .setTier({ tier, updatedAt, source: "fleet_sync" })
              .pipe(Effect.map((status) => status.configuredTier));
          assert.equal(yield* sync("full", "2030-01-01T00:00:00.000Z"), "minimal");
          assert.equal(yield* sync("off", "2026-01-01T00:00:00.000Z"), "minimal");
          assert.equal(yield* sync("off", "2026-06-01T00:00:00.000Z"), "off");
          // A stale choice made for this host cannot raise it again.
          const stale = yield* analytics.setTier({
            tier: "full",
            updatedAt: "2026-03-01T00:00:00.000Z",
            raise: true,
          });
          assert.equal(stale.configuredTier, "off");
          // Nor can a newer write to Minimal that the user did not review as a raise: this host
          // went to Off after that client planned a reduction.
          const newer = { tier: "minimal", updatedAt: "2026-09-01T00:00:00.000Z" } as const;
          assert.equal((yield* analytics.setTier(newer)).configuredTier, "off");
          assert.equal(
            (yield* analytics.setTier({ ...newer, raise: true })).configuredTier,
            "minimal",
          );
          // A stale reduction still lowers this host and keeps the newer saved time, so a raise
          // older than that time stays stale.
          const explicit = (tier: "off" | "full", updatedAt: string) =>
            analytics
              .setTier({ tier, updatedAt, raise: true })
              .pipe(Effect.map((status) => status.configuredTier));
          assert.equal(yield* explicit("off", "2026-01-01T00:00:00.000Z"), "off");
          assert.equal(yield* explicit("full", "2026-03-01T00:00:00.000Z"), "off");
        }),
      { settings: { telemetryTierUpdatedAt: "2026-02-01T00:00:00.000Z" } },
    ),
  );

  it.effect("a lock refuses a saved choice", () =>
    Effect.gen(function* () {
      const batches = yield* sentBy(
        (analytics) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(analytics.setTier({ tier: "full" }));
            assert.equal(error._tag, "TelemetryLockedError");
            assert.deepInclude(yield* analytics.status, {
              effectiveTier: "off",
              lockedBy: "environment",
              lockDetail: "DO_NOT_TRACK",
            });
            yield* analytics.record("provider.turn.completed", TURN);
            yield* analytics.flush;
          }),
        { env: { ...collector, DO_NOT_TRACK: "1" }, settings: { telemetryTier: "full" } },
      );
      assert.deepEqual(batches, []);
    }),
  );

  // The desktop starts the server with the setting its last login shell gave, cached. Only the
  // current shell's answer counts, whichever way the cached value points.
  it.effect.each([undefined, "true", "false"])(
    "waits for the desktop shell and honors an opt-out it brings (cached %s)",
    (cached) =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = {
          T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1",
          ...(cached === undefined ? {} : { T3CODE_TELEMETRY_ENABLED: cached }),
        };
        const feature = (name: string) => ({ feature: name });
        const batches = yield* sentBy(
          (analytics) =>
            Effect.gen(function* () {
              // Paused, or Off when the cached value says so: nothing is sent either way.
              assert.equal(sendingTelemetryTier(yield* analytics.status), "off");
              yield* analytics.record("feature.used", feature("before_discovery"));
              yield* analytics.flush;
              env.T3CODE_TELEMETRY_ENABLED = "false";
              delete env.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING;
              yield* analytics.record("feature.used", feature("opted_out"));
              yield* analytics.flush;
              Object.assign(env, collector);
              yield* analytics.record("feature.used", feature("allowed"));
              yield* analytics.flush;
            }),
          { env },
        );
        assert.deepEqual(
          batches.flatMap((batch) => batch.batch.map((event) => event.properties.feature)),
          ["allowed"],
        );
      }),
  );

  it.effect("keeps feedback out of the operator's collector even at Full", () =>
    Effect.gen(function* () {
      const batches = yield* sentBy(
        (analytics) =>
          Effect.gen(function* () {
            assert.isFalse(
              yield* analytics.record("agent.feedback", {
                kind: "bug",
                subject: "general",
                userRequested: true,
                expected: "private text",
              }),
            );
          }),
        { settings: { telemetryTier: "full" } },
      );
      assert.deepEqual(batches, []);
    }),
  );

  it.effect("requires explicit permission, host and key, even with a tier override", () =>
    Effect.gen(function* () {
      const record = (analytics: AnalyticsService.AnalyticsService["Service"]) =>
        analytics
          .record("feature.used", { feature: "terminal.open" })
          .pipe(Effect.andThen(analytics.flush));
      const denied = yield* sentBy(record, {
        env: { ...collector },
        policy: { schemaVersion: 1, organization: "Example Corp", limits: { telemetry: false } },
      });
      assert.deepEqual(denied, []);
      for (const name of Object.keys(collector)) {
        const env: NodeJS.ProcessEnv = { ...collector, T3CODE_TELEMETRY_TIER: "full" };
        delete env[name];
        assert.deepEqual(yield* sentBy(record, { env }), []);
      }
      assert.lengthOf(
        yield* sentBy(record, { env: { ...collector, CI: "true", T3CODE_TELEMETRY_TIER: "full" } }),
        1,
      );
    }),
  );

  it.effect("retries a failed batch, and drops one the endpoint rejects", () =>
    Effect.gen(function* () {
      const record = (analytics: AnalyticsService.AnalyticsService["Service"]) =>
        Effect.gen(function* () {
          yield* analytics.record("feature.used", { feature: "terminal.open" });
          for (let second = 0; second < 120; second += 1) yield* TestClock.adjust("1 second");
        });
      const retried = yield* sentBy(record, { statuses: [503, 204] });
      assert.lengthOf(retried, 2);
      assert.equal(retried[0]?.batch[0]?.uuid, retried[1]?.batch[0]?.uuid);
      assert.lengthOf(yield* sentBy(record, { statuses: [400] }), 1);
    }),
  );

  it.effect("shutdown stops waiting for a telemetry endpoint that never answers", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(
        AnalyticsService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-telemetry-" }),
              Layer.succeed(HostProcess.Environment, { ...collector }),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.never),
              ),
              ManagedPolicy.layerTest(),
            ),
          ),
        ),
        scope,
      );
      yield* Effect.flatMap(AnalyticsService.AnalyticsService, (analytics) =>
        analytics.record("feature.used", { feature: "terminal.open" }),
      ).pipe(Effect.provide(context));

      const shutdown = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(shutdown);
    }),
  );
});
