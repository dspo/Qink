/**
 *  session-banner.tsx 的移植：转录的第一行（issue #20 §4.2），`List`
 * 的 header，随滚动离开；空会话不画。**这条线只画有事实的部分**—— 的
 * banner 是 harness 首帧快照（`pi <version> · model · thinking` + 技能/扩展/
 * 警告计数 + 展开明细）；本线的对应数据源是附着进度（协议 §4.2 的 progress，
 * 经桥 bootState → store.bootPhases）：模型与思考档位读 live 视图（
 * 同样是 live 赢过 banner 首帧），已装载资源（上下文/技能/扩展/警告）从
 * boot 数据来——新建对话与 resume 的历史会话都发（Pi 语义本来就重装载，
 * 对齐 Pi TUI 的启动横幅，User 定案），`pi <version>` 前缀仍不画（版本号
 * 在 hello 应答里、宿主消费，缝留在这里）。
 */
import { signal } from "@preact/signals-core";
import { If, Text, View } from "../ui/nsh";
import { Glyph } from "../ui/glyphs";
import { SHEET_FONT } from "../ui/fonts";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { bootPhases, viewFor } from "../store/sessions";
import type { ResourcesBootState } from "../bridge/types";
import { useReactive } from "../ui/reactive";
import { extensionLabels } from "./extension-names";

/** 每个 session id 一个开合位（List 的 header 也会被窗口化，状态不放在行里） */
const open = signal<Record<string, boolean>>({});

function toggle(id: string): void {
  open.value = { ...open.value, [id]: !open.value[id] };
}

/** 最近一次装载的资源清单（new 与 resume 都算，resume 以最后一次为准） */
function bootResources(): ResourcesBootState | undefined {
  const phases = bootPhases.value;
  return phases.findLast((phase): phase is ResourcesBootState => phase.phase === "resources");
}

function basenames(paths: string[]): string {
  return paths.map((path) => path.split("/").pop() ?? path).join(" · ");
}

/** 明细一段：标签 + 名单——字号/字族/行高跟正文块同一套（13px/18px，SHEET_FONT）。
 *  body 允许换行（警告逐条一行），pre-line 才不吃掉 \n */
function BannerSection(props: { label: string; body: string }) {
  return (
    <View style={{ gap: 2 }}>
      <Text class="text-[13px] leading-[18px] text-muted-foreground" style={{ fontFamily: SHEET_FONT }}>
        {props.label}
      </Text>
      <Text class="text-[13px] leading-[18px] text-faint" style={{ fontFamily: SHEET_FONT, fontWeight: 300, whiteSpace: "pre-line" }}>
        {props.body}
      </Text>
    </View>
  );
}

