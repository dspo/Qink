/**
 * composer 的附件缩略图条：一排 64px 小图，从进入管线起就有可见的存在——
 * 占位是进行中的 spinner（role=status），就绪换成缩略图（右上角移除钮），
 * 失败留在条上（role=alert）带重试与移除。缩略图直接吃内存里的 data URI
 * （attachments.ts 的归一化结果），不出网。
 *
 * v1 的 session/composer/input.tsx 同名条是行为规格：session-attachments、
 * session-attachment-{id} / -remove-{id} / -retry-{id} 逐一照旧。三态的判定
 * 与张数上限住 store/composer 与 session/attachments（保留的纯逻辑），本组件
 * 只画。
 */
import { RotateCcw, TriangleAlert, X } from "lucide-react";
import { K, t } from "@/ui/i18n";
import { Spinner } from "@/components/ui/spinner";
import { imageDataUri, type AttachmentEntry } from "@/session/attachments";

/** 一个附件槽位：占位 / 就绪 / 失败三种样子，同一个 testID 便于断言 */
function AttachmentChip(props: { entry: AttachmentEntry; onRemove: (id: string) => void; onRetry: (id: string) => void }) {
  const { entry } = props;
  const frame = "flex size-16 items-center justify-center rounded-md border border-line bg-muted";
  return (
    <div data-testid={`session-attachment-${entry.id}`} className="relative">
      {entry.status === "preparing" ? (
        <div role="status" aria-label={t(K.session.imagePreparing)} className={frame}>
          <Spinner className="size-3 text-muted-foreground motion-reduce:animate-none" />
        </div>
      ) : entry.status === "ready" ? (
        <div className="flex size-16 items-center justify-center overflow-hidden rounded-md border border-line bg-muted">
          <img src={imageDataUri(entry.image)} alt={t(K.session.imageAttachment)} className="block size-full object-cover" />
        </div>
      ) : (
        <div role="alert" aria-label={t(K.session.imageFailed)} className={`${frame} flex-col gap-0.5`}>
          <TriangleAlert className="size-3 text-destructive" />
          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid={`session-attachment-retry-${entry.id}`}
              aria-label={t(K.engine.retry)}
              title={t(K.engine.retry)}
              className="flex size-4 items-center justify-center rounded-xs text-muted-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => props.onRetry(entry.id)}
            >
              <RotateCcw className="size-2.5" />
            </button>
            <button
              type="button"
              data-testid={`session-attachment-remove-${entry.id}`}
              aria-label={t(K.session.imageRemove)}
              title={t(K.session.imageRemove)}
              className="flex size-4 items-center justify-center rounded-xs text-muted-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => props.onRemove(entry.id)}
            >
              <X className="size-2.5" />
            </button>
          </div>
        </div>
      )}
      {/* 就绪的移除按钮挂右上角（失败的自带移除，不重复画） */}
      {entry.status === "ready" ? (
        <button
          type="button"
          data-testid={`session-attachment-remove-${entry.id}`}
          aria-label={t(K.session.imageRemove)}
          title={t(K.session.imageRemove)}
          className="absolute -right-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full border border-line bg-popover text-muted-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => props.onRemove(entry.id)}
        >
          <X className="size-2.5" />
        </button>
      ) : null}
    </div>
  );
}

/** 附件条：空条不占位 */
export function AttachmentStrip(props: {
  entries: AttachmentEntry[];
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}) {
  if (props.entries.length === 0) return null;
  return (
    // 横纵间距比常规 chip 宽一档：就绪态的移除钮向右上各探出 6px，间距不够
    // 会压到相邻缩略图；条右侧与首行上方同样留出探出的量
    <div data-testid="session-attachments" className="flex flex-wrap items-center gap-x-3 gap-y-3 pr-1.5">
      {props.entries.map((entry) => (
        <AttachmentChip key={entry.id} entry={entry} onRemove={props.onRemove} onRetry={props.onRetry} />
      ))}
    </div>
  );
}
