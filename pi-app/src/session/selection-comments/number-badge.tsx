/**
 * 批注编号气泡：正文标记、composer chip 列表、编辑卡三处共用，保证同一条
 * 批注在三处长得一样。编号 = 作用域列表位置（index+1），顺序由 store 保证。
 * 有评论＝实心（info），仅引用＝空心，保存中＝虚线预占。
 */
import { Text } from "../../ui/nsh";
import { token } from "../../ui/tokens";

export type AnnotationVariant = "comment" | "quote" | "pending";

export function annotationVariantOf(comment: string | undefined): AnnotationVariant {
  return comment?.trim() ? "comment" : "quote";
}

export function NumberBadge(props: {
  value: number;
  variant: AnnotationVariant;
  /** 正文角标的加大号（列表与卡片里用默认号） */
  mark?: boolean;
  highlighted?: boolean;
  testID?: string;
}) {
  const solid = props.variant === "comment";
  const pending = props.variant === "pending";
  const size = props.mark ? 18 : 16;
  const tint = token("info");
  return (
    <Text
      testID={props.testID}
      aria-hidden="true"
      class="flex select-none flex-row items-center justify-center rounded-full font-semibold tabular-nums"
      style={{
        width: size,
        height: size,
        fontSize: props.mark ? 11 : 10,
        lineHeight: `${size}px`,
        color: solid ? "#ffffff" : tint,
        backgroundColor: solid ? tint : "transparent",
        border: pending ? `1px dashed ${tint}` : solid ? "none" : `1px solid ${tint}`,
        boxShadow: props.highlighted ? `0 0 0 2px color-mix(in srgb, ${tint} 35%, transparent)` : undefined,
      }}
    >
      {props.value}
    </Text>
  );
}
