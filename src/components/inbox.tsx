import type { NotificationKind } from "../domain/notification";

/**
 * The notification inbox (M4 Phase 1) — presentation only, same contract as
 * `week-grid.tsx`: plain Server Components with fully-resolved props, no client
 * state and no next/* runtime APIs, so they render on the server AND are
 * unit-testable by static-markup rendering on the Vitest node lane.
 *
 * The route (`src/app/t/[tenantId]/inbox`) resolves the actor via the authz
 * chokepoint, reads listInbox/countUnread, maps each row to an `InboxRowView`
 * and passes the two server actions down as props.
 */

/** One rendered notification (pre-projected from a DeliveryRecord). */
export interface InboxRowView {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  createdAtLabel: string;
  unread: boolean;
}

/** Short human label per domain vocabulary entry (PLAN §11: fictional-neutral
 *  copy, no real names/addresses anywhere in user-facing text). */
const KIND_LABELS: Record<NotificationKind, string> = {
  notice_started: "Notice open",
  approval_requested: "Approval needed",
  reminder: "Reminder",
  booking_confirmed: "Confirmed",
  booking_cancelled: "Cancelled",
  booking_declined: "Declined",
  booking_expired: "Expired",
  draft_turn_open: "Draft turn open",
  draft_picked: "Pick recorded",
  draft_expired: "Turn expired",
  draft_rejected: "Pick rejected",
};

export function notificationKindLabel(kind: NotificationKind): string {
  return KIND_LABELS[kind] ?? kind;
}

/** Deterministic UTC timestamp label (no locale/timezone surprises between
 *  server render and any later hydration comparison). */
export function formatInstant(instant: Date | string): string {
  const date = typeof instant === "string" ? new Date(instant) : instant;
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export interface InboxItemProps {
  row: InboxRowView;
  /** The viewer-scoped read-receipt action (server function passed down by
   *  the route; renders as the form's action attribute). */
  markReadAction: (formData: FormData) => Promise<void>;
  tenantId: string;
}

/** One notification row: kind chip, composed text, timestamp, unread marker
 *  and its own read-receipt form (works without JavaScript — progressive
 *  enhancement by design). */
export function InboxItem({ row, markReadAction, tenantId }: InboxItemProps) {
  return (
    <li
      className="rounded-lg border border-black/10 p-3 dark:border-white/15"
      data-testid="inbox-item"
      data-delivery-id={row.id}
      data-kind={row.kind}
      data-unread={row.unread ? "true" : "false"}
    >
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
          {notificationKindLabel(row.kind)}
        </p>
        <p className="font-mono text-xs text-zinc-500 dark:text-zinc-400">
          {row.createdAtLabel}
        </p>
      </div>
      <p
        className={
          row.unread
            ? "mt-1 text-sm font-semibold"
            : "mt-1 text-sm font-normal text-zinc-600 dark:text-zinc-300"
        }
      >
        {row.unread ? (
          <span aria-hidden="true" className="mr-1 text-blue-600 dark:text-blue-400">
            ●
          </span>
        ) : null}
        {row.title}
      </p>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">{row.body}</p>
      {row.unread ? (
        <form action={markReadAction} className="mt-2">
          <input type="hidden" name="tenantId" value={tenantId} />
          <input type="hidden" name="deliveryId" value={row.id} />
          <button
            type="submit"
            className="rounded-full bg-black/5 px-2 py-0.5 text-xs hover:bg-black/10 dark:bg-white/10 dark:hover:bg-white/15"
          >
            Mark read
          </button>
        </form>
      ) : null}
    </li>
  );
}

export interface InboxListProps {
  rows: readonly InboxRowView[];
  unreadCount: number;
  tenantId: string;
  markReadAction: (formData: FormData) => Promise<void>;
  markAllAction: (formData: FormData) => Promise<void>;
}

/** The full inbox list: unread badge, mark-all control, empty state. */
export function InboxList({
  rows,
  unreadCount,
  tenantId,
  markReadAction,
  markAllAction,
}: InboxListProps) {
  return (
    <section data-testid="inbox-list" data-unread-count={unreadCount}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <p
          className="text-sm text-zinc-500 dark:text-zinc-400"
          data-testid="unread-badge"
        >
          {unreadCount > 0
            ? `${unreadCount} unread`
            : "You're all caught up."}
        </p>
        {unreadCount > 0 ? (
          <form action={markAllAction}>
            <input type="hidden" name="tenantId" value={tenantId} />
            <button
              type="submit"
              className="rounded-full bg-black/5 px-2 py-0.5 text-xs hover:bg-black/10 dark:bg-white/10 dark:hover:bg-white/15"
            >
              Mark all read
            </button>
          </form>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <p className="text-sm">Nothing yet — notifications will appear here.</p>
      ) : (
        <ul className="grid gap-2">
          {rows.map((row) => (
            <InboxItem
              key={row.id}
              row={row}
              tenantId={tenantId}
              markReadAction={markReadAction}
            />
          ))}
        </ul>
      )}
    </section>
  );
}