export function SessionBanner(props: { sessionId: string; banner?: () => undefined }) {
  useReactive();
  const live = () => viewFor(props.sessionId);
  // ：banner 是首帧快照，composer 的换模型落在 session.info，live 赢。
  // 本线没有 banner 快照，两处都读 live。
  const model = () => live()?.model;
  const thinking = () => live()?.thinkingLevel;
  const boot = () => bootResources();
  // 扩展明细只画可读名（issue #12）：匿名 inline 占位过滤掉，内置/命名 inline/
  // 文件路径归一成语义名。计数、展开门与名单同口径——看到几个名字就计几个扩展
  const extensions = () => extensionLabels(boot()?.extensions ?? []);
  const summary = () => {
    const parts: string[] = [];
    if (model()) parts.push(model()!.id || model()!.name || "");
    if (thinking() && thinking() !== "off") parts.push(`thinking ${thinking()}`);
    return parts.filter(Boolean).join(" · ");
  };
  // 已装载明细的展开控件只在有内容时画（从不画假的「0 个技能」行）
  const hasDetail = () => {
    const bootNow = boot();
    if (!bootNow) return false;
    return (
      bootNow.contextFiles.length > 0 ||
      bootNow.skills.length > 0 ||
      extensions().length > 0 ||
      bootNow.skillWarnings.length > 0 ||
      !bootNow.trusted
    );
  };
  // 没有事实就不画 banner（从不画假的「0 个技能」行）
  if (!model() && !thinking() && !hasDetail()) return null;
  // 明细默认展开：Pi TUI 的启动横幅就是全量可见（User 照它对齐），点摘要行可折叠
  const isOpen = () => open.value[props.sessionId] ?? true;
  // 摘要行右侧的紧凑计数（ 同位）：有警告才点亮警告计数
  const counts = () => {
    const bootNow = boot();
    if (!bootNow) return "";
    const parts = [
      t(K.banner.skills, { count: bootNow.skills.length }),
      t(K.banner.extensions, { count: extensions().length }),
    ];
    if (bootNow.skillWarnings.length > 0) parts.push(t(K.banner.warnings, { count: bootNow.skillWarnings.length }));
    return parts.join(" · ");
  };
  return (
    <View testID="session-banner" style={{ gap: 4, paddingBottom: 6, userSelect: "text" }}>
      <View
        role={hasDetail() ? "button" : undefined}
        testID="session-banner-toggle"
        accessibilityLabel={summary()}
        tooltip={summary()}
        class={hasDetail() ? "flex-row items-center gap-2 rounded-md px-0.5 py-1 hover:bg-hover focus-visible:bg-hover" : "flex-row items-center gap-2 rounded-md px-0.5 py-1"}
        onPress={hasDetail() ? () => toggle(props.sessionId) : undefined}
      >
        <If when={!!model()}>
          {() => (
            <Text class="text-[13px] leading-[18px] font-medium text-foreground" style={{ fontFamily: SHEET_FONT }}>
              {model()!.id || model()!.name}
            </Text>
          )}
        </If>
        <If when={!!thinking() && thinking() !== "off"}>
          <>
            <Text class="text-[13px] leading-[18px] text-faint">·</Text>
            <Text class="text-[13px] leading-[18px] text-muted-foreground" style={{ fontFamily: SHEET_FONT }}>
              {`thinking ${thinking()}`}
            </Text>
          </>
        </If>
        <View style={{ flex: 1 }} />
        {/* 已装载计数（ 在这段还有 `pi <version>`，见文件头） */}
        <If when={!!counts()}>
          <Text class="text-[13px] leading-[18px] text-faint" style={{ fontFamily: SHEET_FONT, numberOfLines: 1 }}>
            {counts()}
          </Text>
        </If>
        <If when={hasDetail()}>
          <Glyph name={isOpen() ? "caret-down" : "caret-right"} size={9} tint={token("faint")} />
        </If>
      </View>
      <If when={hasDetail() && isOpen()}>
        {() => {
          const bootNow = boot()!;
          return (
            <View testID="session-banner-detail" style={{ gap: 8, paddingLeft: 12 }}>
              <If when={bootNow.contextFiles.length > 0}>
                <BannerSection
                  label={t(K.banner.context)}
                  body={basenames(bootNow.contextFiles)}
                />
              </If>
              <If when={bootNow.skills.length > 0}>
                <BannerSection label={t(K.banner.skills, { count: bootNow.skills.length })} body={bootNow.skills.join(" · ")} />
              </If>
              <If when={bootNow.skillWarnings.length > 0}>
                <BannerSection
                  label={t(K.banner.warnings, { count: bootNow.skillWarnings.length })}
                  body={bootNow.skillWarnings
                    .map((warning) => (warning.path ? `${warning.path}\n${warning.message}` : warning.message))
                    .join("\n")}
                />
              </If>
              <If when={extensions().length > 0}>
                <BannerSection label={t(K.banner.extensions, { count: extensions().length })} body={extensions().join(" · ")} />
              </If>
              <If when={!bootNow.trusted}>
                <Text class="text-[13px] leading-[18px] text-destructive" style={{ fontFamily: SHEET_FONT }}>
                  {t(K.session.bootUntrusted)}
                </Text>
              </If>
            </View>
          );
        }}
      </If>
    </View>
  );
}
