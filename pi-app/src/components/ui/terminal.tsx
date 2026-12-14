/**
 * 输出预览终端（对话原语）：只读的终端画面，给后台 bash 任务的输出预览用。
 *
 * - xterm.js 按需加载：第一次展开预览时才下载（动态 import，不进首屏）；加载
 *   之前画一块同高的占位。
 * - 只读：没有键盘输入、不画光标；输出按固定间隔**拉**（调用方给 `read`，
 *   从字节偏移接力到 `nextOffset`），任务还在产出时（`live()`）一直拉，结束后
 *   读到尾即停。原始字节在这里用流式 TextDecoder 解——多字节字符被偏移切断
 *   也不会坏。
 * - 跟随：贴着底部时新输出自动跟着走；用户往上翻即暂停，右下角出「回到最新」。
 * - 配色跟随应用主题：底色与前景色取页面的 `--inset` / `--foreground`，ANSI
 *   十六色按浅深各一套。
 *
 * 字距由 xterm 自己排版，宽度随容器（FitAddon + ResizeObserver）。高度：在跑
 * 的任务用调用方给的（缺省 240px）；已结束的任务按内容的行数收高（上限仍是
 * 调用方给的高度）——定高前先预读个头，不先写后缩。
 */
import { useEffect, useRef, useState } from "react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { K, t } from "@/ui/i18n";
import "./terminal.css";

import type { Terminal as XTerm, ITheme } from "@xterm/xterm";
import type { FitAddon as XTermFitAddon } from "@xterm/addon-fit";

/** 一拍的读取结果：base64 的原始字节、下一次的偏移、当前文件字节数 */
export interface TerminalChunk {
  chunk: string;
  nextOffset: number;
  size: number;
}

/** 主题源：与 Markdown 宿主同一个形状（get 取现值，订阅变化） */
export interface TerminalThemeSource {
  get(): "dark" | "light";
  subscribe(callback: () => void): () => void;
}

export interface OutputTerminalProps {
  /** 从字节偏移读一拍；失败由调用方回 null（这一拍没读到，下一拍再试） */
  read: (offset: number) => Promise<TerminalChunk | null>;
  /** 任务是否还在产出输出：为真时一直拉；转假后读到尾即停 */
  live: () => boolean;
  /** 第一次读取从哪里开始（缺省 0） */
  initialOffset?: number;
  theme: TerminalThemeSource;
  /** 容器高度（px），缺省 240 */
  height?: number;
  /** 拉取间隔（ms），缺省 500 */
  pollMs?: number;
  testID?: string;
  className?: string;
}

/** xterm 模块的最小形状（真实模块由动态 import 取得；测试注入替身） */
export interface TerminalModule {
  Terminal: typeof XTerm;
  FitAddon: typeof XTermFitAddon;
}

let injectedLoader: (() => Promise<TerminalModule>) | null = null;

/** 测试注入口：换掉 xterm 的加载（happy-dom 里跑不了真终端）；传 null 恢复 */
export function setTerminalLoader(loader: (() => Promise<TerminalModule>) | null): void {
  injectedLoader = loader;
}

async function loadXterm(): Promise<TerminalModule> {
  const [xterm, fit] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/xterm/css/xterm.css"),
  ]);
  return { Terminal: xterm.Terminal, FitAddon: fit.FitAddon };
}

/** 等宽基调：与代码面同一套字体 */
const MONO = '"Geist Mono Variable", "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

/** 已结束的任务定高前最多预读的拍数与字节数（超过就按上限高，余下的边拉边写） */
const PREVIEW_HEAD_READS = 8;
const PREVIEW_HEAD_BYTES = 256 * 1024;

