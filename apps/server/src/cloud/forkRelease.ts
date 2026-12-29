import {
  type CliReleaseChannel,
  FORK_RELEASE_INDEX_URL,
  newestForkReleaseVersion,
} from "@t3tools/shared/cliRelease";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const ForkReleaseIndex = Schema.Array(
  Schema.Struct({ name: Schema.String, version: Schema.String }),
);

/** The newest fork release on `channel` that the fork's Forgejo publishes, if any. */
export const resolveForkReleaseVersion = Effect.fn("cloud.fork_release.resolve")(function* (
  channel: CliReleaseChannel,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const packages = yield* httpClient
    .get(FORK_RELEASE_INDEX_URL)
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ForkReleaseIndex)),
      Effect.timeout(Duration.seconds(30)),
    );
  return newestForkReleaseVersion(packages, channel);
});
