/**
 * 转录行的复制控件：一个图标，闪成对勾 900ms 后回落。文案只进 tooltip 与
 * 无障碍名——一排操作读起来是图标不是中文。虚拟化列表会回收行，闪烁状态放
 * 模块级的表里、按所有者的键索引（开合状态的同款约定）；剪贴板走 ui/clipboard
 * 的 copyText（带超时兜底，Qt WebEngine 的权限由宿主任务处理）。
 */
import { signal } from "@preact/signals-core";
import { Check, Copy } from "lucide-react";
import { copyText } from "@/ui/clipboard";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { cn } from "cn";

/** 闪烁中的键 → 真：行卸载不丢（虚拟化回收行的同款纪律） */
const flashed = signal<Record<string, boolean>>({});

const FLASH_MS = 900;

export function CopyButton(props: {
  testID: string;
  /** 闪烁状态的所有者键（条目 id）：同一条消息的钮共享一次闪烁 */
  flashKey: () => string;
  /** 无障碍名与 tooltip（常态）；闪烁中读「已复制」 */
  label: string;
  text: () => string;
  className?: string;
}) {
  useReactive();
  const copied = () => flashed.value[props.flashKey()] ?? false;
  const copy = () => {
    const key = props.flashKey();
    flashed.value = { ...flashed.value, [key]: true };
    // 写不写成功都闪：失败没有可展示的去处
    void copyText(props.text()).catch(() => {});
    setTimeout(() => {
      const next = { ...flashed.value };
      delete next[key];
      flashed.value = next;
    }, FLASH_MS);
  };
  const state = copied();
  return (
    <button
      type="button"
      data-testid={props.testID}
      aria-label={state ? t(K.session.copied) : props.label}
      title={state ? t(K.session.copied) : props.label}
      onClick={copy}
      className={cn(
        "inline-flex size-6 items-center justify-center rounded-[min(var(--radius-md),10px)] text-muted-foreground transition-none hover:bg-hover hover:text-foreground focus-visible:bg-hover focus-visible:text-foreground focus-visible:outline-none active:opacity-70 motion-reduce:transition-none",
        props.className,
      )}
    >
      {state ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
    </button>
  );
}
