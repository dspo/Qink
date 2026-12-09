/**
 * 批注编号气泡：正文标记、composer chip 列表、编辑卡三处共用，保证同一条
 * 批注在三处长得一样。编号 = 作用域列表位置（index+1），顺序由 store 保证。
 * 有评论＝实心（info），仅引用＝空心，保存中＝虚线预占；已发送＝同形态换
 * 中性灰（正文标记专用：chip 列表只活到发送为止，编辑卡只开在现批注上）。
 */
import { Text } from "../../ui/nsh";
import { token } from "../../ui/tokens";

export type AnnotationVariant = "comment" | "quote" | "sent-comment" | "sent-quote" | "pending";

export type AnnotationBaseVariant = Exclude<AnnotationVariant, "pending">;

/** 形态派生：有评论 = 实心系，仅引用 = 空心系；sent 换中性灰 */
export function annotationVariantOf(comment: string | undefined, sent = false): AnnotationBaseVariant {
  const hasComment = !!comment?.trim();
  if (sent) return hasComment ? "sent-comment" : "sent-quote";
  return hasComment ? "comment" : "quote";
}

/** 已发送系形态（正文标记的灰下划线/灰气泡按它分叉） */
export function isSentVariant(variant: AnnotationVariant): boolean {
  return variant === "sent-comment" || variant === "sent-quote";
}

export function NumberBadge(props: {
  value: number;
  variant: AnnotationVariant;
  /** 正文角标的加大号（列表与卡片里用默认号） */
  mark?: boolean;
  highlighted?: boolean;
  testID?: string;
}) {
  const solid = props.variant === "comment" || props.variant === "sent-comment";
  const pending = props.variant === "pending";
  const sent = isSentVariant(props.variant);
  const size = props.mark ? 18 : 16;
  // 现批注用 info（蓝）；已发送换 muted-foreground（中性灰），底色用回正文底
  const tint = sent ? token("muted-foreground") : token("info");
  return (
    <Text
      testID={props.testID}
      aria-hidden="true"
      class="flex select-none flex-row items-center justify-center rounded-(--radius-full) font-semibold tabular-nums"
      style={{
        width: size,
        height: size,
        fontSize: props.mark ? "var(--text-ui-xs)" : "var(--text-ui-2xs)",
        lineHeight: `${size}px`,
        // Solid fill inverts the ink: sent sits on neutral gray (background ink),
        // unsent on the info accent (info-foreground).
        color: solid ? (sent ? token("background") : token("info-foreground")) : tint,
        backgroundColor: solid ? tint : "transparent",
        border: pending
          ? `1px dashed ${token("info")}`
          : solid
            ? "none"
            : `1px solid ${tint}`,
        boxShadow: props.highlighted && !sent ? `0 0 0 2px color-mix(in srgb, ${token("info")} 35%, transparent)` : undefined,
      }}
    >
      {props.value}
    </Text>
  );
}
