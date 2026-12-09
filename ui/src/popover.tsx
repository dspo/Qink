/**
 * Popover: behavior delegates to Radix UI Popover (MIT, same family as the
 * dropdown — portal to body, floating-ui collision avoidance, Esc/outside
 * click close); the visual spec reuses the dropdown's popover language
 * (steer-popover-content in ui.css: popover surface, border, elevation-2).
 *
 * Same discipline as menus: always non-modal (modal=false) — the rest of the
 * page stays clickable and focus is not trapped inside. Pointer semantics
 * such as hover open/close are orchestrated by the caller (trigger); this is
 * a thin wrapper over the primitive. Width is deliberately unset so callers
 * size it (utility class or inline).
 */
import * as Primitive from "@radix-ui/react-popover";
import { forwardRef, type ComponentPropsWithoutRef } from "react";
import "./ui.css";

/** Popovers are always non-modal: modal is pinned false regardless of the caller */
export function Popover(props: ComponentPropsWithoutRef<typeof Primitive.Root>) {
  return <Primitive.Root {...props} modal={false} />;
}

export const PopoverTrigger = forwardRef<
  HTMLButtonElement,
  ComponentPropsWithoutRef<typeof Primitive.Trigger> & { testID?: string }
>(function PopoverTrigger({ testID, ...props }, ref) {
  return <Primitive.Trigger ref={ref} data-testid={testID} {...props} />;
});

export const PopoverContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.Content> & { testID?: string }
>(function PopoverContent({ className, style, sideOffset = 6, collisionPadding = 8, testID, ...props }, ref) {
  return (
    <Primitive.Portal>
      <Primitive.Content
        ref={ref}
        data-testid={testID}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={`steer-popover-content ${className ?? ""}`}
        style={{ maxHeight: "var(--radix-popover-content-available-height)", ...style }}
        {...props}
      />
    </Primitive.Portal>
  );
});