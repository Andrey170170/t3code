import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class TurnItemPositionStoreError extends Schema.TaggedError<TurnItemPositionStoreError>()(
  "TurnItemPositionStoreError",
  {
    threadId: ThreadId,
    turnItemId: TurnItemId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isTurnItemPositionStoreError = Schema.is(TurnItemPositionStoreError);

/** Positions per band. A run's items share one band, so they stay together on the timeline. */
const BAND_SIZE = 1_000_000;

/** The band a position belongs to. */
export const positionBand = (ordinal: number) => Math.floor(ordinal / BAND_SIZE);

/** Hints from the caller's batch, whose earlier items are not projected yet. */
export interface TurnItemPositionHints {
  /** The run's ordinal, when the batch creates or updates the run. */
  readonly runOrdinal?: number;
  /** The band an earlier item of the same run took in this batch. */
  readonly runBand?: number;
}

export interface TurnItemPositionStoreV2Shape {
  readonly allocate: (
    input: {
      readonly threadId: ThreadId;
      readonly turnItemId: TurnItemId;
      readonly runId: RunId | null;
      // `run_start` takes the run's unused first slot, ahead of its items, and appends once it is taken.
      // `newest_run` places background questions after the last run that started.
      readonly placement?: "append" | "run_start" | "newest_run";
      // Keep an existing position even when it lies outside the run's band.
      readonly keepExisting?: boolean;
      // Move an existing position to the end of its run's band.
      readonly moveToEnd?: boolean;
    } & TurnItemPositionHints,
  ) => Effect.Effect<number, TurnItemPositionStoreError>;
  readonly normalize: (
    item: OrchestrationV2TurnItem,
    hints?: TurnItemPositionHints,
    moveToEnd?: boolean,
  ) => Effect.Effect<OrchestrationV2TurnItem, TurnItemPositionStoreError>;
}

export class TurnItemPositionStoreV2 extends Context.Service<
  TurnItemPositionStoreV2,
  TurnItemPositionStoreV2Shape
>()("t3/orchestration-v2/TurnItemPositionStore/TurnItemPositionStoreV2") {}

// The run's band: the batch's hint, else its other placed items' band, else the next free band
// (never below its ordinal). Items without a run use band 0. 1000000 is BAND_SIZE.
const bandOf = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly turnItemId: TurnItemId;
    readonly runId: RunId | null;
    readonly runOrdinal: number | undefined;
    readonly runBand: number | undefined;
  },
) => sql`
  SELECT CASE WHEN ${input.runId} IS NULL THEN 0 ELSE COALESCE(
    CAST(${input.runBand ?? null} AS INTEGER),
    (
      -- Positions, not projected ordinals: databases upgraded through the V2
      -- migration kept provider ordinals on projected items.
      SELECT MIN(position.ordinal)
      FROM orchestration_v2_projection_turn_items AS item
      JOIN orchestration_v2_turn_item_positions AS position
        ON position.thread_id = item.thread_id
        AND position.turn_item_id = item.turn_item_id
      WHERE item.thread_id = ${input.threadId}
        AND item.run_id = ${input.runId}
        AND item.turn_item_id != ${input.turnItemId}
        -- A queued message holds its submission slot, not its run's band.
        AND NOT (item.type = 'user_message' AND item.status = 'pending')
    ) / 1000000,
    MAX(
      COALESCE(
        CAST(${input.runOrdinal ?? null} AS INTEGER),
        (
          SELECT ordinal
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${input.threadId} AND run_id = ${input.runId}
        ),
        0
      ),
      COALESCE(
        (
          -- The run's own queued messages use no band yet: a steer placed as the run's
          -- first item must not push the run's later items past it.
          SELECT MAX(position.ordinal)
          FROM orchestration_v2_turn_item_positions AS position
          LEFT JOIN orchestration_v2_projection_turn_items AS item
            ON item.thread_id = position.thread_id
            AND item.turn_item_id = position.turn_item_id
          WHERE position.thread_id = ${input.threadId}
            AND NOT COALESCE(
              item.run_id = ${input.runId}
                AND item.type = 'user_message'
                AND item.status = 'pending',
              false
            )
        ) / 1000000 + 1,
        0
      )
    )
  ) END AS value
`;

/**
 * Shared by standalone allocations and complete provider mutations, all inside SQLite. A run
 * takes the next unused band at its first item, so the timeline follows start order: a queued
 * run that starts late, and a message steered into it, land at the bottom.
 */
