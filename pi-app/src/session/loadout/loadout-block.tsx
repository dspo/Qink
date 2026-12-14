/**
 * 装载块：转录的第一块内容（设计规格 §9.5）——装载清单是对话内容的一部分，
 * 与 pi TUI 的启动横幅、v1 的会话横幅同一语义，不是 composer 上方的弹层。
 * 弹层里切一次 tab 换一次高度，在窄 sheet 里是持续的跳动；放回对话里，高度
 * 变化与展开一条工具行同性质，随内容滚走。
 *
 * 形态：收起是一行摘要（标题、各面生效数、警告与错误合计、编辑窗口提示），
 * 展开是左侧一条发丝线下的两段——警告段（技能警告带出处、扩展错误、不受信
 * 警示，各自只在场时画）与六面分区（按 contracts 键序堆叠、各自可折叠，
 * 语义见 loadout-faces.tsx：首条消息前可编辑，受理后定稿只读）。
 *
 * 开合：整块缺省随 editable——编辑态（首条消息前）展开，让人看得到、改得动；
 * 定稿态收起成摘要行（定稿转换在 store 清仓，见 store/loadout-view）。开合位
 * per-session 存 store/loadout-view：List 的 header 会被窗口化，状态不放行里。
 *
 * 页脚不设装载钮（User 定案：回看装载状态是低频操作，滚到转录开头即可）；
 * 警告合计在摘要行上，待定改动就是原位 faint + 删除线的已移除项。
 *
 * 只画有事实的部分：装载事实（bootFacts 的 resources 阶段，订阅即得现值、
 * 跨重连保留）与 loadout 投影任一在场才画；两者都没有就什么都不画（从不画
 * 假的「0 个技能」行）。没有投影时六面不画——后端没给明细，不是「六面皆空」。
 */
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ResourcesBootState } from "@/bridge/types";
import { bootFacts } from "@/store/sessions";
import { LOADOUT_FACE_IDS, loadoutFor, type SessionLoadoutState } from "@/store/loadout";
import { blockOpen, sectionOpen, toggleBlockOpen, toggleSection } from "@/store/loadout-view";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { CircleAlertIcon, ListChecksIcon, LockIcon, TriangleAlertIcon } from "lucide-react";
import { cn } from "cn";
import { FACE_LABEL_KEYS, LoadoutFaceStack, faceCounts } from "./loadout-faces";

/** 最近一次装载的资源清单（事实流，bootFacts：订阅即得现值、跨重连保留——
 *  这里描述的是「本会话装载了什么」，取保留值是正确语义；与播报清单的分野
 *  见 store 两 signal 的注释） */
export function bootResources(): ResourcesBootState | undefined {
  const phases = bootFacts.value;
  return phases.findLast((phase): phase is ResourcesBootState => phase.phase === "resources");
}

/** 分区头的键盘开合（Enter / 空格；输入法组合中的回车不算） */
function headKeyDown(event: ReactKeyboardEvent<HTMLElement>, onToggle: () => void): void {
  const native = event.nativeEvent as KeyboardEvent;
  if (native.isComposing || native.keyCode === 229) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    onToggle();
  }
}

/**
 * 可折叠头行的公共基调：折叠暗示不靠尖角图标（行右侧不放 chevron），靠颜色
 * 过渡——静默次要色，hover / 键盘聚焦提亮到前景色（transition-colors 纯颜色
 * 过渡，不带底色；reduce-motion 关过渡）。开合状态读 aria-expanded。
 */
const HEAD_CLASS =
  "flex w-full cursor-default items-center gap-1.5 rounded-md px-1 py-1 text-left text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-none motion-reduce:transition-none select-none";

export function LoadoutBlock(props: { sessionId: string }) {
  useReactive();
  const boot = bootResources();
  const loadout = loadoutFor(props.sessionId);
  if (!boot && !loadout) return null;
  // key：换会话（同一实例换 sessionId）时块体整体重置——子代理配置弹层的
  // 开位复位（v1 review nit 17 同款纪律）
  return <LoadoutBlockBody key={props.sessionId} sessionId={props.sessionId} boot={boot} loadout={loadout} />;
}

