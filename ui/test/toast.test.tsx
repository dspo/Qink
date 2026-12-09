/**
 * Shared toast contract: single banner (newer replaces older), same
 * dedupeKey resets the one toast instead of flashing twice, the action runs
 * after dismissal (callbacks may show a new toast), timeout dismisses, and
 * the host never steals focus (role=status).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { ToastHost, dismissToast, showToast } from "../src/toast";

afterEach(() => {
  dismissToast();
  cleanup();
});

describe("toast", () => {
  test("showToast renders one role=status banner; dismissToast removes it", () => {
    const page = render(<ToastHost />);
    expect(page.queryByTestId("toast")).toBeNull();
    act(() => showToast({ message: "Deleted", durationMs: 5000 }));
    const toast = page.queryByTestId("toast")!;
    expect(toast.getAttribute("role")).toBe("status");
    expect(toast.textContent).toContain("Deleted");
    act(() => dismissToast());
    expect(page.queryByTestId("toast")).toBeNull();
  });

  test("action click dismisses first, then runs the callback (which may re-toast)", () => {
    const seen: string[] = [];
    const page = render(<ToastHost />);
    act(() =>
      showToast({
        message: "Deleted",
        actionLabel: "Undo",
        durationMs: 5000,
        onAction: () => {
          seen.push("action");
          showToast({ message: "Restored", durationMs: 5000 });
        },
      }),
    );
    fireEvent.click(page.getByTestId("toast-action"));
    expect(seen).toEqual(["action"]);
    expect(page.getByTestId("toast").textContent).toContain("Restored");
  });

  test("same dedupeKey updates the one toast; a different key replaces it", () => {
    const page = render(<ToastHost />);
    act(() => showToast({ message: "first", dedupeKey: "k", durationMs: 5000 }));
    act(() => showToast({ message: "second", dedupeKey: "k", durationMs: 5000 }));
    expect(page.getAllByTestId("toast")).toHaveLength(1);
    expect(page.getByTestId("toast").textContent).toContain("second");
    act(() => showToast({ message: "other", dedupeKey: "j", durationMs: 5000 }));
    expect(page.getAllByTestId("toast")).toHaveLength(1);
    expect(page.getByTestId("toast").textContent).toContain("other");
  });

  test("timeout dismisses the banner", async () => {
    const page = render(<ToastHost />);
    act(() => showToast({ message: "brief", durationMs: 10 }));
    expect(page.queryByTestId("toast")).not.toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(page.queryByTestId("toast")).toBeNull();
  });

  test("no action button without actionLabel/onAction", () => {
    const page = render(<ToastHost />);
    act(() => showToast({ message: "plain", durationMs: 5000 }));
    expect(page.queryByTestId("toast-action")).toBeNull();
  });
});