/** ANSI 十六色：浅深各一套（亮色在浅底上压暗、在深底上提亮） */
const ANSI_LIGHT: ITheme = {
  black: "#000000",
  red: "#cd3131",
  green: "#00bc00",
  yellow: "#949800",
  blue: "#0451a5",
  magenta: "#bc05bc",
  cyan: "#0598bc",
  white: "#555555",
  brightBlack: "#666666",
  brightRed: "#cd3131",
  brightGreen: "#14ce14",
  brightYellow: "#b5ba00",
  brightBlue: "#0451a5",
  brightMagenta: "#bc05bc",
  brightCyan: "#0598bc",
  brightWhite: "#a5a5a5",
};
const ANSI_DARK: ITheme = {
  black: "#000000",
  red: "#cd3131",
  green: "#0dbc79",
  yellow: "#e5e510",
  blue: "#2472c8",
  magenta: "#bc3fbc",
  cyan: "#11a8cd",
  white: "#e5e5e5",
  brightBlack: "#666666",
  brightRed: "#f14c4c",
  brightGreen: "#23d18b",
  brightYellow: "#f5f543",
  brightBlue: "#3b8eea",
  brightMagenta: "#d670d6",
  brightCyan: "#29b8db",
  brightWhite: "#ffffff",
};

/** 行高（12px × 1.35）与上下内边距之和 */
const ROW_H = 16.2;
const PAD_Y = 12;
/** 画面至少 3 行 */
const MIN_ROWS = 3;

function heightOfRows(rows: number, maxHeight: number): number {
  return Math.min(maxHeight, Math.max(MIN_ROWS, rows) * ROW_H + PAD_Y);
}

/** 文本占多少行（换行数；末行没有换行符也算一行） */
function lineCountOf(text: string): number {
  if (text.length === 0) return 0;
  let lines = 0;
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) === 10) lines += 1;
  return text.endsWith("\n") ? lines : lines + 1;
}

function base64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** 页面的主题变量 → xterm 主题（底色凹面、前景正文色、选区主色淡底） */
function themeOf(host: HTMLElement, dark: boolean): ITheme {
  const style = getComputedStyle(host);
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
    background: token("--inset", dark ? "#101013" : "#f7f7f9"),
    foreground: token("--foreground", dark ? "#e8e8ea" : "#000000"),
    cursor: "transparent",
    cursorAccent: "transparent",
    selectionBackground: token("--brand-tint", "rgba(109, 90, 224, 0.18)"),
    selectionForeground: undefined,
    ...(dark ? ANSI_DARK : ANSI_LIGHT),
  };
}

