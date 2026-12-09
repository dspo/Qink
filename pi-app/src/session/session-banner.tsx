/**
 * 会话横幅：转录的第一行（issue #20 §4.2），`List`
 * 的 header，随滚动离开；空会话不画。**这条线只画有事实的部分**——
 * 横幅的数据源是装载事实（协议 §4.2 的 progress，经桥 bootState →
 * store.bootFacts，订阅即得现值、跨重连保留）：模型与思考档位读 live 视图（
 * live 赢过首帧快照），已装载资源（上下文/技能/扩展/警告）从
 * boot 数据来——新建对话与 resume 的历史会话都发（Pi 语义本来就重装载，
 * 对齐 Pi TUI 的启动横幅，User 定案），`pi <version>` 前缀仍不画（版本号
 * 在 hello 应答里、宿主消费，缝留在这里）。
 *
 * 初始化 loadout 明细（issue_21 挂点 + issue_24 两态同 UI）：有投影时明细区
 * 画六面树/列表（LoadoutEditorFaces，交互语义见 init-loadout.tsx）——
 * editable=true 编辑态、editable=false（首条已定稿/历史会话）**同结构只读**
 * （编辑控件消失、折叠保留、分区头「已定稿·只读」锁标、已移除项剪除），
 * 分区头与警告段均可折叠（开合位在 store/loadout-view，定稿态默认全折叠）；
 * 没有投影（旧后端/拉取未答）走原文本分支，一字不改。
 */
import { signal } from "@preact/signals-core";
import { If, Text, View } from "../ui/nsh";
import { Glyph } from "../ui/glyphs";
import { SHEET_FONT } from "../ui/fonts";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { bootFacts, viewFor } from "../store/sessions";
import { loadoutFor } from "../store/loadout";
import type { ResourcesBootState } from "../bridge/types";
import { useReactive } from "../ui/reactive";
import { extensionLabels } from "./extension-names";
import { CollapsibleSectionHead } from "./collapsible-section-head";
import { LoadoutEditorFaces } from "./init-loadout";
import { sectionOpen, toggleSection } from "../store/loadout-view";

/** 每个 session id 一个摘要行开合位（List 的 header 也会被窗口化，状态不放在
 *  行里）。只存显式选择（默认展开），不随 resetStore 清：横幅摘要行开合
 *  是用户在会话里做的显式选择，与 loadout 分区开合（默认随 editable 推导，
 *  生命周期归 store、见 store/loadout-view）不是同一类事实。条目数受用户动作
 *  约束（只有显式拨过摘要行的会话才有一条），不是「每会话必增」的投影仓。 */
const open = signal<Record<string, boolean>>({});

function toggle(id: string): void {
  // 缺省是展开（?? true）：取反要对「生效状态」取，不能对 undefined 取
  //（!undefined === true，首次点击会原地踏步——loadout 投影把摘要行变成
  // 可折叠后才暴露的旧伤）
  open.value = { ...open.value, [id]: !(open.value[id] ?? true) };
}

/** 最近一次装载的资源清单（事实流，bootFacts：订阅即得现值、跨重连保留——
 *  横幅描述的是「本会话装载了什么」，取保留值是正确语义；与播报清单的分野
 *  见 store 两 signal 的注释） */
function bootResources(): ResourcesBootState | undefined {
  const phases = bootFacts.value;
  return phases.findLast((phase): phase is ResourcesBootState => phase.phase === "resources");
}

function basenames(paths: string[]): string {
  return paths.map((path) => path.split("/").pop() ?? path).join(" · ");
}

/** 明细一段：标签 + 名单——字号/字族/行高跟正文块同一套（13px/18px，SHEET_FONT）。
 *  body 允许换行（警告逐条一行），pre-line 才不吃掉 \n */
