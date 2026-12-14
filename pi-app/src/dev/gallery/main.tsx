/**
 * pi-app v2 设计样板（仅开发可见：Vite dev 打开 dev/gallery.html；生产构建
 * 只以 index.html 为入口，本文件与依赖它的样式不进 dist）。设计评审面，也是
 * 长期的样式样板。
 *
 * 「会话页」一节承载的是 v2 的实页面（`dev/live.html`，跑在页面进程内的脚本化
 * 后端上）：带 mock 数据、完全可交互，是评审的主面。其余各节是脱离会话语境的
 * 静态样板——刻度、正文对照、中英混排、组件、Markdown、user 气泡——画的都是
 * 产品组件本体（UserBanner、Markdown 直接挂），不放另写的静态替身：替身会
 * 跟着产品走样。
 */
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  PromptCard,
  PromptCardFooter,
  PromptCardHeader,
  PromptCardTitle,
  PromptChoice,
  PromptChoices,
  PromptTextRow,
} from "@/components/ui/prompt-card";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Kbd } from "@/components/ui/kbd";
import { Markdown, configureMarkdownHost } from "@/components/markdown";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { UserBanner } from "@/session/transcript/user-bubble";
import type { SubagentEntry, UserEntry } from "@/store/transcript";
import { LiveSession } from "./live-session";
import "@/styles/globals.css";

type Theme = "light" | "dark";

/** 主题的外部 store：页面切换与 mermaid 的主题源共用一份 */
const themeStore = (() => {
  let current: Theme = "light";
  const listeners = new Set<() => void>();
  return {
    get: (): Theme => current,
    set(next: Theme) {
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
})();

// 与应用入口同款宿主接线（链接走桥、mermaid 主题跟随外壳深浅），这里只打日志
configureMarkdownHost({
  openLink: (url, modifiers) => console.log("[gallery] openLink", url, modifiers),
  theme: { get: () => (themeStore.get() === "dark" ? "dark" : "default"), subscribe: themeStore.subscribe },
});

const PROSE = `pi-app v2 的排版以 v0（Vercel）的方案为参照。正文用 **Geist Sans**、字重 400；标题靠字号与字距分层，不靠变色。行内代码落 \`Geist Mono\`，比正文略小一号。

## 小节标题

- 条目之间留 2px，靠行高呼吸
- 嵌套列表再缩进一级
  - 子条目与父条目同字号
- 任务列表带复选框

> 引用块用左侧细竖条与次级墨色区分，不正体变斜。

[链接是正文色加下划线](https://example.com)，悬停才转强调色。长链接也要能在容器内折行：
https://example.com/a/very/long/path/that/keeps/going/and/going/and/going/and/going/forever`;

const CODE = `\
export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}`;

const SAMPLE = `\
> [!NOTE]
> 提示框：GFM alert 抬成带色条的横幅。

行内代码 \`clamp(x, 0, 1)\`、**粗体用 500**、*斜体*、~~删除线~~，公式 $e^{i\\pi} + 1 = 0$ 行内，块级另起：

$$
\\int_{-\\infty}^{\\infty} e^{-x^2} \\, dx = \\sqrt{\\pi}
$$

\`\`\`ts title="clamp.ts"
${CODE}
\`\`\`

| 列一 | 列二 | 列三 |
| --- | --- | --- |
| 对齐 | \`code\` | **粗** |
| 第二行 | 42 | 见[脚注][^note] |

[^note]: 脚注定义。

- [x] 已完成
- [ ] 待办

\`\`\`python
def fib(n: int) -> int:
    a, b = 0, 1
    for _ in range(n):
        a, b = b, a + b
    return a
\`\`\`

\`\`\`bash
for f in src/**/*.ts; do
  echo "$f" | wc -l
done | sort -n
\`\`\`

\`\`\`mermaid
graph LR
  A[用户输入] --> B{意图}
  B -->|提问| C[回答]
  B -->|改代码| D[工具调用]
\`\`\`

\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40" width="240"><rect x="1" y="1" width="118" height="38" rx="8" fill="none" stroke="currentColor"/><circle cx="20" cy="20" r="6"/><text x="36" y="24" font-size="13">svg 围栏</text></svg>
\`\`\``;

/** 一节：标题 + 说明 + 内容 */
function Section(props: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-heading-16">{props.title}</h2>
      {props.note ? <p className="max-w-[65ch] text-muted-foreground">{props.note}</p> : null}
      {props.children}
    </section>
  );
}

function Frame(props: { title?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      {props.title ? <span className="text-2xs font-medium tracking-wide text-faint uppercase">{props.title}</span> : null}
      <div className="rounded-lg border border-border bg-card p-4">{props.children}</div>
    </div>
  );
}

function TypeScale() {
  const rows: Array<[string, string, string]> = [
    ["text-3xs", "10 / 14", "微标签"],
    ["text-2xs", "11 / 16", "密集元信息"],
    ["text-xs", "12 / 16", "次要说明"],
    ["text-[13px] leading-5", "13 / 20", "等宽：代码、度量"],
    ["text-sm leading-5", "14 / 20", "界面默认"],
    ["text-sm leading-6", "14 / 24", "转录正文"],
    ["text-base leading-6", "16 / 24", "转录正文（对照档）"],
    ["text-lg", "18 / 28", "—"],
    ["text-xl", "20 / 28", "—"],
  ];
  return (
    <div className="flex flex-col gap-2">
      {rows.map(([cls, size, use]) => (
        <div key={cls} className="grid grid-cols-[7rem_7rem_1fr] items-baseline gap-3 border-b border-line pb-2">
          <span className="font-mono text-xs text-faint">{size}</span>
          <span className="font-mono text-xs text-faint">{cls}</span>
          <span className={cls}>
            会话 Session 0123 —— {use}
          </span>
        </div>
      ))}
      <div className="grid grid-cols-[7rem_1fr] items-baseline gap-3 pt-2">
        <span className="font-mono text-xs text-faint">字重</span>
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-base">
          <span className="font-normal">400 正文</span>
          <span className="font-medium">500 强调</span>
          <span className="font-semibold">600 标题</span>
          <span className="[font-weight:450]">450 展示</span>
        </div>
      </div>
    </div>
  );
}

function Headings() {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-heading-24">标题 24 / 32</span>
      <span className="text-heading-20">标题 20 / 26</span>
      <span className="text-heading-16">标题 16 / 24</span>
      <span className="text-heading-14">标题 14 / 20</span>
    </div>
  );
}

