/**
 * 预览面板：图片（readImage → <img>）、文本（shiki 高亮 + 行号）、二进制
 * 提示、超大截断（readRange 前 64 KiB）。路由判定在 preview.ts（纯函数）。
 * nonce 变化（fsChanged 命中预览文件）触发重读。
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { FsApi } from "../fs";
import { baseName, relativePath } from "../tree";
import {
  LARGE_PREVIEW_BYTES,
  classifyPreview,
  decodeRangeText,
  formatSize,
  isImagePath,
} from "../preview";
import { highlightPath, highlighterIsReady, onHighlighterReady, plainCodeHtml } from "../highlight";

type PreviewState =
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "image"; dataUrl: string; size: number }
  | { status: "binary"; size: number }
  | {
      status: "text";
      text: string;
      size: number;
      encoding: string;
      truncated: { shown: number; total: number } | null;
    };

interface PreviewProps {
  api: FsApi;
  path: string;
  nonce: number;
  root: string;
}

/** 文本视图：高亮器就绪前落普通 <pre>，就绪后自动重渲染（行号 CSS counter） */
function TextView({ text, path }: { text: string; path: string }) {
  const ready = useSyncExternalStore(onHighlighterReady, highlighterIsReady);
  const html = useMemo(() => highlightPath(text, path) ?? plainCodeHtml(text), [text, path, ready]);
  // 内容自产受信：shiki 与 plainCodeHtml 都对源码做了 HTML 转义
  return <div className="code-view" dangerouslySetInnerHTML={{ __html: html }} />;
}

export function Preview({ api, path, nonce, root }: PreviewProps) {
  const [state, setState] = useState<PreviewState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    (async (): Promise<PreviewState> => {
      if (isImagePath(path)) {
        const image = await api.readImage(path);
        // 只接受 data:image/（宿主契约如此；防御性再验一次）
        if (!image.dataUrl.startsWith("data:image/")) {
          return { status: "error", error: "图片数据格式不对（非 data:image/）" };
        }
        return { status: "image", dataUrl: image.dataUrl, size: image.size };
      }
      const result = await api.readText(path);
      const kind = classifyPreview(path, result);
      if (kind === "binary") return { status: "binary", size: result.size };
      if (kind === "large") {
        const range = await api.readRange(path, 0, LARGE_PREVIEW_BYTES);
        return {
          status: "text",
          text: decodeRangeText(range.data),
          size: result.size,
          encoding: "utf-8",
          truncated: { shown: Math.min(LARGE_PREVIEW_BYTES, range.total), total: range.total },
        };
      }
      return {
        status: "text",
        text: result.text ?? "",
        size: result.size,
        encoding: result.encoding ?? "utf-8",
        truncated: null,
      };
    })()
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch((failure: unknown) => {
        if (!cancelled) {
          setState({ status: "error", error: failure instanceof Error ? failure.message : String(failure) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [api, path, nonce]);

  return (
    <div className="preview">
      <div className="preview-meta">
        <span className="preview-path" title={path}>
          {relativePath(root, path)}
        </span>
        {state.status !== "loading" && state.status !== "error" && (
          <span className="preview-size">{formatSize(state.size)}</span>
        )}
        {state.status === "text" && <span className="preview-encoding">{state.encoding}</span>}
      </div>
      {state.status === "loading" && <div className="preview-note">读取中…</div>}
      {state.status === "error" && <div className="preview-note preview-error">{state.error}</div>}
      {state.status === "binary" && (
        <div className="preview-note">
          <p className="preview-note-title">二进制文件</p>
          <p>无法以文本预览（{formatSize(state.size)}）。</p>
        </div>
      )}
      {state.status === "image" && (
        <div className="preview-image-wrap">
          <img className="preview-image" src={state.dataUrl} alt={baseName(path)} />
        </div>
      )}
      {state.status === "text" && (
        <>
          {state.truncated && (
            <div className="preview-truncated">
              文件过大（{formatSize(state.truncated.total)}），仅展示前 {formatSize(state.truncated.shown)}。
            </div>
          )}
          <TextView text={state.text} path={path} />
        </>
      )}
    </div>
  );
}
