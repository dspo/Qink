/**
 * Shared Dialog contract: portal to body, open default/latch, Esc and scrim
 * onCancel semantics (closeOn* gates dismissal, onCancel always fires),
 * focus move-in/trap/restore, aria-modal. ConfirmDialog: alertdialog with
 * safe initial focus (cancel), destructive gating and busy state.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { ConfirmDialog, Dialog } from "../src/dialog";

afterEach(() => cleanup());

describe("Dialog open/close", () => {
  test("open defaults to shown; portals to body; role/aria-modal/testID land on the card", () => {
    render(<Dialog testID="dlg" className="card-x" role="alertdialog" accessibilityLabel="Confirm" />);
    const card = document.body.querySelector("[data-testid=dlg]") as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.getAttribute("role")).toBe("alertdialog");
    expect(card.getAttribute("aria-modal")).toBe("true");
    expect(card.getAttribute("aria-label")).toBe("Confirm");
    expect(card.className).toContain("card-x");
    expect(card.className).toContain("steer-dialog");
  });

  test("open=false renders nothing; flipping back reappears", () => {
    const view = render(<Dialog testID="dlg" open={false} />);
    expect(document.body.querySelector("[data-testid=dlg]")).toBeNull();
    view.rerender(<Dialog testID="dlg" open />);
    expect(document.body.querySelector("[data-testid=dlg]")).not.toBeNull();
  });

  test("app owns open: stays dismissed after reporting close until open actually flips false", () => {
    const view = render(<Dialog testID="dlg" open animation="none" />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.body.querySelector("[data-testid=dlg]")).toBeNull();
    view.rerender(<Dialog testID="dlg" open={false} animation="none" />);
    view.rerender(<Dialog testID="dlg" open animation="none" />);
    expect(document.body.querySelector("[data-testid=dlg]")).not.toBeNull();
  });

  test("onOpen reports once on appearance", () => {
    let opens = 0;
    render(<Dialog testID="dlg" open onOpen={() => (opens += 1)} />);
    expect(opens).toBe(1);
  });
});

describe("Dialog onCancel semantics", () => {
  test("Esc: onCancel + onOpenChange(reason cancel) + onClose", () => {
    const seen: string[] = [];
    render(
      <Dialog
        testID="dlg"
        open
        animation="none"
        onCancel={() => seen.push("cancel")}
        onOpenChange={({ open, reason }) => seen.push(`change:${open}:${reason}`)}
        onClose={() => seen.push("close")}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(seen).toEqual(["cancel", "change:false:cancel", "close"]);
  });

  test("closeOnEscape=false: Esc only fires onCancel, stays open", () => {
    const seen: string[] = [];
    render(
      <Dialog
        testID="dlg"
        open
        animation="none"
        closeOnEscape={false}
        onCancel={() => seen.push("cancel")}
        onClose={() => seen.push("close")}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(seen).toEqual(["cancel"]);
    expect(document.body.querySelector("[data-testid=dlg]")).not.toBeNull();
  });

  test("scrim press: onCancel + reason backdropPress; closeOnBackdropPress=false only onCancel", () => {
    const seen: string[] = [];
    const view = render(
      <Dialog
        testID="dlg"
        open
        animation="none"
        backdropTestID="scrim"
        backdropClassName="scrim-x"
        onCancel={() => seen.push("cancel")}
        onOpenChange={({ open, reason }) => seen.push(`change:${open}:${reason}`)}
      />,
    );
    const scrim = document.body.querySelector("[data-testid=scrim]") as HTMLElement;
    expect(scrim).not.toBeNull();
    expect(scrim.className).toBe("scrim-x");
    fireEvent.click(scrim);
    expect(seen).toEqual(["cancel", "change:false:backdropPress"]);
    view.unmount();
  });

  test("Esc after a rerender uses the latest onCancel (no stale closure)", () => {
    const seen: string[] = [];
    const view = render(
      <Dialog testID="dlg" open animation="none" onCancel={() => seen.push("old")} />,
    );
    // open stays true: the keydown listener is not re-armed, only props change
    view.rerender(<Dialog testID="dlg" open animation="none" onCancel={() => seen.push("new")} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(seen).toEqual(["new"]);
    expect(document.body.querySelector("[data-testid=dlg]")).toBeNull();
  });

  test("bare Dialog still renders a transparent scrim: outside press cancels, page behind is not click-through", () => {
    const seen: string[] = [];
    let behindClicks = 0;
    render(
      <>
        <button data-testid="behind" onClick={() => (behindClicks += 1)}>behind</button>
        <Dialog
          testID="dlg"
          open
          animation="none"
          backdropTestID="scrim"
          onCancel={() => seen.push("cancel")}
          onOpenChange={({ open, reason }) => seen.push(`change:${open}:${reason}`)}
        />
      </>,
    );
    const scrim = document.body.querySelector("[data-testid=scrim]") as HTMLElement;
    expect(scrim).not.toBeNull();
    expect(scrim.style.position).toBe("absolute");
    expect(["0", "0px"]).toContain(scrim.style.inset);
    expect(scrim.style.background).toBe("transparent");
    expect(scrim.style.pointerEvents).not.toBe("none");
    fireEvent.click(scrim);
    expect(seen).toEqual(["cancel", "change:false:backdropPress"]);
    expect(behindClicks).toBe(0);
  });

  test("clicking inside the card never cancels", () => {
    let cancels = 0;
    render(
      <Dialog testID="dlg" open animation="none" onCancel={() => (cancels += 1)}>
        <button>inside</button>
      </Dialog>,
    );
    fireEvent.click(document.body.querySelector("[data-testid=dlg] button")!);
    expect(cancels).toBe(0);
  });
});

describe("Dialog accessibility and focus", () => {
  test("accessibilityDescription → aria-describedby points at the hidden description", () => {
    render(<Dialog testID="dlg" open animation="none" accessibilityDescription="This cannot be undone" />);
    const card = document.body.querySelector("[data-testid=dlg]") as HTMLElement;
    const describedBy = card.getAttribute("aria-describedby");
    expect(describedBy).not.toBeNull();
    expect(document.getElementById(describedBy!)?.textContent).toBe("This cannot be undone");
  });

  test("focus moves into the card on open and returns to the previous element on close", () => {
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>open</button>
          <Dialog testID="dlg" open={open} animation="none" onCancel={() => setOpen(false)} />
        </>
      );
    }
    const view = render(<Host />);
    const trigger = view.container.querySelector("button") as HTMLButtonElement;
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    const card = document.body.querySelector("[data-testid=dlg]") as HTMLElement;
    expect(document.activeElement).toBe(card); // no focusable inside → card itself
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
  });

  test("Tab wraps inside the card (first ↔ last)", () => {
    render(
      <Dialog testID="dlg" open animation="none">
        <button data-testid="first">a</button>
        <button data-testid="last">b</button>
      </Dialog>,
    );
    const card = document.body.querySelector("[data-testid=dlg]") as HTMLElement;
    const first = card.querySelector("[data-testid=first]") as HTMLElement;
    const last = card.querySelector("[data-testid=last]") as HTMLElement;
    first.focus();
    fireEvent.keyDown(card, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(card, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });
});

describe("ConfirmDialog", () => {
  const base = {
    open: true,
    title: "Delete group",
    message: "Its files return to Changes.",
    confirmLabel: "Delete",
    cancelLabel: "Cancel",
    destructive: true,
  };

  test("alertdialog with scrim; initial focus lands on cancel (Enter never confirms by default)", () => {
    render(<ConfirmDialog {...base} testID="del" onConfirm={() => {}} onCancel={() => {}} />);
    const card = document.body.querySelector("[data-testid=del]") as HTMLElement;
    expect(card.getAttribute("role")).toBe("alertdialog");
    expect(card.getAttribute("aria-label")).toBe("Delete group");
    expect(card.className).toContain("steer-dialog-card");
    expect(document.body.querySelector(".steer-dialog-backdrop")).not.toBeNull();
    expect(document.activeElement).toBe(document.body.querySelector("[data-testid=del-cancel]"));
  });

  test("confirm fires onConfirm; cancel button, Esc and scrim each fire onCancel", () => {
    const seen: string[] = [];
    const props = { ...base, testID: "del", onConfirm: () => seen.push("confirm"), onCancel: () => seen.push("cancel") };
    // Each close path gets a fresh mount: Esc/scrim dismiss the dialog
    // internally (the app owns `open`), so paths cannot share one instance
    const confirmView = render(<ConfirmDialog {...props} />);
    fireEvent.click(confirmView.getByTestId("del-confirm"));
    expect(seen).toEqual(["confirm"]);
    confirmView.unmount();

    const cancelView = render(<ConfirmDialog {...props} />);
    fireEvent.click(cancelView.getByTestId("del-cancel"));
    expect(seen).toEqual(["confirm", "cancel"]);
    cancelView.unmount();

    const escView = render(<ConfirmDialog {...props} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(seen).toEqual(["confirm", "cancel", "cancel"]);
    escView.unmount();

    const scrimView = render(<ConfirmDialog {...props} />);
    fireEvent.click(document.body.querySelector(".steer-dialog-backdrop")!);
    expect(seen).toEqual(["confirm", "cancel", "cancel", "cancel"]);
    scrimView.unmount();
  });

  test("busy disables confirm, cancel stays available", () => {
    const seen: string[] = [];
    const view = render(
      <ConfirmDialog {...base} busy testID="del" onConfirm={() => seen.push("confirm")} onCancel={() => seen.push("cancel")} />,
    );
    const confirm = view.getByTestId("del-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(seen).toEqual([]);
    fireEvent.click(view.getByTestId("del-cancel"));
    expect(seen).toEqual(["cancel"]);
  });

  test("open=false renders nothing", () => {
    render(<ConfirmDialog {...base} open={false} testID="del" onConfirm={() => {}} onCancel={() => {}} />);
    expect(document.body.querySelector("[data-testid=del]")).toBeNull();
  });
});