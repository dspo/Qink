/**
 * 下拉菜单：行为交给 Radix UI DropdownMenu（MIT，shadcn 的底层；portal 到
 * body、floating-ui 碰撞避让、键盘漫游、焦点管理、submenu），样式按 shadcn
 * 观感用本仓库的设计令牌写。取代早先手搓的 ui/menu.tsx——手搓版二级菜单
 * 画在 Scroll 容器里被祖先 overflow 裁剪（实测点 provider 没反应）。
 *
 * 与  的观感允许偏离（User 决定）：菜单不再出现滚动条——高度 capped
 * 到 Radix 给的可用空间（--radix-*-content-available-height），溢出时仍可
 * 滚但滚动条隐藏；内容被截断时在可滚方向给渐隐提示（data-scroll-more 与
 * data-scroll-fade 覆盖层，VS Code / macOS 菜单同款）；视口 resize/scroll
 * 时 Radix 自动重算位置（User 批注）。
 *
 * 菜单一律非模态（modal=false，User 决定）：打开期间页面其余部分保持可点，
 * 点另一个触发器一次就完成「关旧开新」，点发送/对话框按钮等一次生效；焦点不再
 * 被圈在菜单里（桌面应用的期望行为）。Esc 仍关闭且焦点归还触发器（Radix
 * 的 onCloseAutoFocus 默认行为，非模态下同样生效）。
 */
import * as Primitive from "@radix-ui/react-dropdown-menu";
import {
  forwardRef,
  useCallback,
  useLayoutEffect,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
} from "react";
import { Glyph } from "./glyphs";

/** 菜单一律非模态：modal 固定 false，调用方传不传都一样 */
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

/** 弹出层共用的观感：popover 底、边框、柔和投影；不出现滚动条 */
const CONTENT_CLASS =
  "menu-no-scrollbar z-50 overflow-y-auto rounded-md border border-border bg-popover p-1 text-foreground shadow-md outline-none";

/**
 * 宽度自适应（User 决定）：随内容伸缩、有下限、不越过视口——上限取
 * min(固定值, Radix 给的可用宽度)，超长文本由条目里的 truncate 兜住。
 */
const CONTENT_WIDTH_CLASS =
  "w-max min-w-[10rem] max-w-[min(20rem,var(--radix-dropdown-menu-content-available-width))]";
/** 纯内容自适应（无下限）：短菜单（如发送道）按最宽条目收身，不撑 10rem 地板 */
const FIT_WIDTH_CLASS =
  "w-max min-w-0 max-w-[min(20rem,var(--radix-dropdown-menu-content-available-width))]";
const SUB_WIDTH_CLASS =
  "w-max min-w-[12rem] max-w-[min(16rem,var(--radix-dropdown-menu-content-available-width))]";

/** 合并外部 ref 与内部 ref（滚动测量要用到内容元素本身） */
function mergeRefs<T>(...refs: Array<Ref<T> | undefined>) {
  return (node: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") ref(node);
      else ref.current = node;
    }
  };
}

type ScrollMore = "top" | "bottom" | "both" | "none";

/**
 * 内容被可用高度截断时提示可滚方向：按实测的 scrollTop/clientHeight/
 * scrollHeight 算（挂载后、scroll、窗口 resize、内容尺寸变化时重算），
 * 结果由调用方落到 data-scroll-more 与两端的渐隐覆盖层。
 *
 * Radix 的 Portal 是「先 null 后 body」两段式挂载：内容的 DOM 与 ref 要到
 * container 就位后的那次 commit 才存在，所以 node 用 callback ref 收进
 * state，setup 跟着 node 走——DOM 真正挂上时监听才落（一次性 layout
 * effect 会在 DOM 缺席的那次 commit 空跑）。
 */
