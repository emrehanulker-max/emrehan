import { formatTryKurus } from "../domain/financeEngine";
import type { Card, Statement } from "../domain/types";

export type DueReminderOffsetDays = 3 | 1 | 0;

export interface DueReminderItem {
  identifier: string;
  statementId: string;
  cardId: string;
  dueDate: string;
  daysBeforeDue: DueReminderOffsetDays;
  triggerAt: Date;
  triggerIso: string;
  title: string;
  body: string;
}

export interface ExpoNotificationsAdapter {
  getPermissionsAsync(): Promise<{ status: string }>;
  requestPermissionsAsync(): Promise<{ status: string }>;
  getAllScheduledNotificationsAsync(): Promise<Array<{ identifier: string }>>;
  cancelScheduledNotificationAsync(identifier: string): Promise<void>;
  scheduleNotificationAsync(request: {
    identifier?: string;
    content: {
      title?: string | null;
      body?: string | null;
      sound?: boolean | string;
      data?: Record<string, unknown>;
    };
    trigger: {
      type: "date";
      date: Date | number;
    };
  }): Promise<string>;
}

export interface SyncNotificationsOptions {
  now?: Date;
  platformOS?: string;
  notificationsModule?: ExpoNotificationsAdapter;
}

export interface SyncNotificationsResult {
  scheduled: number;
  canceled: number;
  skippedReason?: "web" | "non-ios" | "permission_denied";
  items: DueReminderItem[];
}

const REMINDER_PREFIX = "kartpilot-due-";
const REMINDER_OFFSETS: readonly DueReminderOffsetDays[] = [3, 1, 0];

function parseIsoCalendarParts(
  isoDate: string,
): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) {
    return null;
  }
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function buildReminderCopy(
  offsetDays: DueReminderOffsetDays,
  cardLabel: string,
  dueDate: string,
  remainingDebtKurus: number,
  remainingMinKurus: number,
): { title: string; body: string } {
  const debtStr = formatTryKurus(remainingDebtKurus);
  const minStr = formatTryKurus(remainingMinKurus);
  if (offsetDays === 3) {
    return {
      title: "Son Ödemeye 3 Gün Kaldı",
      body: `${cardLabel} son ödeme tarihi ${dueDate}. Kalan borç: ${debtStr} (Asgari: ${minStr}).`,
    };
  }
  if (offsetDays === 1) {
    return {
      title: "Yarın Son Ödeme Günü",
      body: `${cardLabel} ekstreniz yarın (${dueDate}) son. Kalan borç: ${debtStr} (Asgari: ${minStr}).`,
    };
  }
  return {
    title: "Bugün Son Ödeme Günü!",
    body: `${cardLabel} için son ödeme günü bugün. Kalan borç: ${debtStr} (Asgari: ${minStr}).`,
  };
}

/**
 * Pure schedule builder producing 09:00 local-time reminders for 3 days before,
 * 1 day before, and the morning of each unpaid statement's due date.
 */
export function buildDueReminderSchedule(
  statements: readonly Statement[],
  cards: readonly Card[],
  now: Date = new Date(),
): DueReminderItem[] {
  const cardById = new Map<string, Card>();
  for (const card of cards) {
    cardById.set(card.id, card);
  }

  const reminders: DueReminderItem[] = [];
  const nowMs = now.getTime();

  for (const stmt of statements) {
    if (stmt.status === "paid" || stmt.remaining_statement_debt_kurus <= 0) {
      continue;
    }
    if (!stmt.due_date) {
      continue;
    }
    const parts = parseIsoCalendarParts(stmt.due_date);
    if (!parts) {
      continue;
    }

    const card = cardById.get(stmt.card_id);
    const cardLabel = card
      ? `${card.bank_name} ${card.card_alias}`
      : "Kredi Kartı";

    for (const offsetDays of REMINDER_OFFSETS) {
      const triggerAt = new Date(
        parts.year,
        parts.month - 1,
        parts.day - offsetDays,
        9,
        0,
        0,
        0,
      );
      if (triggerAt.getTime() <= nowMs) {
        continue;
      }

      const { title, body } = buildReminderCopy(
        offsetDays,
        cardLabel,
        stmt.due_date,
        stmt.remaining_statement_debt_kurus,
        stmt.remaining_min_payment_kurus,
      );

      reminders.push({
        identifier: `${REMINDER_PREFIX}${stmt.id}-d${offsetDays}`,
        statementId: stmt.id,
        cardId: stmt.card_id,
        dueDate: stmt.due_date,
        daysBeforeDue: offsetDays,
        triggerAt,
        triggerIso: triggerAt.toISOString(),
        title,
        body,
      });
    }
  }

  reminders.sort((a, b) => {
    const diff = a.triggerAt.getTime() - b.triggerAt.getTime();
    if (diff !== 0) {
      return diff;
    }
    return a.identifier < b.identifier
      ? -1
      : a.identifier > b.identifier
        ? 1
        : 0;
  });

  return reminders;
}

