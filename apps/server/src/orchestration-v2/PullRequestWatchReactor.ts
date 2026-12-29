import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Notification,
} from "@t3tools/contracts/orchestrationV2";
import type {
  PullRequestComment,
  PullRequestDetail,
  PullRequestRef,
  PullRequestThreadCommentsResult,
} from "@t3tools/contracts/pullRequest";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { commandIndicatesFailure, compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import {
  changeRequestsClosedBy,
  isChangeRequestCloseCommand,
} from "../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  type ProviderChangeRequestActivity,
  type ProviderChangeRequestWatchFingerprint,
  type ProviderRemarkCursor,
  PullRequestProviderError,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";
import {
  combinePullRequestWatchWakes,
  evaluatePullRequestWatch,
  PULL_REQUEST_WATCH_NO_CHECKS_MS,
  pullRequestThumbsUp,
  pullRequestWatchEndMessage,
  pullRequestWatchMessage,
  type PullRequestWatchReport,
} from "./pullRequestWatch.ts";

/**
 * The pull requests a `pull_request_merge` call merges, or undefined for any other tool or an
 * `auto` merge, which the host makes later. Some providers nest the arguments under `args`.
 */
const changeRequestsMergedByTool = (
  toolName: string | null,
  input: unknown,
): ReadonlySet<number> | "any" | undefined => {
  if (resolveT3McpToolId(toolName) !== "pull_request_merge") return undefined;
  const fields = Predicate.isObject(input)
    ? Predicate.isObject(input.args)
      ? input.args
      : input
    : undefined;
  if (fields?.auto === true) return undefined;
  // A stack merge also merges the layers below the one it names.
  return typeof fields?.number === "number" && fields.stack !== true
    ? new Set([fields.number])
    : "any";
};

/** Full sweeps spend the account's shared host quota on reviews as well as CI. */
const SWEEP_MINUTES = 2;
const CHECKS_INTERVAL = "30 seconds";
/** A push can target another branch, so an unchanged head cannot hold the thread forever. */
const PUSH_GRACE_MS = 30_000;
const READ_FAILURE_LIMIT = 8;
const CURSOR_FAILURE_LIMIT = 3;
/** Group reads in flight at once, inside the host's own request limit. */
const GROUP_READS = 4;
/** Without fingerprints, reread quiet PRs on snapshot changes or this interval to catch edits. */
const QUIET_REREAD_MS = 10 * 60_000;
/** Reread despite unchanged fingerprints; they miss review-thread comment edits. */
const FINGERPRINT_REREAD_MS = 30 * 60_000;

const isProviderError = Schema.is(PullRequestProviderError);

const providerFailureReason = (cause: Cause.Cause<PullRequestService.PullRequestError>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => null,
    onSome: (error) =>
      error._tag === "PullRequestOperationError" && isProviderError(error.cause)
        ? error.cause.reason
        : null,
  });

const logFailure =
  (message: string, fields: Record<string, unknown>) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning(message, { ...fields, cause });

interface WatchTarget {
  readonly thread: ProjectionStore.ProjectionThreadPullRequests;
  readonly link: ThreadPullRequestLink;
  readonly watch: ThreadPullRequestWatch;
}

interface WatchGroup {
  readonly key: string;
  readonly targets: ReadonlyArray<WatchTarget>;
  readonly fingerprint: string;
}

interface PendingRemarks {
  readonly failures: number;
  readonly startedAt: number;
  readonly fingerprint: string;
  readonly next: ProviderRemarkCursor;
  readonly seen: Set<string>;
  readonly comments: Map<string, PullRequestComment>;
  readonly reviewThreads: ProviderChangeRequestActivity["reviewThreads"];
  readonly reactions: ProviderChangeRequestActivity["reactions"];
}

interface LastRead {
  readonly pending?: PendingRemarks;
  readonly deferredThrough?: number;
  readonly at: number;
  readonly detailAt: number;
  readonly fingerprint: string;
  readonly inFlight: boolean;
  readonly pendingChecks?: string;
  readonly remarksComplete: boolean;
  readonly watches: ReadonlySet<string>;
  readonly status: string | null;
  readonly remarks: string | null;
}

interface ReadPlan {
  readonly detail: boolean;
  readonly activity: boolean;
}

interface Wake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
  readonly messageId?: MessageId;
  readonly includesRemarks?: boolean;
}

/** A queued single-PR wake, with the pre-wake watch and the remarks and 👍 its report tells. */
interface QueuedWake {
  readonly messageId: MessageId;
  readonly before: ThreadPullRequestWatch;
  readonly failureHead?: string | null;
  readonly remarks: ReadonlyArray<PullRequestComment> | null;
  readonly thumbsUp: ReadonlyArray<string> | null;
  readonly thumbsUpNews: ReadonlyArray<string>;
}

/** A wake a pass holds back so each thread gets one for everything the pass found. */
interface HeldWake {
  readonly groupKey: string;
  readonly target: WatchTarget;
  readonly next: ThreadPullRequestWatch | null;
  readonly endedWatch?: ThreadPullRequestWatch;
  readonly wake: Wake;
  readonly reason?: WatchEndReason;
  /** Remembered when this wake is sent alone, so later news can fold into it. */
  readonly queue?: QueuedWake;
  /** Rewrites the queued wake `wake.messageId`, so it must be sent alone. */
  readonly folds?: boolean;
}

const watchKey = ({ thread, watch }: WatchTarget) => `${thread.id} ${watch.startedAt}`;

type WatchEndReason =
  | "merged"
  | "closed"
  | "unreadable"
  | "comment-limit"
  | "settled"
  | "moved"
  | "subagent"
  | "stopped";

interface WatchLife {
  readonly threadId: string;
  readonly pullRequest: string;
  readonly startedAt: number;
  readonly headSha: string | null;
  readonly pushedAt: number;
  readonly longestQuietMs: number;
  readonly wakes: number;
  readonly reads: number;
}

const lifeKeyOf = (threadId: string, link: ThreadPullRequestLink, watch: ThreadPullRequestWatch) =>
  `${threadId} ${threadPullRequestKeyOf(link)} ${watch.startedAt}`;
const lifeKey = ({ thread, link, watch }: WatchTarget) => lifeKeyOf(thread.id, link, watch);

const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));

const snapshotFingerprint = ({ link }: WatchTarget) => {
  const snapshot = link.snapshot;
  return snapshot === null
    ? ""
    : [
        snapshot.state,
        snapshot.updatedAt,
        snapshot.checksState,
        snapshot.mergeability,
        snapshot.rebaseRequired,
        snapshot.reviewDecision,
        snapshot.isDraft,
      ].join(" ");
};

const checksFingerprint = (checks: PullRequestDetail["checks"]) =>
  checks
    .map(({ name, status, required }) => JSON.stringify([name, status, required]))
    .sort()
    .join("\n");

