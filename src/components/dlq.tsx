import type { DeliveryRecord } from "../db/notifications";
import type {
  DeliveryChannel,
  DeliveryStatus,
  NotificationKind,
} from "../domain/notification";
import { MAX_DELIVERY_ATTEMPTS } from "../domain/notification";
import { formatInstant, notificationKindLabel } from "./inbox";

/**
 * The deliveries/DLQ view (M4 Phase 3, PLAN §8: "renders attempt counts and
 * the DLQ") — presentation only, same contract as `inbox.tsx`: resolved props,
 * no client state, no next/* runtime APIs, renderable to static markup on the
 * Vitest node lane.
 *
 * The route (`src/app/t/[tenantId]/dlq`) authorizes via authorizeAdmin (the
 * owner-visible surface), reads listTenantDeliveries and passes each row down.
 * The manual-retry button appears EXACTLY where the pure machine would honor
 * it (`applyDelivery`'s manualRetry reopens failed/retrying/dead; pending and
 * delivered absorb it) — the server action re-runs the machine regardless, so
 * a stale click is an honest no-op, never a double effect (dedupe key).
 */

export interface DlqRowView {
  id: string;
  kind: NotificationKind;
  channel: DeliveryChannel;
  state: DeliveryStatus;
  attempts: number;
  lastError: string | null;
  nextAttemptAtLabel: string | null;
  title: string;
  body: string;
  /** Shown to tenant admins only (the view is admin-authorized). */
  recipientUserId: string;
  createdAtLabel: string;
  /** true ⇔ the machine's manualRetry would reopen this row. */
  canRetry: boolean;
}

/** The states `applyDelivery`'s `manualRetry` reopens (failed/retrying/dead;
 *  pending absorbs as "already queued", delivered is terminal-success). The
 *  button renders exactly where the machine would honor it — the action
 *  re-runs the machine anyway, so a stale click is an honest no-op. */
export function canManualRetry(state: DeliveryStatus): boolean {
  return state === "failed" || state === "retrying" || state === "dead";
}

/** Map one delivery row to its view — the single narrowing point between the
 *  DB service and the presentational components (same convention as the inbox
 *  route's toRowView, kept here so the node lane can test it). */
export function dlqRowViewFrom(record: DeliveryRecord): DlqRowView {
  return {
    id: record.id,
    kind: record.kind,
    channel: record.channel,
    state: record.state,
    attempts: record.attempts,
    lastError: record.lastError,
    nextAttemptAtLabel:
      record.nextAttemptAt !== null ? formatInstant(record.nextAttemptAt) : null,
    title: String(record.payload.title ?? ""),
    body: String(record.payload.body ?? ""),
    recipientUserId: record.userId,
    createdAtLabel: formatInstant(record.createdAt),
    canRetry: canManualRetry(record.state),
  };
}

const STATE_LABELS: Record<DeliveryStatus, string> = {
  pending: "Pending",
  delivered: "Delivered",
  failed: "Failed",
  retrying: "Retrying",
  dead: "Dead (DLQ)",
};

const CHANNEL_LABELS: Record<DeliveryChannel, string> = {
  in_app: "Inbox",
  web_push: "Web push",
  email: "Email",
};

export function deliveryStateLabel(state: DeliveryStatus): string {
  return STATE_LABELS[state] ?? state;
}

export function channelLabel(channel: DeliveryChannel): string {
  return CHANNEL_LABELS[channel] ?? channel;
}

export interface DlqRowProps {
  row: DlqRowView;
  tenantId: string;
  /** The admin-only redelivery action (server function passed down by the route). */
  redeliverAction: (formData: FormData) => Promise<void>;
}

/** One delivery row: state/channel chips, payload preview, attempt history
 *  and (where the machine would honor it) the manual-retry form. */
export function DlqRow({ row, tenantId, redeliverAction }: DlqRowProps) {
  return (
    <li
      className="rounded-lg border border-black/10 p-3 dark:border-white/15"
      data-testid="dlq-row"
      data-delivery-id={row.id}
      data-state={row.state}
      data-channel={row.channel}
      data-kind={row.kind}
    >
      <div className="flex flex-wrap items-baseline gap-2">
        <p className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
          {notificationKindLabel(row.kind)} · {channelLabel(row.channel)}
        </p>
        <p
          className={
            row.state === "dead" || row.state === "failed"
              ? "rounded-full bg-red-500/10 px-2 py-0.5 text-xs font-medium text-red-700 dark:text-red-300"
              : "rounded-full bg-black/5 px-2 py-0.5 text-xs dark:bg-white/10"
          }
        >
          {deliveryStateLabel(row.state)}
        </p>
        <p className="ml-auto font-mono text-xs text-zinc-500 dark:text-zinc-400">
          {row.createdAtLabel}
        </p>
      </div>

      <p className="mt-1 text-sm font-medium">{row.title}</p>
      <p className="mt-0.5 text-sm text-zinc-500 dark:text-zinc-400">{row.body}</p>

      <p className="mt-2 font-mono text-xs text-zinc-500 dark:text-zinc-400">
        recipient {row.recipientUserId.slice(0, 8)}… · attempts {row.attempts}/
        {MAX_DELIVERY_ATTEMPTS}
        {row.nextAttemptAtLabel !== null
          ? ` · next ${row.nextAttemptAtLabel}`
          : ""}
      </p>
      {row.lastError !== null ? (
        <p
          className="mt-1 break-words font-mono text-xs text-red-700 dark:text-red-300"
          data-testid="dlq-last-error"
        >
          {row.lastError}
        </p>
      ) : null}

      {row.canRetry ? (
        <form action={redeliverAction} className="mt-2">
          <input type="hidden" name="tenantId" value={tenantId} />
          <input type="hidden" name="deliveryId" value={row.id} />
          <button
            type="submit"
            data-testid="dlq-retry"
            className="rounded-full bg-black/5 px-2 py-0.5 text-xs hover:bg-black/10 dark:bg-white/10 dark:hover:bg-white/15"
          >
            Retry delivery
          </button>
        </form>
      ) : null}
    </li>
  );
}

export interface DlqListProps {
  rows: readonly DlqRowView[];
  deadCount: number;
  failedCount: number;
  tenantId: string;
  redeliverAction: (formData: FormData) => Promise<void>;
}

/** The full deliveries table with the DLQ headline counts. */
export function DlqList({
  rows,
  deadCount,
  failedCount,
  tenantId,
  redeliverAction,
}: DlqListProps) {
  return (
    <section data-testid="dlq-list" data-dead-count={deadCount} data-failed-count={failedCount}>
      <p className="mb-3 text-sm text-zinc-500 dark:text-zinc-400" data-testid="dlq-summary">
        {rows.length} deliveries · {deadCount} dead · {failedCount} failed
      </p>
      {rows.length === 0 ? (
        <p className="text-sm">No deliveries yet — they appear here as events fire.</p>
      ) : (
        <ul className="grid gap-2">
          {rows.map((row) => (
            <DlqRow
              key={row.id}
              row={row}
              tenantId={tenantId}
              redeliverAction={redeliverAction}
            />
          ))}
        </ul>
      )}
    </section>
  );
}