function detectRuntimePlatform(explicitPlatform?: string): string {
  if (explicitPlatform) {
    return explicitPlatform.trim().toLowerCase();
  }
  if (typeof navigator !== "undefined" && navigator.product === "ReactNative") {
    return "ios";
  }
  if (typeof document !== "undefined") {
    return "web";
  }
  return "node";
}

async function resolveNotificationsAdapter(
  override?: ExpoNotificationsAdapter,
): Promise<ExpoNotificationsAdapter> {
  if (override) {
    return override;
  }
  const mod = await import("expo-notifications");
  return {
    getPermissionsAsync: () => mod.getPermissionsAsync(),
    requestPermissionsAsync: () => mod.requestPermissionsAsync(),
    getAllScheduledNotificationsAsync: () =>
      mod.getAllScheduledNotificationsAsync(),
    cancelScheduledNotificationAsync: (id: string) =>
      mod.cancelScheduledNotificationAsync(id),
    scheduleNotificationAsync: (req) =>
      mod.scheduleNotificationAsync({
        identifier: req.identifier,
        content: req.content,
        trigger: {
          type: mod.SchedulableTriggerInputTypes.DATE,
          date: req.trigger.date,
        },
      }),
  };
}

export type NotificationsCancelAdapter = Pick<
  ExpoNotificationsAdapter,
  "getAllScheduledNotificationsAsync" | "cancelScheduledNotificationAsync"
>;

export interface CancelDueRemindersOptions {
  platformOS?: string;
  notificationsModule?: NotificationsCancelAdapter;
}

async function cancelScheduledDueReminders(
  notifications: NotificationsCancelAdapter,
): Promise<number> {
  const existing = await notifications.getAllScheduledNotificationsAsync();
  let canceled = 0;
  for (const req of existing) {
    if (req.identifier.startsWith(REMINDER_PREFIX)) {
      await notifications.cancelScheduledNotificationAsync(req.identifier);
      canceled += 1;
    }
  }
  return canceled;
}

function isNotificationsCancelAdapter(
  value: unknown,
): value is NotificationsCancelAdapter {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as NotificationsCancelAdapter)
      .getAllScheduledNotificationsAsync === "function" &&
    typeof (value as NotificationsCancelAdapter)
      .cancelScheduledNotificationAsync === "function"
  );
}

/**
 * Cancel all scheduled KartPilot due-date reminders (`kartpilot-due-*`)
 * without prompting for notification permissions (graceful no-op on Web).
 */
export async function cancelDueReminders(
  adapterOrOptions?:
    | ExpoNotificationsAdapter
    | NotificationsCancelAdapter
    | CancelDueRemindersOptions,
): Promise<number> {
  const explicitAdapter = isNotificationsCancelAdapter(adapterOrOptions)
    ? adapterOrOptions
    : adapterOrOptions?.notificationsModule;
  const explicitPlatform = isNotificationsCancelAdapter(adapterOrOptions)
    ? "ios"
    : adapterOrOptions?.platformOS;

  const platform = detectRuntimePlatform(explicitPlatform);
  if (platform !== "ios") {
    return 0;
  }

  try {
    const notifications = explicitAdapter ?? (await resolveNotificationsAdapter());
    return await cancelScheduledDueReminders(notifications);
  } catch {
    return 0;
  }
}

/**
 * Synchronize device-local iOS due-date reminders via `expo-notifications`,
 * gracefully no-oping on Web or non-iOS environments.
 */
export async function syncLocalNotifications(
  statements: readonly Statement[],
  cards: readonly Card[],
  options?: SyncNotificationsOptions,
): Promise<SyncNotificationsResult> {
  const now = options?.now ?? new Date();
  const items = buildDueReminderSchedule(statements, cards, now);
  const platform = detectRuntimePlatform(options?.platformOS);

  if (platform === "web") {
    return { scheduled: 0, canceled: 0, skippedReason: "web", items };
  }
  if (platform !== "ios") {
    return { scheduled: 0, canceled: 0, skippedReason: "non-ios", items };
  }

  const notifications = await resolveNotificationsAdapter(
    options?.notificationsModule,
  );

  let perms = await notifications.getPermissionsAsync();
  if (perms.status !== "granted") {
    perms = await notifications.requestPermissionsAsync();
  }
  if (perms.status !== "granted") {
    return {
      scheduled: 0,
      canceled: 0,
      skippedReason: "permission_denied",
      items,
    };
  }

  const canceled = await cancelScheduledDueReminders(notifications);

  for (const item of items) {
    await notifications.scheduleNotificationAsync({
      identifier: item.identifier,
      content: {
        title: item.title,
        body: item.body,
        sound: true,
        data: {
          statementId: item.statementId,
          cardId: item.cardId,
          dueDate: item.dueDate,
          daysBeforeDue: item.daysBeforeDue,
        },
      },
      trigger: {
        type: "date",
        date: item.triggerAt,
      },
    });
  }

  return {
    scheduled: items.length,
    canceled,
    items,
  };
}