function planRead(
  group: WatchGroup,
  last: LastRead | undefined,
  fingerprint: ProviderChangeRequestWatchFingerprint | null,
  now: number,
): ReadPlan {
  if (last === undefined || group.targets.some((target) => !last.watches.has(watchKey(target)))) {
    return { detail: true, activity: true };
  }
  // Nothing on the host changes when the no-checks deadline passes, or when a push to another
  // branch clears a watch's answer, so either alone prompts a read.
  const checksDue = group.targets.some(
    ({ watch }) =>
      watch.checksPending === undefined ||
      (watch.checksAwaitedSince != null &&
        now - Date.parse(watch.checksAwaitedSince) >= PULL_REQUEST_WATCH_NO_CHECKS_MS),
  );
  if (fingerprint === null) {
    const read =
      last.inFlight ||
      !last.remarksComplete ||
      last.fingerprint !== group.fingerprint ||
      now - last.at >= QUIET_REREAD_MS;
    return { detail: read || checksDue, activity: read };
  }
  const activity =
    last.remarks !== fingerprint.remarks ||
    !last.remarksComplete ||
    now - last.at >= FINGERPRINT_REREAD_MS;
  return {
    detail:
      activity ||
      checksDue ||
      last.status !== fingerprint.status ||
      (fingerprint.checksTruncated === true &&
        now - last.detailAt >= QUIET_REREAD_MS &&
        group.targets.some(({ watch }) => watch.failedAttemptIds !== undefined)) ||
      (last.inFlight && fingerprint.coversDetail !== true),
    activity,
  };
}

/**
 * A first read can record pre-existing checks and 👍 silently, yet report a conflict or CI
 * that was pending at the start. Folds compare against only what the read recorded silently.
 */
function foldBaseOf(
  watch: ThreadPullRequestWatch,
  { next, changes }: PullRequestWatchReport,
): ThreadPullRequestWatch {
  const thumbsUp = watch.thumbsUp ?? next.thumbsUp;
  if (watch.awaitingBaseline === undefined) return { ...watch, thumbsUp };
  const { mergeQueueRemovalId: _, reportedPreMergeFailures: _reported, ...recorded } = next;
  const told = new Set(changes.map((change) => change.kind));
  // New failures are a prefix of both parallel arrays, including retries with the same name.
  const toldFailed = changes.find((change) => change.kind === "checks-failed")?.failed.length ?? 0;
  return {
    ...recorded,
    ...(told.has("checks-passed") && { passed: false, passedChecks: [] }),
    ...(told.has("conflicting") && { conflicting: false }),
    ...(told.has("needs-rebase") && { rebaseRequired: false }),
    failedChecks: recorded.failedChecks.slice(toldFailed),
    ...(recorded.failedAttemptIds && {
      failedAttemptIds: recorded.failedAttemptIds.slice(toldFailed),
    }),
    ...(watch.reportedPreMergeFailures && {
      reportedPreMergeFailures: watch.reportedPreMergeFailures,
    }),
    remarksThrough: watch.remarksThrough,
    remarkIds: watch.remarkIds,
    thumbsUp,
    wakes: watch.wakes,
    ...(watch.mergeQueueRemovalId === undefined
      ? {}
      : { mergeQueueRemovalId: watch.mergeQueueRemovalId }),
  };
}

// A push can supersede a read even when the previous push already cleared the checks.
const checksBeforeOf = ({ watch }: WatchTarget) => ({
  ...(watch.checksPending !== undefined && { checksPendingBefore: watch.checksPending }),
  ...(watch.pushedAt !== undefined && { pushedAtBefore: watch.pushedAt }),
});

function watchesEqual(left: ThreadPullRequestWatch, right: ThreadPullRequestWatch): boolean {
  return (
    left.startedAt === right.startedAt &&
    left.headSha === right.headSha &&
    left.failedChecks.join("\n") === right.failedChecks.join("\n") &&
    (left.failedAttemptIds ?? []).join("\n") === (right.failedAttemptIds ?? []).join("\n") &&
    left.passed === right.passed &&
    left.passedChecks.join("\n") === right.passedChecks.join("\n") &&
    (left.owedChecks ?? []).join("\n") === (right.owedChecks ?? []).join("\n") &&
    (left.awaitingApproval ?? []).join("\n") === (right.awaitingApproval ?? []).join("\n") &&
    left.remarksThrough === right.remarksThrough &&
    left.remarkIds.join("\n") === right.remarkIds.join("\n") &&
    left.thumbsUp?.join("\n") === right.thumbsUp?.join("\n") &&
    left.reportedPreMergeFailures?.remarkId === right.reportedPreMergeFailures?.remarkId &&
    left.reportedPreMergeFailures?.digest === right.reportedPreMergeFailures?.digest &&
    left.conflicting === right.conflicting &&
    left.rebaseRequired === right.rebaseRequired &&
    left.mergeQueueRemovalId === right.mergeQueueRemovalId &&
    left.wakes === right.wakes &&
    left.awaitingBaseline === right.awaitingBaseline &&
    left.checksAwaitedSince === right.checksAwaitedSince &&
    left.checksPending === right.checksPending &&
    left.checksExpected === right.checksExpected &&
    left.until === right.until
  );
}

/**
 * Wakes an agent when a watched pull request finishes checks, gets another person's comment or
 * 👍, or starts to conflict. Each two-minute pass reads a pull request once per project, and only
 * when its host fingerprint or sync snapshot moved. Settling, archiving, merging, or closing ends
 * a watch, logged once with its reason and time since the last push.
 */
export class PullRequestWatchReactor extends Context.Service<
  PullRequestWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/PullRequestWatchReactor") {}

export class PullRequestWatchSource extends Context.Service<
  PullRequestWatchSource,
  Pick<
    PullRequestService.PullRequestService["Service"],
    | "detail"
    | "activity"
    | "threadComments"
    | "checks"
    | "pollsChecks"
    | "watchFingerprint"
    | "invalidate"
    | "changes"
    | "withSharedProjectReads"
  >
>()("t3/orchestration-v2/PullRequestWatchReactor/PullRequestWatchSource") {}