/** 中英混排：中文落到系统字体，行盒度量对齐 Geist */
function Mixed() {
  return (
    <Frame>
      <div className="flex flex-col gap-3">
        <p className="text-sm leading-6">
          pi-app v2 把会话页的界面层整体换成 shadcn/ui 的设计语言，Markdown 换 Streamdown。中英混排时 English words
          与汉字同行，行高不被系统字体撑开，基线不漂移。
        </p>
        <p className="text-sm leading-6">
          标点：中文全角逗号，句号。引号「这样」与 “那样”；括号（半角）与（全角）；省略号……与破折号——。
        </p>
        <p className="font-mono text-[13px] leading-5">
          <span className="font-sans">等宽行里夹中文：</span>const 名字 = "值"; // 注释也是中文
        </p>
      </div>
    </Frame>
  );
}

/**
 * 待答的卡（对话原语 prompt-card）：ask_user_question 的提问卡与扩展的确认 /
 * 选择 / 输入 / 编辑请求卡共用的零件，带 mock 数据可点。pi-app 不设对话框——
 * 要用户当场回应的请求都是对话里的这样一张卡。
 */
function PromptCardSample() {
  const [picked, setPicked] = useState<string | null>(null);
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  return (
    <div className="w-full max-w-md">
      <PromptCard aria-label="边界处理">
        <PromptCardHeader label="边界处理" />
        <PromptCardTitle>区间非法时，clamp 应该返回什么？</PromptCardTitle>
        <PromptChoices>
          {["抛出 NaN", "返回 0", "夹到最近的合法值"].map((option) => (
            <PromptChoice key={option} multiple={false} checked={picked === option} onPick={() => setPicked(option)}>
              {option}
            </PromptChoice>
          ))}
        </PromptChoices>
        <PromptTextRow multiple={false} checked={text.trim().length > 0} onActivate={() => inputRef.current?.focus()}>
          <Textarea
            ref={inputRef}
            rows={1}
            value={text}
            placeholder="输入你的回答…"
            onChange={(event) => setText(event.target.value)}
            className="max-h-[92px] min-h-6 field-sizing-content resize-none overflow-y-auto border-0 bg-transparent px-0 py-0 text-sm leading-6 shadow-none focus-visible:border-transparent focus-visible:ring-0"
          />
        </PromptTextRow>
        <PromptCardFooter hint="Tab / ↑↓ 选择 · Enter 继续 · Esc 返回">
          <Button type="button" variant="outline" size="sm">
            忽略
          </Button>
          <Button type="button" size="sm">
            继续
          </Button>
        </PromptCardFooter>
      </PromptCard>
    </div>
  );
}

