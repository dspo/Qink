/**
 * user 横幅 20 行钳制（1207 issue_4，旧批 issue_20）：默认只显示前 20 渲染
 * 视觉行，二次交互展开（并可收起回钳）；短消息（≤20 行）像素级现状零变化。
 * 只有横幅正文走本组件——图片缩略行、批注引用行由调用方放在钳制区外；
 * 复制按钮始终复制全文（调用方现状不变）。助手回复/思考泳道不钳。
 *
 * 钳制技术（设计定稿，禁止固定 px 高度钳制）：wrapper display:-webkit-box +
 * -webkit-line-clamp:20 + box-orient:vertical + overflow:hidden；钳制态
 * md-root/md-block 切 display:contents，p/pre/h 的行盒直接进 box 计数（跨块
 * 精确 20 视觉行，含代码块行、标题按实际行高计）；块间距钳制态改 margin
 * （flex gap 在 contents 下失效），值随调用方 root gap（--banner-clamp-gap）。
 * 代码块的 overflow-x:auto 在 line-clamp 行计数里是原子盒（整块算 1 行）——
 * 钳制态暂解横向滚动让代码行进入计数（banner-clamp.css，真浏览器实测）。
 * 20 行 = 当前 sheet 宽度下的渲染视觉行：line-clamp 按行盒计数，宽度重排
 * 天然自适应（窄=折行多=装得少，宽=装得多）。
 *
 * 溢出判定「先探后决」：首挂载/宽度变化/重新收起时先套钳制 CSS 量
 * scrollHeight>clientHeight（probing），≤20 行即撤钳（box 落回 contents，
 * 布局回到现状）；ResizeObserver 监听宿主宽度重估——只认宽度变化：钳制/
 * 平铺切换本身改宿主高度，高度回调不得触发再探（否则死循环）。展开态不钳、
 * 全文 DOM 保留（选择/复制/锚点可用），不因 resize 复位；状态 per-entry
 * local signal：卸载复位、不跨会话持久化。
 *
 * 二次交互（去文本化修订）：底部 44px 渐隐（明暗随 --muted 令牌、
 * pointer-events:none 不挡选择、无过渡——reduceMotion 静态）＋居中图标-only
 * pill chip：展开=双 chevron 下、收起=双 chevron 上（stroke currentColor）；
 * tooltip/aria-label 保留「展开全文」「收起」，aria-expanded 报开合。
 */
import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { useSignal } from "@preact/signals-react";
import { If, View } from "../ui/nsh";
import { Glyph } from "../ui/glyphs";
import { K, t } from "../ui/i18n";
import { useReactive } from "../ui/reactive";

export function BannerClamp(props: {
  /** 横幅正文（Markdown 全文）：DOM 始终完整，钳制只作用于布局 */
  children: ReactNode;
  /** 块间距（px）：与 Markdown styles.root.gap 一致——钳制态 gap 失效由 margin 接管 */
  blockGap: number;
  /** 测试注入：溢出测量结果（happy-dom 没有布局；List viewportHeight 注入同款纪律） */
  testHooks?: { overflow?: boolean };
}) {
  useReactive();
  const expanded = useSignal(false);
  const overflow = useSignal(false);
  const probing = useSignal(true);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);

  // 钳制态 = 未展开且（探测中或已确认溢出）：≤20 行探完即撤钳回到现状布局
  const clamped = () => !expanded.value && (probing.value || overflow.value);
  const label = () => t(expanded.value ? K.session.bannerCollapse : K.session.bannerExpand);
  const toggle = () => {
    expanded.value = !expanded.value;
    // 重新收起要再探：展开期间宽度可能已跨过临界点
    if (!expanded.value) probing.value = true;
  };

  // 溢出测量只在探测相位做（layoutEffect：paint 前量完，短消息不闪钳制帧）。
  // children 进依赖：正文重渲染后若还在探测相位跟着量；稳态早退不重复量
  useLayoutEffect(() => {
    const hook = props.testHooks?.overflow;
    if (hook !== undefined) {
      overflow.value = hook;
      probing.value = false;
      return;
    }
    if (expanded.value || !probing.value) return;
    const box = boxRef.current;
    if (!box) return;
    overflow.value = box.scrollHeight > box.clientHeight;
    probing.value = false;
  }, [probing.value, expanded.value, props.testHooks?.overflow, props.children]);

  // 宽度重估：RO 认宽度变化；平铺态的高度变化也再探（内容长高，如图片解码
  // 完成）——钳制态的高度变化是自家钳制/chip 切换的结果，不得回授（否则死循环）。
  // 测试注入在场时跳过真实测量道（happy-dom 的 RO 是永不回调的桩）
  useLayoutEffect(() => {
    if (props.testHooks?.overflow !== undefined) return;
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    let lastWidth = -1;
    let lastHeight = -1;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      const width = rect?.width ?? 0;
      const height = rect?.height ?? 0;
      const widthChanged = width !== lastWidth;
      const heightChanged = height !== lastHeight;
      lastWidth = width;
      lastHeight = height;
      if (expanded.value) return;
      // rAF 让一帧再进探测相位（照 ui/list 先例）：回调内同步写 signal 触发
      // 重渲染会级联成「ResizeObserver loop completed with undelivered
      // notifications」控制台错误；尺寸比较已在回调内做完，晚一帧无感
      if (widthChanged || (heightChanged && !overflow.value)) requestAnimationFrame(() => (probing.value = true));
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [props.testHooks?.overflow]);

  return (
    <View ref={hostRef} testID="banner-clamp" style={{ minWidth: 0 }}>
      {/* 渐隐的定位上下文：只罩钳制盒，chip 行压在它下缘之外 */}
      <View style={{ position: "relative" }}>
        <View
          ref={boxRef}
          testID="banner-clamp-box"
          class={clamped() ? "banner-clamp-box" : "banner-clamp-plain"}
          style={{ "--banner-clamp-gap": `${props.blockGap}px` } as CSSProperties}
        >
          {props.children}
        </View>
        <If when={!expanded.value && overflow.value}>
          <View testID="banner-clamp-fade" class="banner-clamp-fade" />
        </If>
      </View>
      <If when={expanded.value || overflow.value}>
        {/* 钳制态 marginTop:-14 压渐隐上缘；展开态无渐隐，4px 正常间距（设计稿） */}
        <View class="banner-clamp-chiprow" style={{ marginTop: expanded.value ? 4 : -14 }}>
          <View
            role="button"
            testID="banner-clamp-chip"
            class="banner-clamp-chip"
            tooltip={label()}
            accessibilityLabel={label()}
            accessibilityState={{ expanded: expanded.value }}
            onPress={toggle}
          >
            <Glyph name={expanded.value ? "chevrons-up" : "chevrons-down"} size={12} tint="currentColor" />
          </View>
        </View>
      </If>
    </View>
  );
}
