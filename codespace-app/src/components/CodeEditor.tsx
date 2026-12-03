/**
 * CM6 与 React 的集成层（镜像 pi-app/src/session/composer.tsx 的纪律）：
 * 编辑器经工厂装进 host div，effect cleanup 必须 view.destroy()（StrictMode
 * 双挂载安全）；回调现写进 ref，避免闭包过期。path / readOnly 变化即重建
 * （语言与只读态是创建期配置）；docToken 驱动程序化 setDoc（写前比对防
 * 回环）；dark 经 Compartment 重配，不动文档；blame 数据经 setBlame 投影
 * （path / readOnly 重建后也要重投，effect 依赖里带上重建键）；
 * focusLine 驱动搜索跳转（gotoLine）：token 递增使重复点同一行也重新
 * 定位；effect 声明在创建 / setDoc 之后，文件未加载时 Preview 先加载
 * 再挂编辑器，挂载轮 focusLine 必在文档就绪后执行。
 */
import { useEffect, useRef } from "react";
import type { GitBlameLine } from "../bridge/types";
import { createCodeEditor, type CodeEditor as CodeEditorHandle } from "../editor";

interface CodeEditorProps {
  path: string;
  /** 基准文本（会话快照的 view.text）；只在 docToken 变化时程序化写入 */
  doc: string;
  docToken: number;
  dark: boolean;
  readOnly: boolean;
  /** blame 内联 gutter 数据；null = 关闭（移除 gutter） */
  blame: readonly GitBlameLine[] | null;
  /** 搜索跳转目标行（1-based）；token 递增触发重复跳转；null = 无跳转 */
  focusLine?: { line: number; token: number } | null;
  onChange: (text: string) => void;
  onSave: () => void;
}

export function CodeEditor(props: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<CodeEditorHandle | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const handle = createCodeEditor({
      parent: host,
      doc: propsRef.current.doc,
      path: propsRef.current.path,
      dark: propsRef.current.dark,
      readOnly: propsRef.current.readOnly,
      onChange: (text) => propsRef.current.onChange(text),
      onSave: () => propsRef.current.onSave(),
    });
    handleRef.current = handle;
    return () => {
      handleRef.current = null;
      handle.destroy();
    };
  }, [props.path, props.readOnly]);

  // 程序化替换只认 docToken（重载 / 外部干净刷新）；用户编辑不回写
  useEffect(() => {
    handleRef.current?.setDoc(propsRef.current.doc);
  }, [props.docToken]);

  useEffect(() => {
    handleRef.current?.setDark(props.dark);
  }, [props.dark]);

  // blame 投影：数据变化或编辑器重建（path / readOnly 键）后重投；
  // 声明在重建 effect 之后，同一轮 commit 里顺序执行，新 handle 必已就位
  useEffect(() => {
    handleRef.current?.setBlame(props.blame);
  }, [props.blame, props.path, props.readOnly]);

  // 搜索跳转：focusLine 变化（token 递增）或编辑器重建后重投；
  // 声明在创建 / setDoc effect 之后，同一轮 commit 里文档必已就绪
  useEffect(() => {
    if (props.focusLine) handleRef.current?.gotoLine(props.focusLine.line);
  }, [props.focusLine, props.path, props.readOnly]);

  return <div className="editor-host" ref={hostRef} />;
}