function BannerSection(props: { label: string; body: string }) {
  return (
    <View style={{ gap: "var(--space-1)" }}>
      <Text class="text-ui-base leading-[18px] text-muted-foreground" style={{ fontFamily: SHEET_FONT }}>
        {props.label}
      </Text>
      <Text class="text-ui-base leading-[18px] text-faint" style={{ fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)", whiteSpace: "pre-line" }}>
        {props.body}
      </Text>
    </View>
  );
}

/**
 * loadout 投影分支的警告段（可折叠，分区头同款交互）：头 = 「警告 N」+ 行尾
 * caret（9px faint、aria-hidden 由 Glyph 自带），折叠只留头行；正文 = path\n
 * message 逐条（pre-line 吃 \n，同 BannerSection）。开合位与六面分区同仓
 * （sectionKey = "warnings"），缺省随 editable。未信任行与无投影时的原文
 * 本分支不在此列——保持现状一字不改。
 */
function BannerWarningsSection(props: {
  sessionId: string;
  editable: boolean;
  warnings: Array<{ path?: string; message: string }>;
}) {
  useReactive();
  const label = t(K.banner.warnings, { count: props.warnings.length });
  const open = sectionOpen(props.sessionId, "warnings", props.editable);
  const toggle = () => toggleSection(props.sessionId, "warnings", props.editable);
  return (
    <View style={{ gap: "var(--space-1)" }}>
      <CollapsibleSectionHead testID="banner-warnings-head" label={label} open={open} onPress={toggle} />
      <If when={open}>
        <Text
          testID="banner-warnings-body"
          class="text-ui-base leading-[18px] text-faint"
          style={{ fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)", whiteSpace: "pre-line" }}
        >
          {props.warnings
            .map((warning) => (warning.path ? `${warning.path}\n${warning.message}` : warning.message))
            .join("\n")}
        </Text>
      </If>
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
  // 定稿转换（editable true→false）的清仓已上提为 store 事实：投影转换由
  // store/loadout 的 patchLoadout 处理（横幅会被窗口化卸载，挂在组件上会漏掉
  // 卸载期间到达的定稿应答——评审 M2）。这里只管把投影画出来。
  const loadout = () => loadoutFor(props.sessionId);
  // 可折叠判据（review 修复）：boot 明细或 loadout 投影任一存在即可折叠——
  // role/hover/onPress/caret/明细门同用一个谓词，不再各算各的（有投影无
  // boot 明细的会话此前摘要行点了没反应、也不可见 caret）
  const expandable = () => hasDetail() || !!loadout();
  // 没有事实就不画 banner（从不画假的「0 个技能」行）；loadout 投影也算事实
  if (!model() && !thinking() && !expandable()) return null;
  // 明细默认展开：Pi TUI 的启动横幅就是全量可见（User 照它对齐），点摘要行可折叠
  const isOpen = () => open.value[props.sessionId] ?? true;
  // 摘要行右侧的紧凑计数：有警告才点亮警告计数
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
    <View testID="session-banner" style={{ gap: "var(--space-2)", paddingBottom: "var(--space-3)", userSelect: "text" }}>
      <View
        role={expandable() ? "button" : undefined}
        testID="session-banner-toggle"
        accessibilityLabel={summary()}
        tooltip={summary()}
        class={expandable() ? "flex-row items-center gap-2 rounded-(--radius-small) px-0.5 py-1 hover:bg-hover active:opacity-70 focus-visible:bg-hover" : "flex-row items-center gap-2 rounded-(--radius-small) px-0.5 py-1"}
        onPress={expandable() ? () => toggle(props.sessionId) : undefined}
      >
        <If when={!!model()}>
          {() => (
            <Text class="text-ui-base leading-[18px] font-medium text-foreground" style={{ fontFamily: SHEET_FONT }}>
              {model()!.id || model()!.name}
            </Text>
          )}
        </If>
        <If when={!!thinking() && thinking() !== "off"}>
          <>
            <Text class="text-ui-base leading-[18px] text-faint">·</Text>
            <Text class="text-ui-base leading-[18px] text-muted-foreground" style={{ fontFamily: SHEET_FONT }}>
              {`thinking ${thinking()}`}
            </Text>
          </>
        </If>
        <View style={{ flex: 1 }} />
        {/* 已装载计数（`pi <version>` 前缀仍不画，见文件头） */}
        <If when={!!counts()}>
          <Text class="text-ui-base leading-[18px] text-faint" style={{ fontFamily: SHEET_FONT, numberOfLines: 1 }}>
            {counts()}
          </Text>
        </If>
        <If when={expandable()}>
          <Glyph name={isOpen() ? "caret-down" : "caret-right"} size={9} tint={token("faint")} />
        </If>
      </View>
      <If when={expandable() && isOpen()}>
        {() => {
          // 有投影：六面树/列表分区（LoadoutEditorFaces）替代三段名单，两态同
          // UI（editable 驱动编辑控件/剪除/锁标）；警告/未信任只读区照旧。
          // 没有投影（旧后端/拉取未答）：原文本分支，渲染一字不改
          const faces = loadout()?.faces;
          if (faces) {
            const bootNow = boot();
            const warnings = bootNow?.skillWarnings ?? [];
            const editableNow = loadout()?.editable === true;
            return (
              <View testID="session-banner-detail" style={{ gap: "var(--space-4)", paddingLeft: "var(--space-6)" }}>
                <LoadoutEditorFaces sessionId={props.sessionId} faces={faces} editable={editableNow} />
                <If when={warnings.length > 0}>
                  <BannerWarningsSection sessionId={props.sessionId} editable={editableNow} warnings={warnings} />
                </If>
                <If when={bootNow && !bootNow.trusted}>
                  <Text class="text-ui-base leading-[18px] text-destructive" style={{ fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)" }}>
                    {t(K.session.bootUntrusted)}
                  </Text>
                </If>
              </View>
            );
          }
          const bootNow = boot()!;
          return (
            <View testID="session-banner-detail" style={{ gap: "var(--space-4)", paddingLeft: "var(--space-6)" }}>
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
                <Text class="text-ui-base leading-[18px] text-destructive" style={{ fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)" }}>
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