function Components() {
  const [checked, setChecked] = useState(true);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button>发送</Button>
        <Button variant="secondary">次级</Button>
        <Button variant="outline">描边</Button>
        <Button variant="ghost">幽灵</Button>
        <Button variant="destructive">删除</Button>
        <Button size="icon" aria-label="加号">
          +
        </Button>
        <Button size="xs" variant="outline">
          小号
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Badge>默认</Badge>
        <Badge variant="secondary">次级</Badge>
        <Badge variant="outline">描边</Badge>
        <Kbd>⌘</Kbd>
        <Kbd>↵</Kbd>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input placeholder="输入框" className="w-56" />
        <Switch checked={checked} onCheckedChange={setChecked} />
        <Checkbox checked={checked} onCheckedChange={setChecked} />
      </div>
      <Textarea placeholder="多行输入" className="w-72" />
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a">上下文</TabsTrigger>
          <TabsTrigger value="b">技能</TabsTrigger>
          <TabsTrigger value="c">扩展</TabsTrigger>
        </TabsList>
        <TabsContent value="a">上下文文件</TabsContent>
        <TabsContent value="b">技能</TabsContent>
        <TabsContent value="c">扩展</TabsContent>
      </Tabs>
      <div className="flex flex-wrap items-center gap-2">
        <Popover>
          <PopoverTrigger render={<Button variant="outline" />}>模型：claude-sonnet</PopoverTrigger>
          <PopoverContent>模型列表</PopoverContent>
        </Popover>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="outline" />}>模型</DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuLabel>Anthropic</DropdownMenuLabel>
            <DropdownMenuRadioGroup value="sonnet">
              <DropdownMenuRadioItem value="sonnet">claude-sonnet-4-5</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="opus">claude-opus-4-8</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>显示</DropdownMenuLabel>
            <DropdownMenuCheckboxItem checked>只看已配置的</DropdownMenuCheckboxItem>
            <DropdownMenuItem>刷新模型目录…</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Tooltip>
          <TooltipTrigger render={<Button variant="outline" />}>悬停</TooltipTrigger>
          <TooltipContent>提示文字，延迟出现</TooltipContent>
        </Tooltip>
      </div>
      <PromptCardSample />
      <div className="flex flex-wrap items-start gap-3">
        <Accordion defaultValue={["a"]} className="w-72">
          <AccordionItem value="a">
            <AccordionTrigger>折叠节一</AccordionTrigger>
            <AccordionContent>折叠节的内容，默认展开。</AccordionContent>
          </AccordionItem>
          <AccordionItem value="b">
            <AccordionTrigger>折叠节二</AccordionTrigger>
            <AccordionContent>第二段内容。</AccordionContent>
          </AccordionItem>
        </Accordion>
        <Card size="sm" className="w-72">
          <CardHeader>
            <CardTitle>卡片标题</CardTitle>
            <CardDescription>卡片描述，次级墨色。</CardDescription>
            <CardAction>
              <Badge variant="outline">运行中</Badge>
            </CardAction>
          </CardHeader>
        </Card>
        <Item variant="outline" className="w-72">
          <ItemContent>
            <ItemTitle>条目标题</ItemTitle>
            <ItemDescription>条目描述，可以长一点，看折行。</ItemDescription>
          </ItemContent>
        </Item>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <Progress value={60} className="w-32" aria-label="进度" />
        <Spinner />
        <Skeleton className="h-4 w-24" />
        <Table className="w-72">
          <TableHeader>
            <TableRow>
              <TableHead>列一</TableHead>
              <TableHead>列二</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell>值</TableCell>
              <TableCell>42</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
      <Alert>
        <AlertTitle>提示标题</AlertTitle>
        <AlertDescription>提示的说明文字，默认变体。</AlertDescription>
      </Alert>
    </div>
  );
}

/**
 * user 气泡的产品组件本体（UserBanner）的 mock 条目：手构 UserEntry / SubagentEntry
 * （形状同 store 归约的出口）。普通多行、skill 调用（标签可展开全文）、超 20 行的
 * 钳制、子代理交付（绿缘 + 来源签）各一条。
 */
const BUBBLE_PLAIN: UserEntry = {
  kind: "user",
  id: "gallery-bubble-plain",
  text: "帮我把 clamp 的边界条件补上测试\n\n- 覆盖 min > max\n- 覆盖 NaN\n- 区间端点相等时返回端点",
};

const SKILL_BODY = `---
name: review
description: 评审一份改动，按仓库规范列出风险点。
---

# 评审流程

1. 先读改动涉及的文件，理清调用关系。
2. 并发边界逐条核对：共享状态、锁的粒度、异步落盘。
3. 风险按严重度排序给出，每条带出处。`;

const BUBBLE_SKILL: UserEntry = {
  kind: "user",
  id: "gallery-bubble-skill",
  text: "review 并列出风险点，重点是并发",
  invocation: { name: "review", args: "review 并列出风险点，重点是并发", body: SKILL_BODY, location: "/tmp/skills/review/SKILL.md" },
};

