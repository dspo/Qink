/**
 * composer 输入道的安静小行（设计规格 §9.4 自上而下的 B 组）：无模型行、等待
 * 行、图片提示、扩展状态行、扩展工作指示。共同的视觉语言是「安静一行」——
 * 小图标加 faint 小字，无卡片、不拦截点击；没有内容就不占位。
 *
 * v1 的 session/composer/input.tsx 里同名各行是行为规格（testid、文案、交互
 * 逐一照旧）：session-no-model/-retry、session-waiting/-count/-jump、
 * session-image-notice、session-status、session-widget(-{key})。
 */
import { AlertCircle } from "lucide-react";
import { useReactive } from "@/ui/reactive";
import { K, t } from "@/ui/i18n";
import { Button } from "@/components/ui/button";
import { pendingAnswerCount, viewFor } from "@/store/sessions";
import { requestAskJump } from "@/store/ask-drafts";

/** 没有模型不是死 composer：一行点名原因，带自己的重试 */
export function NoModelRow(props: { onRetry: () => void }) {
  return (
    <div data-testid="session-no-model" className="flex items-start gap-1.5">
      <AlertCircle className="mt-0.5 size-2.5 shrink-0 text-faint" />
      <span className="min-w-0 flex-1 text-xs leading-4 text-faint">{t(K.session.modelsEmpty)}</span>
      <Button variant="outline" size="xs" className="-my-0.5 shrink-0" data-testid="session-no-model-retry" onClick={props.onRetry}>
        {t(K.engine.retry)}
      </Button>
    </div>
  );
}

/**
 * 等待用户行：模型在等应答（待答提问 + 挂起的界面请求）。待答计数与「去回答」
 * 跳转（issue_14）同源同现：待答的卡（提问卡、扩展请求卡）都住在转录末尾，
 * 用户可能正翻着历史——跳转把它带回眼前。订阅 pendingUi 与 views（计数随
 * 应答/收据回落）。
 */
export function WaitingRow(props: { sessionId: string }) {
  useReactive();
  const view = viewFor(props.sessionId);
  const count = pendingAnswerCount(props.sessionId);
  return (
    <div data-testid="session-waiting" className="flex items-center gap-1.5">
      <AlertCircle className="size-2.5 shrink-0 text-warning" />
      <span className="text-xs text-warning">{t(K.session.waitingConfirmation)}</span>
      <span data-testid="session-waiting-count" className="text-xs tabular-nums text-warning">
        {t(K.session.waitingCount, { n: count })}
      </span>
      {count > 0 ? (
        <Button variant="outline" size="xs" className="-my-0.5" data-testid="session-waiting-jump" onClick={() => requestAskJump()}>
          {t(K.session.waitingJump)}
        </Button>
      ) : null}
    </div>
  );
}

/** 图片的安静提示：模型不收、超过张数——faint 一行，4 秒自散（计时器住 store） */
export function ImageNotice(props: { text: string }) {
  return (
    <div data-testid="session-image-notice" className="flex items-center gap-1.5">
      <AlertCircle className="size-2.5 shrink-0 text-faint" />
      <span className="min-w-0 text-xs leading-4 text-faint">{props.text}</span>
    </div>
  );
}

/** 扩展 setStatus 的状态行：多键的文案按序「 · 」连接（空键已滤） */
export function StatusLine(props: { text: string }) {
  return (
    <div data-testid="session-status" className="min-w-0 text-xs leading-4 text-faint">
      {props.text}
    </div>
  );
}

/**
 * 扩展 setWidget 的工作指示：只读文本行。placement 决定挂在编辑器上方还是
 * 编辑器与页脚之间；testID 由调用方按「一块叫 session-widget、多块带键名」
 * 的 v1 纪律给。
 */
export function WidgetBlock(props: { testID: string; lines: string[] }) {
  return (
    <div data-testid={props.testID} className="flex flex-col items-start gap-0.5">
      {props.lines.map((line, index) => (
        <span key={index} className="text-xs leading-4 text-faint">
          {line}
        </span>
      ))}
    </div>
  );
}
