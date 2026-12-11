/**
 * Regression test: the bill detail's Reminder panel must show the saved lead
 * immediately after the save lands, without the modal being closed and
 * reopened.
 *
 * Observed on the QA preview (3ed4e78): choosing "3d before" saved correctly
 * and showed the confirmation toast, but the panel below still read
 * "No reminder set." until the modal was reopened. The modal rendered the bill
 * object captured from the library at open time, and the save never replaced
 * that view of the record.
 *
 * This test mounts the real BillDetailModal in a happy-dom document, stubs the
 * server function, clicks the "3d before" button and asserts the panel text on
 * the same mounted tree — no remount, no reopen.
 *
 * Run: bun test tests/billsnap-reminder-panel.test.tsx
 */
import { Window } from "happy-dom";
import type { Bill } from "../src/features/billsnap/types";

// happy-dom must be installed as globals before react-dom is imported.
const window = new Window({ url: "http://localhost/" });
const g = globalThis as unknown as Record<string, unknown>;
g.window = window;
g.document = window.document;
g.navigator = window.navigator;
g.HTMLElement = window.HTMLElement;
g.Node = window.Node;
g.Event = window.Event;
g.MouseEvent = window.MouseEvent;
g.requestAnimationFrame = window.requestAnimationFrame.bind(window);
g.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
g.IS_REACT_ACT_ENVIRONMENT = true;

// bun:test has no type package in this repo (the other tests use node:test),
// so the small surface used here is typed locally.
type BunTestApi = {
  test: (name: string, fn: () => Promise<void>) => void;
  expect: (actual: unknown) => {
    toBe: (expected: unknown) => void;
    toEqual: (expected: unknown) => void;
    toBeDefined: () => void;
    toContain: (expected: string) => void;
    not: { toContain: (expected: string) => void };
  };
  mock: {
    module: (path: string, factory: () => Record<string, unknown>) => void;
  };
  afterAll: (fn: () => void) => void;
};
const { test, expect, mock, afterAll } = (await import(
  "bun:test" as string
)) as BunTestApi;

type ReminderCall = { id: number; leadDays: number };
const reminderCalls: ReminderCall[] = [];

// The server function is replaced before BillDetail is imported, so the save
// handler talks to this stub and nothing touches a database.
const serverModule = new URL(
  "../src/features/billsnap/server.ts",
  import.meta.url,
).pathname;

mock.module(serverModule, () => ({
  setReminder: async ({ data }: { data: ReminderCall }) => {
    reminderCalls.push(data);
    return { configured: true, id: data.id, reminder_lead_days: data.leadDays };
  },
  setStatus: async ({ data }: { data: { id: number; status: string } }) => ({
    configured: true,
    id: data.id,
    status: data.status,
  }),
  updateBill: async ({ data }: { data: { id: number } }) => ({
    configured: true,
    id: data.id,
  }),
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BillDetailModal } =
  await import("../src/features/billsnap/components/BillDetail");

afterAll(() => {
  window.close();
});

function billWithoutReminder(): Bill {
  return {
    id: 4242,
    vendor: "Lumbee River EMC",
    category: "Utilities",
    account_reference: "000004821",
    statement_date: "2026-01-21",
    due_date: "2026-02-06",
    amount_due: 82.15,
    minimum_payment: 40,
    billing_period: "01/2026",
    status: "Upcoming",
    autopay_status: "Detected",
    confidence_score: 0.92,
    reminder_lead_days: null,
  } as Bill;
}

/** The text of the Reminder panel's label line, read from the mounted DOM. */
function reminderLabel(container: HTMLElement): string {
  const panelHeading = Array.from(container.querySelectorAll("p")).find(
    (p) => p.textContent?.trim() === "Reminder",
  );
  const label = panelHeading?.parentElement?.querySelectorAll("p")[1];
  return label?.textContent?.trim() ?? "";
}

test("the Reminder panel shows the saved lead straight after save, with no remount", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const bill = billWithoutReminder();
  await act(async () => {
    root.render(
      <BillDetailModal
        bill={bill}
        all={[bill]}
        onClose={() => {}}
        onChanged={() => {}}
      />,
    );
  });

  // Before the save the panel reads the empty state.
  expect(reminderLabel(container)).toBe("No reminder set.");
  const mountedModal = container.firstElementChild;

  const threeDayButton = Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === "3d before",
  );
  expect(threeDayButton).toBeDefined();

  await act(async () => {
    threeDayButton?.dispatchEvent(
      new window.MouseEvent("click", { bubbles: true }) as unknown as Event,
    );
  });

  // Same mounted tree — nothing was unmounted, closed or reopened.
  expect(reminderCalls).toEqual([{ id: 4242, leadDays: 3 }]);
  expect(container.firstElementChild).toBe(mountedModal);

  // The panel now reads the saved lead.
  expect(reminderLabel(container)).toBe("Set for 3 days before the due date.");
  expect(container.textContent).not.toContain("No reminder set.");
  // The honest wording #131 added is still there.
  expect(container.textContent).toContain(
    "Saved on this bill only — email reminders are not sending yet.",
  );

  await act(async () => {
    root.unmount();
  });
  container.remove();
});
