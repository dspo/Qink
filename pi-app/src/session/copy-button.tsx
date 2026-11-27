/**
 *  copy-button.tsx 的移植：唯一的复制控件——一个图标，闪成对勾 900ms
 * 后回落。文案只进 tooltip 与无障碍名（§4.3/§4.5），一排操作读起来是图标
 * 不是中文。虚拟化列表会回收行，闪烁状态放在模块级的表里、按所有者的键索引
 * （开合状态的同款约定，issue #20 §10.1）。剪贴板用 ui/clipboard.ts 的
 * copyText（带超时兜底，Qt WebEngine 的权限由宿主任务处理）。
 */
import { signal } from "@preact/signals-core";
import { View } from "../ui/nsh";
import { Glyph, type GlyphName } from "../ui/glyphs";
import { copyText } from "../ui/clipboard";
import { K, t } from "../ui/i18n";
import { token } from "../ui/tokens";
import { useReactive } from "../ui/reactive";

const flashed = signal<Record<string, boolean>>({});

export function CopyButton(props: {
  testID: string;
  flashKey: () => string;
  label: string;
  text: () => string;
  glyph?: GlyphName;
  size?: number;
  /** 左移一点，让图标的墨线与文本左缘对齐 */
  offset?: number;
}) {
  useReactive();
  const copied = () => flashed.value[props.flashKey()] ?? false;
  const copy = () => {
    const key = props.flashKey();
    flashed.value = { ...flashed.value, [key]: true };
    // 写不写成功都闪：失败没有可展示的去处（ 同一选择）
    void copyText(props.text()).catch(() => {});
    setTimeout(() => {
      const next = { ...flashed.value };
      delete next[key];
      flashed.value = next;
    }, 900);
  };
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={copied() ? t(K.session.copied) : props.label}
      tooltip={copied() ? t(K.session.copied) : props.label}
      class="h-5 w-5 items-center justify-center rounded self-start hover:bg-hover active:opacity-70 focus-visible:bg-hover"
      style={{ marginLeft: props.offset ?? 0 }}
      onPress={copy}
    >
      <Glyph
        name={copied() ? "check" : (props.glyph ?? "copy")}
        size={props.size ?? 10}
        tint={copied() ? token("up") : token("muted-foreground")}
      />
    </View>
  );
}