/** @public */
export const makeWithSource = Effect.fn("PullRequestWatchReactor.makeWithSource")(function* (
  pullRequests: PullRequestWatchSource["Service"],
) {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const bootedAt = yield* Clock.currentTimeMillis;
  const lives = new Map<string, WatchLife>();
  /**
   * Queued wakes per watch (`lifeKey`), with the pre-wake watch and the remarks and 👍 already in
   * the report. Later news folds into a queued wake, so a busy thread gets one combined report.
   * In memory only: after a restart, the next news queues its own wake.
   */
  const queuedWakes = new Map<string, QueuedWake>();

  const lifeOf = (target: WatchTarget): WatchLife => {
    const existing = lives.get(lifeKey(target));
    if (existing !== undefined) return existing;
    const startedAt = Date.parse(target.watch.startedAt);
    const life: WatchLife = {
      threadId: target.thread.id,
      pullRequest: threadPullRequestKeyOf(target.link),
      startedAt,
      headSha: target.watch.headSha,
      pushedAt: startedAt,
      longestQuietMs: 0,
      wakes: 0,
      reads: 0,
    };
    lives.set(lifeKey(target), life);
    return life;
  };
  const woke = (target: WatchTarget) =>
    Effect.sync(() => {
      const life = lifeOf(target);
      lives.set(lifeKey(target), { ...life, wakes: life.wakes + 1 });
    });

  const reportEnd = Effect.fn("PullRequestWatchReactor.reportEnd")(function* (
    key: string,
    life: WatchLife,
    reason: WatchEndReason,
  ) {
    lives.delete(key);
    queuedWakes.delete(key);
    const now = yield* Clock.currentTimeMillis;
    const quietMs = now - life.pushedAt;
    yield* Effect.logInfo("pull request watch ended", {
      threadId: life.threadId,
      pullRequest: life.pullRequest,
      reason,
      minutes: minutes(now - life.startedAt),
      quietMinutes: minutes(quietMs),
      longestQuietMinutes: minutes(Math.max(life.longestQuietMs, quietMs)),
      wakes: life.wakes,
      reads: life.reads,
      partial: life.startedAt < bootedAt,
    });
  });
  const ended = (target: WatchTarget, reason: WatchEndReason) =>
    Effect.suspend(() => reportEnd(lifeKey(target), lifeOf(target), reason));

  const readFailures = new Map<string, number>();
  /** The last sweep's groups, whose pull requests get host change feeds. */
  let currentGroups: ReadonlyArray<WatchGroup> = [];
  // A pass reads watches and records new ones, so passes must not overlap.
  const passes = Semaphore.makeUnsafe(1);
  const lastReads = new Map<string, LastRead>();
  const { byThread: agentEnds } = yield* AgentPullRequestEnds.AgentPullRequestEnds;
  const agentEndsOf = (target: WatchTarget) =>
    [...(agentEnds.get(target.thread.id)?.values() ?? [])].filter((end) =>
      AgentPullRequestEnds.endsPullRequest(end, target.link.number),
    );
  const threadTails = new Map<
    string,
    {
      readonly fetchedAt: number;
      readonly visibleThrough: number;
      readonly tails: ReadonlyMap<
        string,
        { readonly count: number; readonly comments: ReadonlyArray<PullRequestComment> }
      >;
    }
  >();

  const identityOf = (link: ThreadPullRequestLink) => ({
    host: normalizeThreadPullRequestKey(link).host,
    repository: link.repository,
    number: link.number,
  });

  /**
   * Records what a pass saw, and wakes the agent with it. The orchestrator applies this only
   * while the same watch is on, so a stop or restart that lands during the host read wins.
   * A wake given the message ID of a queued wake rewrites that wake instead of queuing another.
   */
  const record = Effect.fn("PullRequestWatchReactor.record")(function* (
    target: WatchTarget,
    next: ThreadPullRequestWatch | null,
    wake?: Wake,
    endedWatch?: ThreadPullRequestWatch,
  ) {
    const uuid = yield* random.uuidV4();
    yield* engine.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make(`server:pr-watch:${target.thread.id}:${uuid}`),
      threadId: target.thread.id,
      ...identityOf(target.link),
      startedAt: target.watch.startedAt,
      watch: next,
      ...checksBeforeOf(target),
      ...(endedWatch === undefined ? {} : { endedWatch }),
      ...(wake === undefined
        ? {}
        : {
            wake: {
              ...wake,
              messageId: wake.messageId ?? MessageId.make(`message:pr-watch:${uuid}`),
            },
          }),
    });
  });

  /** The queued wake news can still fold into, or undefined once the agent started on it. */
  const queuedWakeOf = Effect.fn("PullRequestWatchReactor.queuedWakeOf")(function* (
    target: WatchTarget,
  ) {
    const key = lifeKey(target);
    const queued = queuedWakes.get(key);
    if (queued === undefined) return undefined;
    const { runs } = yield* projections.getThreadRecords(target.thread.id, ["runs"], {
      runStatuses: ["queued"],
    });
    if (runs.some((run) => run.userMessageId === queued.messageId)) {
      return queued;
    }
    queuedWakes.delete(key);
    return undefined;
  });

  /** Wakes the agent with what changed since it was last told, folding into a queued wake. */
  const wake = Effect.fn("PullRequestWatchReactor.wake")(function* (
    groupKey: string,
    target: WatchTarget,
    detail: PullRequestDetail,
    remarks: ReadonlyArray<PullRequestComment> | null,
    thumbsUp: ReadonlyArray<string> | null,
    report: PullRequestWatchReport,
    now: number,
  ) {
    // A later read can omit an unresolved approval. Never rewrite a wake that names one,
    // even alongside comments. The orchestrator still batches approval-only notices.
    const hasApproval = report.changes.some((change) => change.kind === "checks-awaiting-approval");
    const queued = hasApproval ? undefined : yield* queuedWakeOf(target);
    // A pass that did not read the remarks keeps the ones the queued wake already tells.
    const foldRemarks = remarks ?? queued?.remarks ?? null;
    const foldThumbsUp = thumbsUp ?? queued?.thumbsUp ?? null;
    // A 👍 has no time, so comparing with `before` alone would miss one given again since:
    // each 👍 a pass reported counts as news for the whole queued wake while it stays.
    const reportNews = report.changes.find((change) => change.kind === "thumbs-up")?.actors ?? [];
    const thumbsUpNews = [...new Set([...(queued?.thumbsUpNews ?? []), ...reportNews])];
    const newsKeys = new Set(thumbsUpNews.map((actor) => actor.toLowerCase()));
    // A failure-only update already carries every current failure in retry order. Rebuilding
    // it from the pre-wake watch would bury the newest retry under the display cutoff.
    const repeatFailure =
      queued?.failureHead !== undefined &&
      report.changes.every(
        (change) => change.kind === "checks-failed" || change.kind === "checks-finished",
      );
    const combined =
      queued === undefined || (repeatFailure && queued.failureHead !== report.next.headSha)
        ? undefined
        : repeatFailure
          ? report
          : evaluatePullRequestWatch(
              {
                ...queued.before,
                thumbsUp:
                  queued.before.thumbsUp?.filter((actor) => !newsKeys.has(actor.toLowerCase())) ??
                  null,
              },
              detail,
              foldRemarks,
              foldThumbsUp,
              now,
            );
    // Replaying from an earlier head can restart the no-checks clock or miss a finished rerun.
    // Send the new wake separately when a rewrite would lose that news.
    const folded =
      queued !== undefined &&
      combined !== undefined &&
      report.changes.every(({ kind }) => combined.changes.some((change) => change.kind === kind));
    const told = folded ? combined : report;
    const messageId = folded
      ? queued.messageId
      : MessageId.make(`message:pr-watch:${yield* random.uuidV4()}`);
    const message = pullRequestWatchMessage({
      number: target.link.number,
      url: target.link.url,
      baseBranch: detail.baseBranch,
      headSha: told.next.headSha,
      report: told,
    });
    const { source } = message.notification;
    // Folding changes the wake count, but check attempts and remark cursors advance read by read.
    const next = folded ? { ...report.next, wakes: told.next.wakes } : report.next;
    yield* hold({
      groupKey,
      target,
      next: told.exhausted ? null : next,
      ...(told.exhausted ? { endedWatch: next, reason: "comment-limit" as const } : {}),
      wake: {
        ...message,
        messageId,
        includesRemarks: told.changes.some((change) => change.kind === "remarks"),
      },
      ...(!hasApproval && {
        queue: {
          messageId,
          ...(source.kind === "monitor" && source.failureBatch && { failureHead: next.headSha }),
          before: folded ? queued.before : foldBaseOf(target.watch, report),
          remarks: folded ? foldRemarks : remarks,
          thumbsUp: folded ? foldThumbsUp : thumbsUp,
          thumbsUpNews: folded ? thumbsUpNews : reportNews,
        },
      }),
      ...(folded ? { folds: true } : {}),
    });
  });

  const giveUp = (target: WatchTarget, cause: Cause.Cause<PullRequestService.PullRequestError>) => {
    const error = Option.getOrUndefined(Cause.findErrorOption(cause));
    // The message is the host's own setup instruction, never the subprocess output in `cause`.
    const unusable =
      error?._tag === "PullRequestUnavailableError" && error.reason !== "provider-unsupported"
        ? error.message
        : null;
    return record(target, null, {
      text:
        unusable === null
          ? `T3 Code stopped watching pull request #${target.link.number} (${target.link.url}) because it failed to read it from the host ${READ_FAILURE_LIMIT} times in a row. Check it yourself, and call watch_pull_request only if it is still open.`
          : `T3 Code stopped watching pull request #${target.link.number} (${target.link.url}) because the T3 Code server cannot use the host: ${unusable} Fix that on the server, then call watch_pull_request only if it is still open.`,
      notification: {
        source: { kind: "monitor" },
        outcome: "failed",
        summary: `#${target.link.number}: stopped watching, ${unusable === null ? "could not read it" : "host not set up on the server"}`,
      },
    }).pipe(
      Effect.tap(() => woke(target)),
      Effect.catch(() => record(target, null)),
      Effect.tap(() => ended(target, "unreadable")),
    );
  };

  const readRemarks = Effect.fn("PullRequestWatchReactor.readRemarks")(
    function* (
      key: string,
      reference: PullRequestRef,
      comments: ReadonlyArray<PullRequestComment>,
      reviewThreads: ProviderChangeRequestActivity["reviewThreads"],
      now: number,
      rereadMs: number,
    ) {
      const remarks = [...comments];
      const visibleThrough = remarks.reduce(
        (latest, comment) => Math.max(latest, Date.parse(comment.editedAt ?? comment.createdAt)),
        0,
      );
      const paginated = reviewThreads.filter((thread) => thread.nextCommentsCursor != null);
      const cached = threadTails.get(key);
      // All tails share one watermark, so newer visible remarks or a changed thread must
      // refresh the entire group before any remarks can advance it.
      const reuse =
        cached !== undefined &&
        now - cached.fetchedAt < rereadMs &&
        cached.visibleThrough === visibleThrough &&
        cached.tails.size === paginated.length &&
        paginated.every(
          (thread) => cached.tails.get(thread.id)?.count === (thread.commentCount ?? 0),
        );
      const tails = new Map<
        string,
        { count: number; comments: ReadonlyArray<PullRequestComment> }
      >();
      for (const thread of paginated) {
        let cursor = thread.nextCommentsCursor ?? null;
        const count = thread.commentCount ?? 0;
        let tail = reuse ? cached.tails.get(thread.id) : undefined;
        if (tail === undefined) {
          const comments = new Map<string, PullRequestComment>();
          const cursors = new Set<string>();
          let hidden = 0;
          while (cursor !== null) {
            if (cursors.has(cursor)) return null;
            cursors.add(cursor);
            const page: PullRequestThreadCommentsResult = yield* pullRequests.threadComments(
              {
                ...reference,
                threadId: thread.id,
                cursor,
              },
              "conversation",
            );
            for (const comment of page.comments) {
              comments.set(comment.id, {
                ...comment,
                kind: "review-comment",
                path: thread.path,
                reviewState: null,
              });
            }
            hidden += page.hiddenCount ?? 0;
            cursor = page.nextCursor;
          }
          if (thread.comments.length + comments.size + hidden < count) return null;
          tail = { count, comments: [...comments.values()] };
        }
        tails.set(thread.id, tail);
        remarks.push(...tail.comments);
      }
      threadTails.set(key, {
        fetchedAt: reuse ? cached.fetchedAt : now,
        visibleThrough,
        tails,
      });
      return remarks.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    },
    (effect, key) =>
      effect.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            // A retry must refresh every tail before advancing the shared remark watermark.
            if (Exit.isFailure(exit) || exit.value === null) threadTails.delete(key);
          }),
        ),
      ),
  );

  /** Wakes the current pass found, by thread. */
  const held = new Map<string, Array<HeldWake>>();
  const hold = (wake: HeldWake) =>
    Effect.sync(() => {
      const threadId = wake.target.thread.id;
      held.set(threadId, [...(held.get(threadId) ?? []), wake]);
    });

  const sendOne = (item: HeldWake) =>
    record(item.target, item.next, item.wake, item.endedWatch).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (item.queue === undefined) queuedWakes.delete(lifeKey(item.target));
          else queuedWakes.set(lifeKey(item.target), item.queue);
        }),
      ),
      // A fold rewrites a wake the agent has not started on, so it is not another wake.
      Effect.tap(() => (item.folds === true ? Effect.void : woke(item.target))),
      Effect.tap(() => (item.reason === undefined ? Effect.void : ended(item.target, item.reason))),
      Effect.catchCause((cause) => {
        queuedWakes.delete(lifeKey(item.target));
        lastReads.delete(item.groupKey);
        return logFailure("pull request watch update failed", {
          threadId: item.target.thread.id,
          pullRequest: item.groupKey,
        })(cause);
      }),
    );

  const sendTogether = Effect.fn("PullRequestWatchReactor.sendTogether")(function* (
    items: readonly [HeldWake, ...ReadonlyArray<HeldWake>],
  ) {
    const [first, ...rest] = items;
    const uuid = yield* random.uuidV4();
    yield* engine.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make(`server:pr-watch:${first.target.thread.id}:${uuid}`),
      threadId: first.target.thread.id,
      ...identityOf(first.target.link),
      startedAt: first.target.watch.startedAt,
      watch: first.next,
      ...checksBeforeOf(first.target),
      ...(first.endedWatch === undefined ? {} : { endedWatch: first.endedWatch }),
      others: rest.map((item) => ({
        ...identityOf(item.target.link),
        startedAt: item.target.watch.startedAt,
        watch: item.next,
        ...checksBeforeOf(item.target),
        ...(item.endedWatch === undefined ? {} : { endedWatch: item.endedWatch }),
        ...(item.wake.includesRemarks === true ? { includesRemarks: true } : {}),
      })),
      wake: {
        ...combinePullRequestWatchWakes([first.wake, ...rest.map((item) => item.wake)]),
        ...(first.wake.includesRemarks === true ? { includesRemarks: true } : {}),
        sections: items.map(({ wake }) => ({
          text: wake.text,
          outcome: wake.notification.outcome,
          summary: wake.notification.summary,
        })),
        messageId: MessageId.make(`message:pr-watch:${uuid}`),
      },
    });
    yield* Effect.forEach(
      items,
      (item) =>
        // One wake for several pull requests cannot be rewritten for just one of them.
        Effect.sync(() => queuedWakes.delete(lifeKey(item.target))).pipe(
          Effect.andThen(woke(item.target)),
          Effect.andThen(item.reason === undefined ? Effect.void : ended(item.target, item.reason)),
        ),
      { discard: true },
    );
  });

  const sendHeld = (threadId: string) =>
    Effect.suspend(() => {
      const items = held.get(threadId) ?? [];
      held.delete(threadId);
      // Rewrites target an existing message, so only fresh wakes can share a new message.
      const folds = items.filter((item) => item.folds === true);
      const [first, ...rest] = items.filter((item) => item.folds !== true);
      const fresh =
        first === undefined
          ? Effect.void
          : rest.length === 0
            ? sendOne(first)
            : // A watch that ended or moved during the pass fails the whole command; each then
              // goes on its own, as the orchestrator decides for it alone.
              sendTogether([first, ...rest]).pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  () => Effect.forEach([first, ...rest], sendOne, { discard: true }),
                ),
              );
      return Effect.forEach(folds, sendOne, { discard: true }).pipe(Effect.andThen(fresh));
    });

  /** Sends a thread's held wakes once the last group it watches is read, whatever others wait on. */
  const sendHeldAfterReads = (groups: ReadonlyArray<WatchGroup>) => {
    const threadIdsOf = (group: WatchGroup) =>
      new Set(group.targets.map(({ thread }) => thread.id));
    const unread = new Map<string, number>();
    for (const group of groups) {
      for (const threadId of threadIdsOf(group)) {
        unread.set(threadId, (unread.get(threadId) ?? 0) + 1);
      }
    }
    return (group: WatchGroup) =>
      Effect.forEach(
        threadIdsOf(group),
        (threadId) => {
          const left = (unread.get(threadId) ?? 0) - 1;
          unread.set(threadId, left);
          return left === 0 ? sendHeld(threadId) : Effect.void;
        },
        { discard: true },
      );
  };

  const finished = (
    groupKey: string,
    target: WatchTarget,
    detail: Pick<PullRequestDetail, "state" | "baseBranch" | "mergeCommitSha" | "mergedBy">,
  ) => {
    const reason = detail.state === "merged" ? "merged" : "closed";
    const agentCommands = agentEndsOf(target);
    // The agent needs no wake for a merge or close it made itself. Anything ending later, as a
    // `--auto` merge does, is news.
    const endedByAgent = agentCommands.some(({ succeeded }) => succeeded);
    // A running command can still fail because someone else ended it first. Its end reads again.
    if (!endedByAgent && agentCommands.length > 0) return Effect.void;
    return endedByAgent
      ? record(target, null).pipe(Effect.tap(() => ended(target, reason)))
      : hold({
          groupKey,
          target,
          next: null,
          wake: pullRequestWatchEndMessage({
            number: target.link.number,
            url: target.link.url,
            detail,
          }),
          reason,
        });
  };

  // A merged snapshot still gets one read, so the wake can name the merge commit.
  const endsWithoutRead = ({ thread }: WatchTarget): WatchEndReason | undefined =>
    thread.handoff?.state === "departed"
      ? "moved"
      : thread.settledOverride === "settled" || thread.settledAt !== null
        ? "settled"
        : thread.lineage.relationshipToParent === "subagent"
          ? "subagent"
          : undefined;

  const eachTarget = <E>(
    group: WatchGroup,
    step: (target: WatchTarget) => Effect.Effect<void, E>,
  ) =>
    Effect.forEach(group.targets, (target) =>
      step(target).pipe(
        Effect.as(true),
        Effect.catchCause((cause) => {
          lastReads.delete(group.key);
          return logFailure("pull request watch update failed", {
            threadId: target.thread.id,
            pullRequest: group.key,
          })(cause).pipe(Effect.as(false));
        }),
      ),
    ).pipe(Effect.map((landed) => landed.every(Boolean)));

  // A merged PR's watch holds its thread from settling, so it must not wait out the host.
  const endMergedSnapshots = (group: WatchGroup) => {
    const merged = group.targets.filter((target) => target.link.snapshot?.state === "merged");
    return eachTarget({ ...group, targets: merged }, (target) =>
      target.link.snapshot ? finished(group.key, target, target.link.snapshot) : Effect.void,
    ).pipe(
      Effect.as({ ...group, targets: group.targets.filter((target) => !merged.includes(target)) }),
    );
  };

  const referenceOf = (group: WatchGroup) => {
    const first = group.targets[0]!;
    return { projectId: first.thread.projectId, ...identityOf(first.link) };
  };

  const fingerprintOf = (group: WatchGroup) =>
    pullRequests.watchFingerprint(referenceOf(group)).pipe(
      Effect.catchCause(
        (cause): Effect.Effect<ProviderChangeRequestWatchFingerprint | null | "paused"> =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : providerFailureReason(cause) === "rate-limited"
              ? Effect.succeed("paused")
              : Effect.logDebug("pull request watch fingerprint failed", {
                  pullRequest: group.key,
                  cause,
                }).pipe(Effect.as(null)),
      ),
    );

  const readGroup = Effect.fn("PullRequestWatchReactor.readGroup")(function* (
    group: WatchGroup,
    fingerprint: ProviderChangeRequestWatchFingerprint | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const last = lastReads.get(group.key);
    const plan = planRead(group, last, fingerprint, now);
    if (!plan.detail) return;
    const newWatch =
      last === undefined || group.targets.some((target) => !last.watches.has(watchKey(target)));
    let pending = newWatch ? undefined : last.pending;
    const restart = last?.remarksComplete === false && !pending;
    if (newWatch || restart || (fingerprint !== null && last.remarks !== fingerprint.remarks)) {
      // A new watch or changed host remarks needs a fresh view of every tail.
      threadTails.delete(group.key);
    }
    const reference = referenceOf(group);
    // Invalidate cached reads before using the newer fingerprint; clients receive no notification.
    if (fingerprint !== null || restart) yield* pullRequests.invalidate({ reference });
    const [detailRead, activityRead] = yield* Effect.all(
      [
        Effect.exit(pullRequests.detail({ ...reference, allowStale: false })),
        Effect.exit(
          plan.activity
            ? pullRequests.activity(reference, pending?.next ?? "conversation").pipe(Effect.asSome)
            : Effect.succeed(Option.none<ProviderChangeRequestActivity>()),
        ),
      ],
      { concurrency: 2 },
    );
    if (Exit.isFailure(detailRead)) {
      if (Cause.hasInterruptsOnly(detailRead.cause))
        return yield* Effect.failCause(detailRead.cause);
      if (!pending) lastReads.delete(group.key);
      const unended = yield* endMergedSnapshots(group);
      if (unended.targets.length === 0) {
        readFailures.delete(group.key);
        return;
      }
      const reason = providerFailureReason(detailRead.cause);
      if (reason === "rate-limited") return;
      // Transport and host failures can outlast the failure limit; keep the watch for recovery.
      if (reason === "failed") {
        readFailures.delete(group.key);
        return yield* Effect.failCause(detailRead.cause);
      }
      const failures = (readFailures.get(group.key) ?? 0) + 1;
      readFailures.set(group.key, failures);
      if (
        failures >= READ_FAILURE_LIMIT &&
        (yield* eachTarget(unended, (target) => giveUp(target, detailRead.cause)))
      ) {
        readFailures.delete(group.key);
      }
      return yield* Effect.failCause(detailRead.cause);
    }
    readFailures.delete(group.key);
    const detail = detailRead.value;
    for (const target of group.targets) {
      const life = lifeOf(target);
      const headSha = detail.headSha ?? life.headSha;
      const pushed = life.headSha !== null && headSha !== life.headSha;
      lives.set(lifeKey(target), {
        ...life,
        headSha,
        reads: life.reads + 1,
        ...(pushed
          ? { pushedAt: now, longestQuietMs: Math.max(life.longestQuietMs, now - life.pushedAt) }
          : {}),
      });
    }
    if (detail.state !== "open") {
      lastReads.delete(group.key);
      return yield* eachTarget(group, (target) => finished(group.key, target, detail));
    }

    // A failed comments read leaves remarks incomplete, so the next pass reads them again;
    // checks, head and conflicts from the detail still reach the evaluator.
    const readFailed = (cause: Cause.Cause<PullRequestService.PullRequestError>) => {
      threadTails.delete(group.key);
      if (providerFailureReason(cause) === "rate-limited") return Effect.void;
      if (pending) {
        const failures = pending.failures + 1;
        pending = failures >= CURSOR_FAILURE_LIMIT ? undefined : { ...pending, failures };
      }
      return logFailure("pull request watch activity read failed", { pullRequest: group.key })(
        cause,
      );
    };
    if (Exit.isFailure(activityRead)) yield* readFailed(activityRead.cause);
    const page = Exit.isSuccess(activityRead)
      ? Option.getOrUndefined(activityRead.value)
      : undefined;
    let remarks: ReadonlyArray<PullRequestComment> | null = null;
    // Fork: only a complete conversation read moves the 👍; its reactions come with the first page.
    let thumbsUp: ReadonlyArray<string> | null = null;
    let reread = false;
    let deferredThrough = last?.deferredThrough;
    // Only top-level remarks have continuation cursors. Missing threads require a fresh read.
    if (page && (!page.commentsTruncated || page.reviewThreadsTruncated === false)) {
      const next = page.nextRemarks;
      const stamp = fingerprint?.remarks ?? group.fingerprint;
      if (next && !pending) {
        pending = {
          // Without a host date, only timestamps already seen before this scan are safe.
          startedAt: Math.max(page.remarksReadAt ?? 0, deferredThrough ?? 0),
          failures: 0,
          fingerprint: stamp,
          next,
          seen: new Set(),
          comments: new Map(),
          reviewThreads: page.reviewThreads,
          reactions: page.reactions,
        };
      }
      // A cycle invalidates the scan. A fresh prefix can give us a usable cursor again.
      const cursor = [next?.commentsAfter, next?.reviewsAfter].join("\n");
      if (next && pending?.seen.has(cursor)) {
        pending = undefined;
      } else if (pending) {
        const since = Math.min(
          ...group.targets.map(({ watch }) => Date.parse(watch.remarksThrough)),
        );
        for (const comment of page.comments) {
          if (Date.parse(comment.editedAt ?? comment.createdAt) >= since) {
            pending.comments.set(comment.id, comment);
          }
        }
        if (next) {
          pending.seen.add(cursor);
          pending = { ...pending, next, failures: 0 };
        }
      }
      if (!next) {
        const result = yield* Effect.exit(
          readRemarks(
            group.key,
            reference,
            pending ? [...pending.comments.values()] : page.comments,
            pending?.reviewThreads ?? page.reviewThreads,
            now,
            fingerprint === null ? QUIET_REREAD_MS : FINGERPRINT_REREAD_MS,
          ),
        );
        if (Exit.isFailure(result)) yield* readFailed(result.cause);
        else if (result.value === null) pending = undefined;
        else remarks = result.value;
        if (remarks) thumbsUp = pullRequestThumbsUp(pending ?? page);
        if (pending && remarks) {
          // A newer tail must not advance past an edit to a page read in an earlier sweep.
          const { startedAt } = pending;
          const snapshot = remarks.filter((comment) => {
            const at = Date.parse(comment.editedAt ?? comment.createdAt);
            if (at <= startedAt) return true;
            deferredThrough = Math.max(deferredThrough ?? 0, at);
            return false;
          });
          reread = snapshot.length !== remarks.length || pending.fingerprint !== stamp;
          remarks = snapshot;
          pending = undefined;
        }
      }
    }
    // A fresh host read can still show the commit before the push. Leave those watches
    // unread so the next pass also fetches any remarks they missed.
    const targets = group.targets.filter(
      ({ watch }) =>
        watch.pushedAt === undefined ||
        watch.headSha === null ||
        (detail.headSha !== undefined && detail.headSha !== watch.headSha) ||
        now - Date.parse(watch.pushedAt) >= PUSH_GRACE_MS,
    );
    const running = detail.checks.some((check) => check.status === "pending");
    lastReads.set(group.key, {
      ...(pending && { pending }),
      ...(deferredThrough !== undefined && { deferredThrough }),
      detailAt: now,
      at:
        plan.activity || last === undefined
          ? (threadTails.get(group.key)?.fetchedAt ?? now)
          : last.at,
      fingerprint: group.fingerprint,
      // GitHub's rollup can miss approval changes until the workflow creates jobs.
      inFlight:
        detail.mergeability === "unknown" ||
        running ||
        detail.checks.some((check) => check.status === "action-required" && !check.placeholder),
      ...(running &&
        pullRequests.pollsChecks(detail.provider) && {
          pendingChecks: checksFingerprint(detail.checks),
        }),
      remarksComplete: plan.activity
        ? remarks !== null && !reread
        : (last?.remarksComplete ?? false),
      watches: new Set(targets.map(watchKey)),
      status: fingerprint?.status ?? null,
      remarks: fingerprint?.remarks ?? null,
    });
    yield* eachTarget({ ...group, targets }, (target) =>
      Effect.gen(function* () {
        const report = evaluatePullRequestWatch(target.watch, detail, remarks, thumbsUp, now);
        if (report.changes.length > 0) {
          return yield* wake(group.key, target, detail, remarks, thumbsUp, report, now);
        }
        if (!watchesEqual(report.next, target.watch)) yield* record(target, report.next);
      }),
    );
  });

  const pollChecks = Effect.fn("PullRequestWatchReactor.pollChecks")(function* (group: WatchGroup) {
    const last = lastReads.get(group.key);
    if (
      last?.pendingChecks === undefined ||
      !group.targets.some(({ watch }) => watch.checksPending)
    )
      return;
    // GitLab's fingerprint sees pipeline changes before its cached detail and checks expire.
    if (last.status !== null) {
      const fingerprint = yield* fingerprintOf(group);
      if (fingerprint === "paused" || fingerprint?.status === last.status) return;
      if (fingerprint !== null) return yield* readGroup(group, fingerprint);
    }
    const reference = referenceOf(group);
    const result = yield* pullRequests.checks(reference);
    if (
      !result ||
      (result.state === "open" && checksFingerprint(result.checks) === last.pendingChecks)
    )
      return;
    // Check results carry no head SHA. Confirm the transition against fresh detail before waking.
    yield* pullRequests.invalidate({ reference });
    yield* readGroup(group, null);
  });

  const inBackgroundVcs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(VcsProcess.Background, true),
      Effect.provideService(VcsProcess.BackgroundGitWork, true),
    );
  const runPass = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    passes.withPermit(inBackgroundVcs(effect));

  // Each trigger names its own span.
  const pass = Effect.fnUntraced(function* (trigger: "sweep" | "checks" | { pullRequest: string }) {
    if (
      trigger === "checks" &&
      !lastReads.values().some((read) => read.pendingChecks !== undefined)
    ) {
      return;
    }
    held.clear();
    const threads = yield* projections.getThreadsWithPullRequests(undefined, {
      watchCandidatesOnly: true,
    });
    const targets = threads.flatMap((thread) =>
      visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((link) =>
        link.watch === undefined ||
        (typeof trigger === "object" && threadPullRequestKeyOf(link) !== trigger.pullRequest)
          ? []
          : [{ thread, link, watch: link.watch }],
      ),
    );
    if (trigger === "sweep") {
      const present = new Set(targets.map(lifeKey));
      yield* Effect.forEach(
        [...lives].filter(([key]) => !present.has(key)),
        ([key, life]) => reportEnd(key, life, "stopped"),
        { discard: true },
      );
    }
    const byPullRequest = new Map<string, Array<WatchTarget>>();
    const ending: Array<readonly [WatchTarget, WatchEndReason]> = [];
    for (const target of targets) {
      // Group by project because checkout access differs; one failure must not end another project's watches.
      const key = `${target.thread.projectId} ${threadPullRequestKeyOf(target.link)}`;
      if (trigger === "checks") {
        const last = lastReads.get(key);
        if (last?.pendingChecks === undefined || !last.watches.has(watchKey(target))) continue;
      }
      lifeOf(target);
      const reason = endsWithoutRead(target);
      if (reason !== undefined) {
        ending.push([target, reason]);
        continue;
      }
      // The watch must survive a failed handoff, but it cannot wake the source during the move.
      if (target.thread.handoff?.state === "departing") continue;
      byPullRequest.set(key, [...(byPullRequest.get(key) ?? []), target]);
    }
    const groups = [...byPullRequest].map(([key, members]): WatchGroup => ({
      key,
      targets: members,
      fingerprint: [...new Set(members.map(snapshotFingerprint))].toSorted().join("\n"),
    }));
    if (trigger === "sweep") {
      currentGroups = groups;
      for (const cache of [readFailures, lastReads, threadTails]) {
        for (const key of cache.keys()) if (!byPullRequest.has(key)) cache.delete(key);
      }
    }
    yield* Effect.forEach(
      ending,
      ([target, reason]) =>
        record(target, null).pipe(
          Effect.tap(() => ended(target, reason)),
          Effect.catchCause(
            logFailure("pull request watch stop failed", {
              threadId: target.thread.id,
              pullRequest: threadPullRequestKeyOf(target.link),
            }),
          ),
        ),
      { discard: true },
    );
    const groupRead = sendHeldAfterReads(groups);
    if (trigger === "checks") {
      return yield* Effect.forEach(
        groups,
        (group) =>
          pollChecks(group).pipe(
            Effect.catchCause(
              logFailure("pull request watch checks failed", { pullRequest: group.key }),
            ),
            Effect.andThen(groupRead(group)),
          ),
        { concurrency: GROUP_READS, discard: true },
      );
    }
    // Every fingerprint is asked for at once so the host can batch them, and each group reads
    // as soon as its own answer lands rather than waiting on the slowest host.
    const reads = yield* Semaphore.make(GROUP_READS);
    yield* Effect.forEach(
      groups,
      (group) =>
        // The host just reported a change, so a cached fingerprint may predate it.
        (trigger === "sweep"
          ? Effect.void
          : pullRequests.invalidate({ reference: referenceOf(group) })
        ).pipe(
          Effect.andThen(fingerprintOf(group)),
          Effect.tap((fingerprint) => {
            const last = lastReads.get(group.key);
            // Open pull request views refresh only when the host state moved.
            return trigger !== "sweep" &&
              fingerprint !== null &&
              fingerprint !== "paused" &&
              (last === undefined ||
                last.status !== fingerprint.status ||
                last.remarks !== fingerprint.remarks)
              ? pullRequests.invalidate({ reference: referenceOf(group) }, { notifyReaders: true })
              : Effect.void;
          }),
          Effect.flatMap((fingerprint) =>
            fingerprint === "paused"
              ? endMergedSnapshots(group).pipe(Effect.asVoid)
              : reads.withPermit(
                  readGroup(group, fingerprint).pipe(
                    Effect.catchCause(
                      logFailure("pull request watch check failed", { pullRequest: group.key }),
                    ),
                  ),
                ),
          ),
          Effect.andThen(groupRead(group)),
        ),
      { concurrency: "unbounded", discard: true },
    );
  }, runPass);

  const sweepPass = pass("sweep").pipe(
    Effect.catchCause(logFailure("pull request watch sweep failed", {})),
    Effect.withSpan("PullRequestWatchReactor.sweep"),
  );
  // Each watched pull request resolves its project, so one sweep reads the project list once.
  const sweep = pullRequests.withSharedProjectReads(sweepPass);

  const pullRequestOf = (group: WatchGroup) => threadPullRequestKeyOf(group.targets[0]!.link);

  const readOnChange = (pullRequest: string) =>
    pass({ pullRequest }).pipe(
      Effect.catchCause(logFailure("pull request watch change read failed", { pullRequest })),
      Effect.withSpan("PullRequestWatchReactor.readOnChange"),
    );

  // A full read, since an unchanged fingerprint or snapshot would otherwise skip the detail.
  const readThreadWatches = (threadId: ThreadId) =>
    projections.getThreadsWithPullRequests(threadId).pipe(
      Effect.flatMap((threads) =>
        Effect.forEach(
          threads.flatMap((thread) =>
            visibleThreadPullRequests(thread.pullRequests ?? [])
              .filter((link) => link.watch !== undefined)
              .map((link) => [thread.projectId, threadPullRequestKeyOf(link)] as const),
          ),
          ([projectId, pullRequest]) =>
            // After any pass in flight, which could record a read from before the merge.
            passes
              .withPermit(Effect.sync(() => lastReads.delete(`${projectId} ${pullRequest}`)))
              .pipe(Effect.andThen(readOnChange(pullRequest))),
          { discard: true },
        ),
      ),
      Effect.catchCause(logFailure("pull request watch read after a merge failed", { threadId })),
    );

  const start: PullRequestWatchReactor["Service"]["start"] = Effect.fn(
    "PullRequestWatchReactor.start",
  )(function* () {
    // Reading a thread's watches as its agent's merge or close ends lets them end at once.
    const agentReads = yield* FiberMap.make<string>();
    const finished = new Set<string>();
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) => {
        if (event.type === "run.updated") {
          // A run can stop before its command reports that it ended.
          const commands = agentEnds.get(event.threadId);
          if (commands === undefined || !isTerminalRunStatus(event.payload.status)) {
            return Effect.void;
          }
          for (const id of commands.keys()) if (!finished.has(id)) commands.delete(id);
          if (commands.size === 0) agentEnds.delete(event.threadId);
          return Effect.void;
        }
        if (event.type !== "turn-item.updated") return Effect.void;
        const item = event.payload;
        if (finished.has(item.id)) return Effect.void;
        const closes =
          item.type === "command_execution"
            ? isChangeRequestCloseCommand(item.input)
              ? changeRequestsClosedBy(item.input)
              : undefined
            : item.type === "dynamic_tool"
              ? changeRequestsMergedByTool(item.toolName, item.input)
              : undefined;
        if (closes === undefined) {
          // An update can reveal `auto` after an earlier one, without the input, counted it.
          const commands = agentEnds.get(event.threadId);
          if (commands?.delete(item.id) === true && commands.size === 0) {
            agentEnds.delete(event.threadId);
          }
          return Effect.void;
        }
        const commands = agentEnds.get(event.threadId) ?? new Map();
        agentEnds.set(event.threadId, commands);
        // Some providers report a command that failed as completed.
        const succeeded =
          item.status === "completed" &&
          !(item.type === "command_execution"
            ? commandIndicatesFailure(item)
            : item.type === "dynamic_tool" &&
              compactDynamicToolOutput(item.output, item.toolName)?.isError === true);
        commands.set(item.id, { named: closes, succeeded });
        if (isOrchestrationV2WorkActive(item.status)) return Effect.void;
        finished.add(item.id);
        const done = Effect.sync(() => {
          commands.delete(item.id);
          if (commands.size === 0 && agentEnds.get(event.threadId) === commands) {
            agentEnds.delete(event.threadId);
          }
        });
        return Effect.andThen(
          succeeded ? Effect.void : done,
          FiberMap.run(
            agentReads,
            item.id,
          )(readThreadWatches(event.threadId).pipe(Effect.ensuring(done))),
        );
      }).pipe(Effect.catchCause(logFailure("pull request watch command stream failed", {}))),
    );
    // One feed per pull request: the host keeps one subscription per pull request and account.
    const feeds = yield* FiberMap.make<string>();
    const follow = Effect.gen(function* () {
      const wanted = new Map(currentGroups.map((group) => [pullRequestOf(group), group]));
      const stale = Array.from(feeds, ([pullRequest]) => pullRequest).filter(
        (pullRequest) => !wanted.has(pullRequest),
      );
      yield* Effect.forEach(stale, (pullRequest) => FiberMap.remove(feeds, pullRequest), {
        discard: true,
      });
      for (const [pullRequest, group] of wanted) {
        if (yield* FiberMap.has(feeds, pullRequest)) continue;
        // An ended feed restarts here, so a host that refused it is asked again each sweep.
        const feed = yield* inBackgroundVcs(pullRequests.changes(referenceOf(group)));
        yield* FiberMap.run(
          feeds,
          pullRequest,
        )(
          inBackgroundVcs(
            feed.pipe(
              // A review sends an event per comment; those landing during a read make one more.
              Stream.buffer({ capacity: 1, strategy: "sliding" }),
              Stream.runForEach(() => readOnChange(pullRequest)),
            ),
          ),
        );
      }
    });
    // A watch's first read is its baseline, so it reads now: CI that finishes before the next
    // sweep would otherwise be taken as old news and never wake the thread. A push or rerun
    // clears a watch's checks answer, and its queued wakes wait for the read that sets it again.
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) => {
        if (event.type !== "thread.pull-request-synced") return Effect.void;
        const unread = visibleThreadPullRequests(event.payload.pullRequests ?? []).flatMap((link) =>
          link.watch === undefined ||
          (lives.has(lifeKeyOf(event.threadId, link, link.watch)) &&
            link.watch.checksPending !== undefined)
            ? []
            : [threadPullRequestKeyOf(link)],
        );
        return Effect.forEach(new Set(unread), readOnChange, { discard: true });
      }).pipe(Effect.catchCause(logFailure("pull request watch event stream failed", {}))),
    );
    yield* forkParked(
      pullRequests
        .withSharedProjectReads(pass("checks"))
        .pipe(
          Effect.catchCause(logFailure("pull request watch checks pass failed", {})),
          Effect.withSpan("PullRequestWatchReactor.checks"),
          Effect.delay(CHECKS_INTERVAL),
          Effect.forever,
        ),
    );
    yield* forkParked(
      // Feeds resolve their projects inside the sweep's shared reads, before they fork.
      pullRequests
        .withSharedProjectReads(Effect.andThen(sweepPass, follow))
        .pipe(Effect.repeat(Schedule.spaced(`${SWEEP_MINUTES} minutes`)), Effect.asVoid),
    );
  });

  return { start, sweep } satisfies PullRequestWatchReactor["Service"];
});

/** @public */
export const makeFromSource = Effect.flatMap(PullRequestWatchSource, makeWithSource);

/** @public */
export const make = Effect.flatMap(PullRequestService.PullRequestService, makeWithSource);

export const layer = Layer.effect(PullRequestWatchReactor, make);