export function OutputTerminal(props: OutputTerminalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  // 最新的 read / live：轮询循环只起一次，回调换了不用重建终端
  const latest = useRef(props);
  latest.current = props;
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  const [following, setFollowing] = useState(true);
  // 已结束的任务按内容的行数定高（短输出不留一大块空画面）；在跑的任务用调用方给的高度
  const [rows, setRows] = useState<number | null>(null);
  // 终端实例与贴底跟随位：按钮（回到最新）与轮询循环都要用
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<XTermFitAddon | null>(null);
  const followRef = useRef(true);

  useEffect(() => {
    let disposed = false;
    let term: XTerm | null = null;
    let observer: ResizeObserver | null = null;
    let unsubscribeTheme: (() => void) | null = null;
    let timer: number | null = null;
    const decoder = new TextDecoder();
    followRef.current = true;
    setFollowing(true);

    const host = hostRef.current;
    if (!host) return;

    (async () => {
      const mod = await (injectedLoader ?? loadXterm)();
      if (disposed) return;
      // 已结束的任务先读个头再定高：内容收得进一屏就按行数收高。读完整个头
      // （或超过上限）才建终端——先写后缩会让上面几行掉进回滚区
      let preface = "";
      let offset = latest.current.initialOffset ?? 0;
      let whole = false;
      if (!latest.current.live()) {
        const head = new TextDecoder();
        for (let reads = 0; reads < PREVIEW_HEAD_READS; reads += 1) {
          const chunk = await latest.current.read(offset);
          if (disposed) return;
          if (!chunk) break;
          preface += head.decode(base64Bytes(chunk.chunk), { stream: true });
          offset = chunk.nextOffset;
          whole = offset >= chunk.size;
          if (whole || preface.length >= PREVIEW_HEAD_BYTES) {
            whole = whole && preface.length < PREVIEW_HEAD_BYTES;
            break;
          }
        }
        preface += head.decode();
      }
      const maxRows = Math.floor(((latest.current.height ?? 240) - PAD_Y) / ROW_H);
      setRows(whole ? Math.max(1, lineCountOf(preface) + 1) : maxRows);
      const dark = latest.current.theme.get() === "dark";
      const terminal = new mod.Terminal({
        cursorBlink: false,
        cursorStyle: "underline",
        cursorInactiveStyle: "none",
        disableStdin: true,
        // 管道里的行以 \n 结束（没有 tty 把它换成 \r\n）：按 \r\n 处理
        convertEol: true,
        fontSize: 12,
        fontFamily: MONO,
        fontWeight: "400",
        fontWeightBold: "500",
        lineHeight: 1.35,
        scrollback: 5000,
        minimumContrastRatio: 1,
        overviewRuler: { width: 0 },
        theme: themeOf(host, dark),
      });
      const fit = new mod.FitAddon();
      terminal.loadAddon(fit);
      terminal.open(host);
      fit.fit();
      term = terminal;
      termRef.current = terminal;
      fitRef.current = fit;
      // 用户往上翻 = 暂停跟随；回到最底 = 恢复
      terminal.onScroll(() => {
        const buffer = terminal.buffer.active;
        followRef.current = buffer.viewportY >= buffer.baseY;
        setFollowing(followRef.current);
      });
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => {
          try {
            fit.fit();
          } catch {
            // 容器此刻没有布局（隐藏/卸载中）：下一帧再量
          }
        });
        observer.observe(host);
      }
      unsubscribeTheme = latest.current.theme.subscribe(() => {
        terminal.options.theme = themeOf(host, latest.current.theme.get() === "dark");
      });
      setLoading(false);
      if (preface) {
        terminal.write(preface);
        if (followRef.current) terminal.scrollToBottom();
      }
      if (whole) return;
      void pump(terminal, offset);
    })().catch((error: unknown) => {
      if (disposed) return;
      setFailure(error instanceof Error ? error.message : String(error));
      setLoading(false);
    });

    /** 拉取循环：在跑时按间隔拉，结束后追平即停 */
    async function pump(terminal: XTerm, offset: number): Promise<void> {
      for (;;) {
        if (disposed) return;
        let caughtUp = false;
        try {
          const chunk = await latest.current.read(offset);
          if (disposed) return;
          if (chunk) {
            if (chunk.chunk) {
              const text = decoder.decode(base64Bytes(chunk.chunk), { stream: true });
              const stick = followRef.current;
              terminal.write(text, () => {
                if (!disposed && stick) terminal.scrollToBottom();
              });
            }
            offset = chunk.nextOffset;
            caughtUp = offset >= chunk.size;
          }
        } catch {
          // 这一拍没读到：下一拍再试
        }
        if (caughtUp && !latest.current.live()) return;
        await new Promise<void>((resolve) => {
          timer = window.setTimeout(resolve, latest.current.pollMs ?? 500);
        });
      }
    }

    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      observer?.disconnect();
      unsubscribeTheme?.();
      termRef.current = null;
      fitRef.current = null;
      // xterm 的 write 是异步的：等在途的写完再销毁，免得它回调到已卸载的 DOM
      const instance = term;
      term = null;
      instance?.write("", () => instance.dispose());
    };
  }, []);

  return (
    <div
      data-slot="terminal"
      data-testid={props.testID}
      className={cn("terminal-host relative overflow-hidden rounded-md bg-inset", props.className)}
      style={{ height: rows === null ? (props.height ?? 240) : heightOfRows(rows, props.height ?? 240) }}
    >
      <div ref={hostRef} className="h-full w-full" />
      {loading ? (
        <div data-testid={props.testID ? `${props.testID}-loading` : undefined} className="absolute inset-0 grid place-items-center text-xs text-faint">
          {t(K.ui.terminalLoading)}
        </div>
      ) : null}
      {failure ? (
        <div data-testid={props.testID ? `${props.testID}-failed` : undefined} className="absolute inset-0 grid place-items-center px-4 text-center text-xs text-destructive">
          {t(K.ui.terminalFailed, { error: failure })}
        </div>
      ) : null}
      {!loading && !following ? (
        <Button
          variant="outline"
          size="xs"
          data-testid={props.testID ? `${props.testID}-jump` : "terminal-jump"}
          className="absolute right-2 bottom-2 shadow-sm"
          onClick={() => {
            // 回到最新：滚到底并恢复跟随
            followRef.current = true;
            termRef.current?.scrollToBottom();
            setFollowing(true);
          }}
        >
          {t(K.ui.terminalLatest)}
        </Button>
      ) : null}
    </div>
  );
}
