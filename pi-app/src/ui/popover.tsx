/**
 * 弹层：行为交给 Radix UI Popover（MIT，与 ui/dropdown 的 DropdownMenu 同族；
 * portal 到 body、floating-ui 碰撞避让、Esc/外点关闭），观感复用 dropdown 的
 * popover 令牌（bg-popover / border-border / shadow-md / rounded-md）。
 *
 * 与菜单同纪律：一律非模态（modal=false）——打开期间页面其余部分保持可点、
 * 焦点不被圈进弹层。hover 开合这类指针语义由调用方（触发器）自己编排，
 * 这里只做原语的薄封装。
 */
import * as Primitive from "@radix-ui/react-popover";
import { forwardRef, type ComponentPropsWithoutRef } from "react";

/** 弹层一律非模态：modal 固定 false，调用方传不传都一样 */
export function Popover(props: ComponentPropsWithoutRef<typeof Primitive.Root>) {
  return <Primitive.Root {...props} modal={false} />;
}

export const PopoverTrigger = forwardRef<
  HTMLButtonElement,
  ComponentPropsWithoutRef<typeof Primitive.Trigger> & { testID?: string }
>(function PopoverTrigger({ testID, ...props }, ref) {
  return <Primitive.Trigger ref={ref} data-testid={testID} {...props} />;
});

/** 弹出层共用的观感（与 ui/dropdown 的 CONTENT_CLASS 同一套令牌）；不出现滚动条 */
const CONTENT_CLASS =
  "menu-no-scrollbar z-50 overflow-y-auto rounded-md border border-border bg-popover text-foreground shadow-md outline-none";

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
        className={`${CONTENT_CLASS} ${className ?? ""}`}
        style={{ maxHeight: "var(--radix-popover-content-available-height)", ...style }}
        {...props}
      />
    </Primitive.Portal>
  );
});