const BUBBLE_LONG: UserEntry = {
  kind: "user",
  id: "gallery-bubble-long",
  text: Array.from({ length: 28 }, (_, i) => `第 ${i + 1} 行：这是一条超过 20 行钳制的长消息，折叠后仍可整段复制。`).join("\n"),
};

const BUBBLE_DELIVERY: SubagentEntry = {
  kind: "subagent",
  id: "gallery-bubble-delivery",
  text: "Subagent results:\n\n## run-1 · scout · settled\n\nTask: 找到名册的入口\n\nOutput:\n入口在 `subapps/` 的清单文件里。",
  runs: ["run-1"],
};

function App() {
  const [theme, setThemeState] = useState<Theme>(themeStore.get());
  const setTheme = (next: Theme) => {
    themeStore.set(next);
    setThemeState(next);
  };
  document.documentElement.dataset.theme = theme;
  return (
    <main className="mx-auto flex w-full max-w-[1180px] flex-col gap-10 px-6 py-10">
      <header className="flex items-end justify-between">
        <div className="flex flex-col gap-1">
          <h1 className="text-heading-24">Pi 会话页 · 设计样板</h1>
          <p className="text-muted-foreground">pi-app v2：shadcn/ui（Base UI 底座）+ Streamdown / Shiki + Geist</p>
        </div>
        <div className="flex gap-1">
          <Button size="sm" variant={theme === "light" ? "secondary" : "ghost"} onClick={() => setTheme("light")}>
            浅色
          </Button>
          <Button size="sm" variant={theme === "dark" ? "secondary" : "ghost"} onClick={() => setTheme("dark")}>
            深色
          </Button>
        </div>
      </header>

      <Section title="会话页" note="v2 的实页面，带 mock 数据、完全可交互：发消息、从剧本菜单里挑一段、选模型与思考档位、开合开头的装载块、选中正文做批注、流式里排队、回答提问卡都在这里试。宽度可切 420 / 560 / 820，模拟 sheet 被挤窄；模型选择器在输入框页脚右侧。">
        <LiveSession dark={theme === "dark"} />
      </Section>

      <Section title="刻度" note="Geist Sans 与 Geist Mono 可变字重。转录正文默认 14/22；qt-ui-design 的下限是 16px，两档并排见下一节。">
        <Frame>
          <TypeScale />
        </Frame>
        <Frame>
          <Headings />
        </Frame>
      </Section>

      <Section title="正文 14 与 16 对照" note="同一段正文，左 14/22（方案默认），右 16/24（qt-ui-design 的可读性下限）。块内字号随根上的两个变量整体换档。">
        <div className="grid grid-cols-2 gap-3">
          <Frame title="14 / 24">
            <Markdown markdown={PROSE} />
          </Frame>
          <Frame title="16 / 24">
            <div className="[--md-size:16px] [--md-leading:24px] [--md-mono-size:14px]">
              <Markdown markdown={PROSE} />
            </div>
          </Frame>
        </div>
      </Section>

      <Section title="中英混排" note="Geist 没有汉字，中文落到系统字体并用 ascent/descent 校正对齐行盒。">
        <Mixed />
      </Section>

      <Section title="组件" note="shadcn/ui 的 base-nova 风格，令牌换成本页的配色。">
        <Frame>
          <Components />
        </Frame>
      </Section>

      <Section title="Markdown" note="Streamdown + Shiki + KaTeX + mermaid + svg 围栏。">
        <Frame>
          <div className="mx-auto max-w-[720px]">
            <Markdown markdown={SAMPLE} />
          </div>
        </Frame>
      </Section>

      <Section title="user 气泡" note="产品组件本体（UserBanner）。表面沿用既有裁决：整宽横幅、muted 底、4px 圆角、左侧 3px 色条、内边距 8×12；气泡内文字随新排版。skill 调用只显示命令与参数，标签可展开全文；超过 20 行钳制，复制始终是全文；子代理交付是绿缘横幅加来源签。">
        <Frame>
          <div className="flex flex-col gap-3">
            <UserBanner entry={() => BUBBLE_PLAIN} />
            <UserBanner entry={() => BUBBLE_SKILL} />
            <UserBanner entry={() => BUBBLE_LONG} />
            <UserBanner entry={() => BUBBLE_DELIVERY} />
          </div>
        </Frame>
      </Section>
    </main>
  );
}

// 不包 StrictMode：Base UI 1.9 在开发模式的双重挂载下会把对话框的嵌套计数
// 算错，Esc 随之失效（见 W3 的组件测试与设计规格）；样板页以真实行为为准
createRoot(document.getElementById("root")!).render(<App />);
