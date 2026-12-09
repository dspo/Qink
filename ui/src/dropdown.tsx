/**
 * Dropdown menu: behavior delegates to Radix UI DropdownMenu (MIT — portal
 * to body, floating-ui collision avoidance, keyboard roving, focus
 * management, submenus); the visual spec lives in ui.css on the shared
 * design tokens (steer-menu-* classes).
 *
 * Menus never show scrollbars: height caps at the Radix-provided available
 * space (--radix-*-content-available-height), overflow stays scrollable, and
 * clipped content gets edge fades (data-scroll-more / data-scroll-fade).
 * Radix recomputes position on viewport resize/scroll.
 *
 * Menus are always non-modal (modal=false): the rest of the page stays
 * clickable while open — clicking another trigger closes the old menu and
 * opens the new one in a single action, and send/dialog buttons work on the
 * first click. Focus is not trapped inside the menu (desktop expectation);
 * Esc still closes and returns focus to the trigger (Radix onCloseAutoFocus).
 */
import * as Primitive from "@radix-ui/react-dropdown-menu";
import { ScrollFade, useScrollMore } from "./scroll-more";
import {
  forwardRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
} from "react";
import { Glyph } from "@steer/icons";
import "./ui.css";

/** Menus are always non-modal: modal is pinned false regardless of the caller */
export function DropdownMenu(props: ComponentPropsWithoutRef<typeof Primitive.Root>) {
  return <Primitive.Root {...props} modal={false} />;
}

export const DropdownMenuTrigger = forwardRef<
  HTMLButtonElement,
  ComponentPropsWithoutRef<typeof Primitive.Trigger> & { testID?: string }
>(function DropdownMenuTrigger({ testID, ...props }, ref) {
  return <Primitive.Trigger ref={ref} data-testid={testID} {...props} />;
});
export const DropdownMenuSub = Primitive.Sub;
export const DropdownMenuGroup = Primitive.Group;

/**
 * Width adapts to content (bounded below, never past the viewport): the cap
 * is min(fixed, Radix available width); overlong text truncates inside items.
 * `fitContent` drops the floor for short menus that shrink to their widest
 * item; submenus carry their own floor/cap tier (steer-menu-sub).
 */
type ContentProps = ComponentPropsWithoutRef<typeof Primitive.Content> & {
  testID?: string;
  /** Width purely follows content (no 10rem floor) */
  fitContent?: boolean;
};

/** Merge external and internal refs (scroll measurement needs the content element itself) */
function mergeRefs<T>(...refs: Array<Ref<T> | undefined>) {
  return (node: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") ref(node);
      else ref.current = node;
    }
  };
}

export const DropdownMenuContent = forwardRef<HTMLDivElement, ContentProps>(function DropdownMenuContent(
  { className, style, children, sideOffset = 6, collisionPadding = 8, testID, fitContent = false, ...props },
  ref,
) {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const more = useScrollMore(node);
  return (
    <Primitive.Portal>
      <Primitive.Content
        ref={mergeRefs(ref, setNode)}
        data-testid={testID}
        data-scroll-more={more}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={`steer-menu-content${fitContent ? " steer-menu-fit" : ""} ${className ?? ""}`}
        style={{ maxHeight: "var(--radix-dropdown-menu-content-available-height)", ...style }}
        {...props}
      >
        {more === "top" || more === "both" ? <ScrollFade edge="top" /> : null}
        {children}
        {more === "bottom" || more === "both" ? <ScrollFade edge="bottom" /> : null}
      </Primitive.Content>
    </Primitive.Portal>
  );
});

export const DropdownMenuSubContent = forwardRef<
    HTMLDivElement,
    ComponentPropsWithoutRef<typeof Primitive.SubContent> & { testID?: string }
  >(function DropdownMenuSubContent(
    { className, style, children, collisionPadding = 8, testID, ...props },
    ref,
  ) {
    const [node, setNode] = useState<HTMLDivElement | null>(null);
    const more = useScrollMore(node);
    return (
      <Primitive.Portal>
        <Primitive.SubContent
          ref={mergeRefs(ref, setNode)}
          data-testid={testID}
          data-scroll-more={more}
          collisionPadding={collisionPadding}
          className={`steer-menu-content steer-menu-sub ${className ?? ""}`}
          style={{ maxHeight: "var(--radix-dropdown-menu-content-available-height)", ...style }}
          {...props}
        >
          {more === "top" || more === "both" ? <ScrollFade edge="top" /> : null}
          {children}
          {more === "bottom" || more === "both" ? <ScrollFade edge="bottom" /> : null}
        </Primitive.SubContent>
      </Primitive.Portal>
    );
  },
);

type ItemProps = ComponentPropsWithoutRef<typeof Primitive.Item> & {
  /** Check indicator: the slot is always present, only visibility toggles — rows never jump */
  checked?: boolean;
  testID?: string;
};

export const DropdownMenuItem = forwardRef<HTMLDivElement, ItemProps>(function DropdownMenuItem(
  { className, checked, children, testID, ...props },
  ref,
) {
  return (
    <Primitive.Item
      ref={ref}
      data-testid={testID}
      className={`steer-menu-item ${className ?? ""}`}
      {...props}
    >
      {checked !== undefined ? (
        <span className="steer-menu-check" style={{ opacity: checked ? 1 : 0 }} aria-hidden="true">
          <Glyph name="check" size={11} tint="var(--brand)" />
        </span>
      ) : null}
      {children}
    </Primitive.Item>
  );
});

export const DropdownMenuSubTrigger = forwardRef<
    HTMLDivElement,
    ComponentPropsWithoutRef<typeof Primitive.SubTrigger> & { testID?: string }
  >(function DropdownMenuSubTrigger({ className, children, testID, ...props }, ref) {
    return (
      <Primitive.SubTrigger
        ref={ref}
        data-testid={testID}
        className={`steer-menu-item steer-menu-subtrigger ${className ?? ""}`}
        {...props}
      >
        {children}
        <span className="steer-menu-chevron" aria-hidden="true">
          <Glyph name="chevron-right" size={10} tint="var(--faint)" />
        </span>
      </Primitive.SubTrigger>
    );
  },
);

export function DropdownMenuSeparator(props: ComponentPropsWithoutRef<typeof Primitive.Separator>) {
  return <Primitive.Separator className={`steer-menu-separator ${props.className ?? ""}`} {...props} />;
}

export function DropdownMenuLabel(props: ComponentPropsWithoutRef<typeof Primitive.Label>) {
  return <Primitive.Label className={`steer-menu-label ${props.className ?? ""}`} {...props} />;
}

/** Non-interactive note row inside a menu (loading/empty/error); outside keyboard roving */
export function DropdownMenuNote(props: { children: ReactNode; className?: string; testID?: string }) {
  return (
    <div data-testid={props.testID} className={`steer-menu-note ${props.className ?? ""}`}>
      {props.children}
    </div>
  );
}