function LoadoutBlockBody(props: { sessionId: string; boot?: ResourcesBootState; loadout?: SessionLoadoutState }) {
  useReactive();
  const editable = props.loadout?.editable === true;
  const faces = props.loadout?.faces;
  const open = blockOpen(props.sessionId, editable);
  const toggle = () => toggleBlockOpen(props.sessionId, editable);
  const warnings = props.boot?.skillWarnings ?? [];
  const errors = props.boot?.extensionErrors ?? [];
  const untrusted = props.boot?.trusted === false;
  const trouble = warnings.length + errors.length + (untrusted ? 1 : 0);
  // 摘要行的各面生效数：只画有生效项的面（从不画假的「0 个技能」）
  const summary = LOADOUT_FACE_IDS.map((face) => ({ face, count: faceCounts(face, faces?.[face]).effective }))
    .filter((entry) => entry.count > 0)
    .map((entry) => `${t(FACE_LABEL_KEYS[entry.face])} ${entry.count}`)
    .join(" · ");
  const label = `${t(K.session.loadoutTrigger)} · ${t(open ? K.session.loadout.sectionExpanded : K.session.loadout.sectionCollapsed)}`;
  return (
    <div data-testid="loadout-block" className="flex flex-col gap-1.5 pb-2 select-text">
      <div
        role="button"
        tabIndex={0}
        data-testid="loadout-block-toggle"
        aria-label={label}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={(event) => headKeyDown(event, toggle)}
        className={cn(HEAD_CLASS, "group/block")}
      >
        <ListChecksIcon aria-hidden className="size-3.5 shrink-0 text-faint" />
        <span data-testid="loadout-block-title" className="shrink-0 font-medium text-foreground">
          {t(K.session.loadoutTitle)}
        </span>
        {summary ? (
          // 摘要是这行的「行文字」：faint 随 hover / 键盘聚焦提亮到前景色（标题
          // 本就前景色；语义色的警告合计与锁标不让位）
          <span
            data-testid="loadout-block-summary"
            className="min-w-0 flex-1 truncate text-2xs leading-4 text-faint tabular-nums group-hover/block:text-foreground group-focus-visible/block:text-foreground"
          >
            {summary}
          </span>
        ) : (
          <span className="min-w-0 flex-1" aria-hidden />
        )}
        {trouble > 0 ? (
          <span
            data-testid="loadout-block-trouble"
            title={t(K.session.loadoutTrouble, { count: trouble })}
            className="inline-flex shrink-0 items-center gap-0.5 text-xs leading-4 text-warning"
          >
            <TriangleAlertIcon aria-hidden className="size-3" />
            {trouble}
          </span>
        ) : null}
        {editable ? (
          <span
            data-testid="loadout-block-editable"
            className="shrink-0 rounded-xs bg-accent px-1 text-2xs leading-4 text-accent-foreground"
          >
            {t(K.session.loadoutEditableHint)}
          </span>
        ) : null}
        {/* 定稿态一把锁（有投影才画——没投影不是「已定稿」）：六个面头不再各画一遍 */}
        {!editable && faces ? (
          <span
            data-testid="loadout-block-finalized"
            title={t(K.session.loadout.finalizedReadOnly)}
            className="flex shrink-0 items-center text-faint"
          >
            <LockIcon aria-hidden className="size-3" />
          </span>
        ) : null}
      </div>
      {open ? (
        <div data-testid="loadout-block-body" className="ml-2 flex flex-col gap-2 border-l border-line pb-1 pl-3">
          <LoadoutWarnings sessionId={props.sessionId} boot={props.boot} />
          {faces ? (
            <LoadoutFaceStack sessionId={props.sessionId} faces={faces} editable={editable} />
          ) : (
            <p data-testid="loadout-unavailable" className="px-1.5 py-1 text-xs leading-4 text-muted-foreground">
              {t(K.session.loadoutUnavailable)}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 警告段：技能警告（可折叠，缺省展开——警告是装载里最要紧的内容，不藏在
 * 第二次点击后面；开合位与六面分区同仓，sectionKey = "warnings"）、扩展错误
 * 与不受信警示（各自只在场时画）。v1 横幅警告段的测试位
 * banner-warnings-head/-body 原样保留。
 */
function LoadoutWarnings(props: { sessionId: string; boot?: ResourcesBootState }) {
  useReactive();
  const warnings = props.boot?.skillWarnings ?? [];
  const errors = props.boot?.extensionErrors ?? [];
  const untrusted = props.boot?.trusted === false;
  if (warnings.length === 0 && errors.length === 0 && !untrusted) return null;
  const warningsOpen = sectionOpen(props.sessionId, "warnings", true);
  const toggleWarnings = () => toggleSection(props.sessionId, "warnings", true);
  const warningLabel = t(K.banner.warnings, { count: warnings.length });
  return (
    <div data-testid="loadout-warnings" className="flex flex-col gap-2">
      {warnings.length > 0 ? (
        <div className="flex flex-col gap-1">
          <div
            role="button"
            tabIndex={0}
            data-testid="banner-warnings-head"
            aria-label={`${warningLabel} · ${t(warningsOpen ? K.session.loadout.sectionExpanded : K.session.loadout.sectionCollapsed)}`}
            aria-expanded={warningsOpen}
            onClick={toggleWarnings}
            onKeyDown={(event) => headKeyDown(event, toggleWarnings)}
            // 语义色不让位给前景色：同一语言的提亮走不透明度（静默 85%，hover /
            // 键盘聚焦 100%）——色相不变，深浅变化即「可折叠」的暗示
            className={cn(HEAD_CLASS, "font-medium text-warning/85 hover:text-warning focus-visible:text-warning")}
          >
            <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
            {warningLabel}
          </div>
          {warningsOpen ? (
            <div data-testid="banner-warnings-body" className="flex flex-col gap-2 px-1.5">
              {warnings.map((warning, index) => (
                <div key={`${warning.path ?? ""}-${index}`} className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-xs leading-4 wrap-anywhere">{warning.message}</span>
                  {warning.path ? (
                    <span className="truncate font-mono text-2xs leading-4 text-faint" title={warning.path}>
                      {warning.path}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {errors.length > 0 ? (
        <div className="flex flex-col gap-1">
          <div
            data-testid="loadout-extension-errors-head"
            className="flex items-center gap-1.5 px-1 py-1 text-xs font-medium text-destructive"
          >
            <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
            {t(K.session.loadoutExtensionErrors, { count: errors.length })}
          </div>
          <div data-testid="loadout-extension-errors-body" className="flex flex-col gap-1 px-1.5">
            {errors.map((error, index) => (
              <span key={index} className="text-xs leading-4 wrap-anywhere text-muted-foreground">
                {error}
              </span>
            ))}
          </div>
        </div>
      ) : null}
      {untrusted ? (
        <div data-testid="loadout-untrusted" className="flex items-start gap-1.5 px-1 py-1 text-xs leading-4 text-destructive">
          <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
          <span>{t(K.session.bootUntrusted)}</span>
        </div>
      ) : null}
    </div>
  );
}