function useScrollMore(node: HTMLDivElement | null): ScrollMore {
  const [more, setMore] = useState<ScrollMore>("none");
  const update = useCallback(() => {
    if (!node) return;
    const canScrollUp = node.scrollTop > 0;
    const canScrollDown = node.scrollTop + node.clientHeight < node.scrollHeight - 1;
    setMore(canScrollUp && canScrollDown ? "both" : canScrollUp ? "top" : canScrollDown ? "bottom" : "none");
  }, [node]);
  useLayoutEffect(() => {
    if (!node) return;
    update();
    node.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    // 容器或内容（items 增减）尺寸变化都可能改变可滚性；ResizeObserver
    // observe 本身也会先回调一次，等于兜一次初始测量
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(update);
      observer.observe(node);
      if (node.firstElementChild) observer.observe(node.firstElementChild);
    }
    return () => {
      node.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [node, update]);
  return more;
}

/**
 * 截断方向的渐隐提示层（VS Code / macOS 菜单同款）：sticky 钉在滚动容器
 * 可视边，负 margin 抵消自身高度所以不占内容空间；不接收指针事件，滚动与
 * 键盘漫游都不受阻。
 */
function ScrollFade(props: { edge: "top" | "bottom" }) {
  return props.edge === "top" ? (
    <div
      aria-hidden="true"
      data-scroll-fade="top"
      className="pointer-events-none sticky top-0 z-10 h-6"
      style={{
        marginBottom: -24,
        background: "linear-gradient(to bottom, var(--popover), transparent)",
      }}
    />
  ) : (
    <div
      aria-hidden="true"
      data-scroll-fade="bottom"
      className="pointer-events-none sticky bottom-0 z-10 h-6"
      style={{
        marginTop: -24,
        background: "linear-gradient(to top, var(--popover), transparent)",
      }}
    />
  );
}

type ContentProps = ComponentPropsWithoutRef<typeof Primitive.Content> & {
  testID?: string;
  /** 宽度纯随内容（无 10rem 下限）：短菜单按最宽条目收身 */
  fitContent?: boolean;
};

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
        className={`${CONTENT_CLASS} ${fitContent ? FIT_WIDTH_CLASS : CONTENT_WIDTH_CLASS} ${className ?? ""}`}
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
          className={`${CONTENT_CLASS} ${SUB_WIDTH_CLASS} ${className ?? ""}`}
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
  /** 选中指示（勾）：占位恒在，选中才显形，行不跳动 */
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
      className={`relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-[12px] leading-[16px] outline-none focus:bg-accent data-[disabled]:pointer-events-none data-[disabled]:opacity-50 ${className ?? ""}`}
      {...props}
    >
      {checked !== undefined ? (
        <span className="w-3.5 shrink-0" style={{ opacity: checked ? 1 : 0 }} aria-hidden="true">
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
        className={`relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-[12px] leading-[16px] outline-none focus:bg-accent data-[state=open]:bg-accent ${className ?? ""}`}
        {...props}
      >
        {children}
        <span className="ml-auto shrink-0" aria-hidden="true">
          <Glyph name="chevron-right" size={10} tint="var(--faint)" />
        </span>
      </Primitive.SubTrigger>
    );
  },
);

export function DropdownMenuSeparator(props: ComponentPropsWithoutRef<typeof Primitive.Separator>) {
  return <Primitive.Separator className={`my-1 h-px bg-line ${props.className ?? ""}`} {...props} />;
}

export function DropdownMenuLabel(props: ComponentPropsWithoutRef<typeof Primitive.Label>) {
  return (
    <Primitive.Label
      className={`px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wide text-faint ${props.className ?? ""}`}
      {...props}
    />
  );
}

/** 菜单里的说明行（loading/empty/error），不参与键盘漫游 */
export function DropdownMenuNote(props: { children: ReactNode; className?: string; testID?: string }) {
  return (
    <div data-testid={props.testID} className={`px-2 py-2 text-[11.5px] leading-[16px] text-faint ${props.className ?? ""}`}>
      {props.children}
    </div>
  );
}
