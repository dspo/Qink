/**
 * 模型切换分隔行（设计规格 §7，issues-1209 #3）：居中的细线加一枚小标签
 * `→ provider/model`（等宽、次级墨色），可聚焦，悬停给完整名称。落点由
 * store 的归约决定（紧贴新模型第一条回复上方），这里只画痕迹。
 *
 * 键盘聚焦要有回音：标签静默时次要色，聚焦（focus-visible）过渡到前景色
 * （§9.5 的颜色过渡语言——纯颜色、不带底色、reduce-motion 关过渡）；全局
 * 纪律不画描边。
 *
 * 它不是跳转目标（导航 rail 不收它），选区批注也锚不到它：整行
 * select-none——浏览器选不出文字，锚点绘制跳过 user-select:none 的面
 * （anchor.ts 的 lineRectsOf 只认可选中文字）。不做可展开详情，档位变化
 * 不提示。
 */
import type { ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { useReactive } from "@/ui/reactive";
import type { ModelChangeEntry } from "@/store/transcript";

export function ModelSeparator(props: { entry: () => ModelChangeEntry }): ReactNode {
  useReactive();
  const entry = () => props.entry();
  const label = () => `→ ${entry().provider}/${entry().modelId}`;
  return (
    <div
      data-testid="model-separator"
      role="separator"
      tabIndex={0}
      aria-label={label()}
      title={label()}
      className="group flex items-center gap-2.5 py-0.5 select-none focus-visible:outline-none"
    >
      <span className="h-px min-w-4 flex-1 bg-line" />
      <span className="inline-flex items-center gap-1 rounded-xs px-1.5 py-0.5 font-mono text-2xs leading-4 text-muted-foreground transition-colors group-focus-visible:text-foreground motion-reduce:transition-none">
        <ArrowRight className="size-3 shrink-0" aria-hidden="true" />
        {`${entry().provider}/${entry().modelId}`}
      </span>
      <span className="h-px min-w-4 flex-1 bg-line" />
    </div>
  );
}