export function preparePosition(
  sql: SqlClient.SqlClient,
  {
    threadId,
    turnItemId,
    runId,
    runOrdinal,
    runBand,
    placement,
    keepExisting,
    moveToEnd,
  }: Parameters<TurnItemPositionStoreV2Shape["allocate"]>[0],
) {
  // A run can jump the queue, so its ordinal need not match its position on the timeline.
  const band =
    placement === "newest_run"
      ? sql`
          SELECT COALESCE(MAX(position.ordinal) / 1000000, 0) AS value
          FROM orchestration_v2_turn_item_positions AS position
          JOIN orchestration_v2_projection_turn_items AS item
            ON item.thread_id = position.thread_id AND item.turn_item_id = position.turn_item_id
          JOIN orchestration_v2_projection_runs AS run
            ON run.thread_id = item.thread_id AND run.run_id = item.run_id
          WHERE position.thread_id = ${threadId} AND run.status <> 'queued'
            AND NOT (item.type = 'user_message' AND item.status = 'pending')
        `
      : bandOf(sql, { threadId, turnItemId, runId, runOrdinal, runBand });
  const bounds = sql`WITH bounds AS (SELECT value * 1000000 AS base FROM (${band}))`;
  const position = sql<{
    readonly ordinal: number;
  }>`SELECT ordinal FROM orchestration_v2_turn_item_positions
    WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}`;
  const lo = sql`(SELECT base FROM bounds)`;
  const range = sql`thread_id = ${threadId} AND ordinal BETWEEN ${lo} AND ${lo}+999999`;
  const last = sql`(SELECT MAX(ordinal) FROM orchestration_v2_turn_item_positions WHERE ${range})`;
  const next = sql`COALESCE(${last},${lo})+1`;
  const allocate =
    placement === "run_start"
      ? sql`CASE WHEN EXISTS(SELECT 1 FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId} AND ordinal = ${lo}) THEN ${next} ELSE ${lo} END`
      : next;
  const writes = [];
  if (moveToEnd || (!keepExisting && runId !== null)) {
    // Only an item that was queued, changed run, or is new in this batch can sit outside its
    // run's band: a steer that missed its turn moves into the run it starts.
    writes.push(sql`${bounds} UPDATE orchestration_v2_turn_item_positions
      SET ordinal = (${allocate})
      WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId} AND ${
        moveToEnd
          ? sql`ordinal IS NOT ${last}`
          : sql`ordinal NOT BETWEEN ${lo} AND ${lo}+999999 AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items AS item
              WHERE item.thread_id = ${threadId} AND item.turn_item_id = ${turnItemId}
                AND item.status IS NOT 'pending' AND item.run_id IS ${runId})`
      }`);
  }
  writes.push(sql`${bounds} INSERT INTO orchestration_v2_turn_item_positions(thread_id,turn_item_id,ordinal)
    SELECT ${threadId},${turnItemId},(${allocate}) WHERE NOT EXISTS (${position})`);
  return { writes, position, ordinal: sql`(${position})` };
}

export const positionInput = (
  item: OrchestrationV2TurnItem,
  hints: TurnItemPositionHints,
  moveToEnd: boolean,
): Parameters<TurnItemPositionStoreV2Shape["allocate"]>[0] => ({
  threadId: item.threadId,
  turnItemId: item.id,
  runId: item.runId,
  // Queued steers keep their submission order until their run starts (see Orchestrator).
  keepExisting: item.status === "pending",
  moveToEnd,
  ...hints,
  // A request that belongs to no run, its reply, and a failed delivery of that reply are
  // news. Clients would take a position ahead of the first run for history they have not
  // loaded, and drop it.
  ...(item.runId === null &&
  item.nodeId !== null &&
  (item.type === "approval_request" ||
    item.type === "user_input_request" ||
    item.type === "user_message" ||
    item.type === "error")
    ? { placement: "newest_run" as const }
    : {}),
});

export const layer: Layer.Layer<TurnItemPositionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  TurnItemPositionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const allocate: TurnItemPositionStoreV2Shape["allocate"] =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(
        function* (input) {
          const { threadId, turnItemId } = input;
          const { writes, position } = preparePosition(sql, input);
          const results = yield* sql.batch([...writes, position] as const);
          const ordinal = (results.at(-1)?.[0] as { readonly ordinal: number } | undefined)
            ?.ordinal;
          if (ordinal === undefined) {
            return yield* new TurnItemPositionStoreError({
              threadId,
              turnItemId,
              cause: "Position allocation returned no row.",
            });
          }
          return ordinal;
        },
        (effect, { threadId, turnItemId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isTurnItemPositionStoreError(cause)
                ? cause
                : new TurnItemPositionStoreError({ threadId, turnItemId, cause }),
            ),
          ),
      );

    return TurnItemPositionStoreV2.of({
      allocate,
      // Per-event normalization shares the enclosing orchestration span.
      normalize: Effect.fnUntraced(function* (item, hints = {}, moveToEnd = false) {
        return yield* allocate(positionInput(item, hints, moveToEnd)).pipe(
          Effect.map((ordinal) => (item.ordinal === ordinal ? item : { ...item, ordinal })),
        );
      }),
    });
  }),
);
