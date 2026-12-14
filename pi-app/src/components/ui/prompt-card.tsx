/**
 * 等用户作答的卡（对话原语）。pi-app 不设对话框：凡是要用户当场回应的请求
 * 都是对话的一部分，画在转录末尾——ask_user_question 的提问卡（session/
 * elicitation/ask-card）与扩展的确认 / 选择 / 输入 / 编辑请求（同目录的
 * elicitation-card）共用这一组零件，长相与键盘语法只有一套。
 *
 * 排版与对话正文同一刻度（设计规格 §9.9）：题干 14/22、字重 500（与 Markdown
 * 的强调同级），选项行与输入行 14/22、400，说明文字次要色，标签与操作提示
 * 12/16。不用标题刻度、不套卡片边框：表面沿用 user 气泡的形（muted 底、圆角
 * 4px、左侧 3px 色条），色条取警示色表示「在等你」。
 *
 * 键盘语法由调用方的卡级键道负责（卡根可聚焦、接方向键与 Enter/Esc）；这里
 * 只管视觉与受控勾选——行是 role=radio/checkbox 的 div，点击由调用方处理。
 */
import * as React from "react"
import { cn } from "cn"
import { CheckIcon } from "lucide-react"

/** 行与输入框的公共基调：14/22，与对话正文同刻度 */
const TEXT = "text-sm leading-[22px]"

function PromptCard({
  className,
  flash,
  ...props
}: React.ComponentProps<"form"> & { flash?: boolean }) {
  const { onSubmit, ...rest } = props
  return (
    <form
      data-slot="prompt-card"
      noValidate
      // form 的原生提交从不参与：应答只走调用方自己的提交
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit?.(event)
      }}
      className={cn(
        "flex max-h-[52vh] w-full min-w-0 flex-col gap-3 overflow-y-auto rounded-xs border-l-[3px] border-l-warning bg-muted px-4 py-3 outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        flash && "ring-2 ring-warning",
        className
      )}
      {...rest}
    />
  )
}

/** 头行：左侧的请求标签（谁在问、问的是哪一类），右侧留给翻页器之类的附件 */
function PromptCardHeader({
  label,
  labelTitle,
  testID,
  right,
  className,
}: {
  label: string
  labelTitle?: string
  testID?: string
  right?: React.ReactNode
  className?: string
}) {
  return (
    <div data-slot="prompt-card-header" className={cn("flex min-w-0 items-center gap-2", className)}>
      <span
        data-slot="prompt-card-label"
        data-testid={testID}
        title={labelTitle}
        className="min-w-0 truncate text-xs leading-4 font-medium text-muted-foreground"
      >
        {label}
      </span>
      {right ? <div className="ml-auto flex shrink-0 items-center gap-0.5">{right}</div> : null}
    </div>
  )
}

/** 题干：正文刻度加一档字重（与 Markdown 的 strong 同级），不走标题刻度 */
function PromptCardTitle({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="prompt-card-title"
      className={cn(`${TEXT} font-medium text-pretty`, className)}
      {...props}
    />
  )
}

/** 题干的补充说明 */
function PromptCardDescription({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="prompt-card-description"
      className={cn(`${TEXT} text-pretty text-muted-foreground`, className)}
      {...props}
    />
  )
}

function PromptChoices({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="prompt-choices"
      className={cn("flex min-w-0 flex-col gap-0.5", className)}
      {...props}
    />
  )
}

/** 行外壳：选项行与输入行共用（同一竖线、同一悬停、同一键盘高亮环） */
const ROW =
  "flex w-full min-w-0 items-start gap-2.5 rounded-xs px-1.5 py-1 text-start transition-colors hover:bg-accent/60 data-kbd:ring-2 data-kbd:ring-ring data-kbd:ring-inset motion-reduce:transition-none"

/** 单选圆点 / 多选方点：选中态填主色 */
function PromptIndicator({ multiple, checked }: { multiple: boolean; checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-slot="prompt-indicator"
      className={cn(
        "mt-1 flex size-4 shrink-0 items-center justify-center border",
        multiple ? "rounded-[4px]" : "rounded-full",
        checked ? "border-primary bg-primary" : "border-input"
      )}
    >
      {checked ? (
        multiple ? (
          <CheckIcon className="size-3.5 text-primary-foreground" />
        ) : (
          <span className="size-2 rounded-full bg-primary-foreground" />
        )
      ) : null}
    </span>
  )
}

/** 一个可选的行。勾选受控（checked 从调用方的草稿投影），点击与键盘都走 onPick */
function PromptChoice({
  multiple,
  checked,
  onPick,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "onChange"> & {
  multiple: boolean
  checked: boolean
  onPick: () => void
}) {
  return (
    <div
      data-slot="prompt-choice"
      role={multiple ? "checkbox" : "radio"}
      aria-checked={checked}
      data-checked={checked || undefined}
      onClick={onPick}
      className={cn(ROW, "cursor-pointer select-none", TEXT, className)}
      {...props}
    >
      <PromptIndicator multiple={multiple} checked={checked} />
      <span data-slot="prompt-choice-label" className="min-w-0 flex-1">
        {children}
      </span>
    </div>
  )
}

/**
 * 自由输入的一行：与选项行同款外壳和标记，行内放调用方的输入件（单行输入
 * 或自动增高的 textarea）。点行＝进入输入（onActivate）。
 */
function PromptTextRow({
  multiple,
  checked,
  onActivate,
  className,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  multiple: boolean
  checked: boolean
  onActivate: (event: React.MouseEvent<HTMLDivElement>) => void
}) {
  return (
    <div
      data-slot="prompt-text-row"
      data-checked={checked || undefined}
      onClick={onActivate}
      className={cn(ROW, "cursor-text", TEXT, className)}
      {...props}
    >
      <PromptIndicator multiple={multiple} checked={checked} />
      {children}
    </div>
  )
}

/** 行内的输入件：无边框、随行高，占满余宽 */
function PromptTextInput({ className, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      data-slot="prompt-text-input"
      className={cn(
        "min-w-0 flex-1 border-0 bg-transparent p-0 shadow-none outline-none",
        TEXT,
        "placeholder:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

/** 底行：操作提示在左，动作钮在右 */
function PromptCardFooter({
  hint,
  className,
  children,
  ...props
}: React.ComponentProps<"div"> & { hint?: React.ReactNode }) {
  return (
    <div
      data-slot="prompt-card-footer"
      className={cn("flex min-w-0 items-center gap-2", className)}
      {...props}
    >
      {hint ? <span className="min-w-0 flex-1 text-xs leading-4 text-faint">{hint}</span> : null}
      {/* 动作钮恒靠右：有提示时提示占余宽，没有时按钮组自己贴右 */}
      <span className={cn("flex items-center gap-2", !hint && "ml-auto")}>{children}</span>
    </div>
  )
}

export {
  PromptCard,
  PromptCardDescription,
  PromptCardFooter,
  PromptCardHeader,
  PromptCardTitle,
  PromptChoice,
  PromptChoices,
  PromptIndicator,
  PromptTextRow,
  PromptTextInput,
}
