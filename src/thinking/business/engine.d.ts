// engine:* 能力类型契约（MVP）。由 C++ 注册元数据自动生成是 P4 目标；此处手写基线。
// 业务项目 tsconfig.json 引入本文件即获自动补全与类型校验（architecture.md §8.1）。

/** 宿主经 Engine::RunFile 注入的业务配置（cli/main.cpp 装配；业务以 globalThis.__config 读取）。 */
declare var __config: Record<string, string | undefined> | undefined;

declare module "engine:host" {
  /**
   * 宿主命令注入注册面（P0a）：SessionHandle::PostCommand 投递的 JSON 文本在会话
   * worker 线程串行回调 handler。单槽（重复注册覆盖前值）；会话 teardown 后不再回调。
   * 业务侧经 control dispatcher（./dispatch.js）消费，只入队、不直插 loop 安全边界。
   */
  export function onCommand(handler: (json: string) => void): void;
}

declare module "engine:runtime" {
  /**
   * 取消信号（M13-a，web 标准 AbortSignal 形状）。aborted 为跨线程共享的原子标志：
   * 置位后对引擎原语（如 engine:process.exec）与 JS 侧同时可见，且不可复位。
   */
  export interface AbortSignal {
    /** 是否已取消（abort() 后恒 true）。 */
    readonly aborted: boolean;
    /** 已取消 → 抛可捕获 Error（name="AbortError"，message="aborted"）；未取消 → no-op。 */
    throwIfAborted(): void;
    /**
     * 注册 "abort" 监听器：abort() 时在 loop 线程同步触发一次（幂等，只触发一次）；
     * 其他 type 按 DOM 语义静默忽略。已取消的信号不再登记（事件已派发过）。
     */
    addEventListener(type: "abort", fn: () => void): void;
  }
  /** 取消控制器（M13-a）：signal 交给可取消操作，abort() 置位并触发监听器。 */
  export interface AbortController {
    readonly signal: AbortSignal;
    /** 置位取消标志（幂等）并同步触发已注册的 "abort" 监听器。 */
    abort(): void;
  }
  /** 创建 AbortController（每个 controller 独立取消状态，可与多个操作共享）。 */
  export function createAbortController(): AbortController;
  /** 异步休眠，返回 Promise（微任务排空驱动后续 await）。 */
  export function sleep(ms: number): Promise<void>;
  /** 延迟调用 fn，返回句柄 id。参与会话 drain 计数。 */
  export function setTimeout(fn: () => void, ms: number): number;
  /**
   * 取消未触发的 setTimeout（幂等）：句柄不是本会话在途定时器（已触发/已取消/未知）→
   * false，不抛错。sleep 不可取消（无句柄）。
   */
  export function clearTimeout(handle: number): boolean;
  /** 墙上时钟毫秒。 */
  export function now(): number;
  /** 当前会话 TraceID（贯穿 C++ ↔ JS ↔ 外部调用）。 */
  export function traceId(): string;
  /** 结构化日志（输出到 stderr）。 */
  export function log(level: string, msg: string): void;
  /** 发射事件（pi 风格 AgentEvent 观测面），payload 以 JSON 记录。 */
  export function emit(type: string, payload?: unknown): void;
  /** 原样写一行到进程 stdout（+'\n'，fflush）——CLI 业务脚本输出 raw JSON 的出口。 */
  export function print(line?: string | unknown): void;
  /** 请求结束会话：标记 DRAINING，drain 点延迟销毁（非立即释放）。 */
  export function exit(code?: number): void;
}

declare module "engine:state" {
  /** 进程局部字符串 KV（持久化边界待定，architecture.md §15.8）。 */
  export function get(ns: string, key: string): string | undefined;
  export function set(ns: string, key: string, value: unknown): void;
}

declare module "engine:obs" {
  /** span 属性：值统一字符串化（OTLP stringValue）。 */
  export type SpanAttributes = Record<string, string | number | boolean>;
  /** span 状态（OTLP code：unset=0 / ok=1 / error=2；其他值按 unset 导出）。 */
  export type SpanStatus = "unset" | "ok" | "error" | (string & {});
  /** 指标快照（进程级；counter/gauge/histogram）。 */
  export interface MetricsSnapshot {
    counters: Record<string, number>;
    gauges: Record<string, number>;
    histograms: Record<string, { count: number; sum: number; min: number; max: number }>;
  }
  /**
   * 开启 span（会话 TraceID 自动携带）。parentSpanId 缺省取当前活动 span（隐式嵌套）；
   * 显式传入可让并发调用成为兄弟 span。返回 16 hex spanId（未知/非法 name 抛 TypeError）。
   */
  export function startSpan(
    name: string,
    attrs?: SpanAttributes,
    parentSpanId?: string,
  ): string;
  /**
   * 结束 span（合并 attrs + status；status 缺省 "ok"）。返回 false 表示 spanId 未知
   * 或已结束（幂等安全，不抛错）。
   */
  export function endSpan(spanId: string, attrs?: SpanAttributes, status?: SpanStatus): boolean;
  /** 当前会话 TraceID（32 hex，OTel 16 字节；贯穿 C++ ↔ JS ↔ 外部调用）。 */
  export function currentTraceId(): string;
  /** 当前活动 span（栈顶）；无活动 span → undefined。 */
  export function currentSpanId(): string | undefined;
  /** counter 累加（n 缺省 1；负数忽略）。 */
  export function inc(name: string, n?: number): void;
  /** gauge 覆盖写入（瞬时值，如 session.active_count）。 */
  export function gauge(name: string, value: number): void;
  /** histogram 记录一次观测（固定毫秒语义桶）。 */
  export function observe(name: string, value: number): void;
  /** 指标快照（进程级；包含引擎内置指标与业务自定义指标）。 */
  export function metricsSnapshot(): MetricsSnapshot;
  /**
   * 导出 OTLP/JSON 文档（resourceSpans + resourceMetrics）：返回 JSON 字符串；
   * 若设置 HARNESS_OTEL_FILE，则同时追加一行到该文件（多会话/多次导出按行分隔）。
   */
  export function exportTelemetry(): string;
}

declare module "engine:fs" {
  /** 文件元数据。 */
  export interface FileInfo {
    /** 字节数（普通文件；目录取 fs 报告值）。 */
    size: number;
    /** 修改时间（Epoch 毫秒）。 */
    mtimeMs: number;
    isDir: boolean;
    isFile: boolean;
  }
  /** 目录条目。 */
  export interface DirEntry extends FileInfo {
    /** 名字（不含路径前缀）。 */
    name: string;
  }
  /** 读文件（行式切片）：跳过 offset 行、取 limit 行（0 = 到末尾），'\n' 连接；
   *  缺文件抛可捕获异常。 */
  export function read_file(path: string, offset?: number, limit?: number): string;
  /** 读文件原始字节（整文件，不做文本转换；M16-c 二进制读取原语）。
   *  缺文件/非普通文件/超过 16MiB → 抛可捕获异常。返回独立 Uint8Array（拷贝）。 */
  export function readBytes(path: string): Uint8Array;
  /** 写文件（覆盖写；自动创建父目录）。 */
  export function write_file(path: string, content: string): void;
  /** 文件元数据；缺路径抛可捕获异常。 */
  export function file_info(path: string): FileInfo;
  /** 枚举目录条目（带元数据，按名字排序）；缺目录抛可捕获异常。 */
  export function list_dir(path: string): DirEntry[];
  /** 逐级创建目录；已存在目录 → false（成功）；失败抛可捕获异常。 */
  export function create_dir(path: string): boolean;
  /** 删除文件或目录（目录递归）；路径不存在视为 no-op 成功。 */
  export function remove(path: string): void;
  /** 绝对路径化：展开前导 '~'（HOME），相对按进程 cwd 解析并归一（weakly_canonical）。 */
  export function absolute_path(path: string): string;
  /** 枚举目录：返回 entry 名数组（不含路径前缀，非递归；缺目录/失败抛可捕获异常）。
   *  向后兼容别名（list_dir 的 names-only 投影）。 */
  export function readdir(path: string): string[];
  /** 逐级创建目录（已存在视为成功），返回是否新建。create_dir 的向后兼容别名。 */
  export function mkdir(path: string): boolean;
}

declare module "engine:granted" {
  /**
   * 宿主会话级授予文件（GrantedFile）/凭证库（GrantedStore）独立能力面：业务凭证
   * 模块专用（模型工具不 import 本模块）。文件只能访问会话创建时宿主授予的精确
   * 路径（ro/rw），凭证库按宿主授予的寻址名（name）访问；未授予一律 fail-closed；
   * 与 engine:fs 围栏分离，不扩大工具可见面。
   */
  /** 读取已授予文件（ro/rw 均可）；未授予/读取失败抛可捕获 Error。 */
  export function read(path: string): string;
  /** 原子写（0600，自动建父目录）已授予 rw 文件；ro/未授予/失败抛可捕获 Error。 */
  export function write(path: string, content: string): void;
  /**
   * 读取授予凭证库中 key（集成 id）当前选中行的 value JSON 文本；无行/库缺失 →
   * ""（空条目）；未授予名/读取失败抛可捕获 Error。
   */
  export function readStore(name: string, key: string): string;
  /** 写 key 行（同集成已有行 UPDATE，否则 INSERT active=1 其余去活）；ro/未授予/
   *  失败抛可捕获 Error。value 必须是 JSON 对象文本（形状校验归调用方）。 */
  export function writeStore(name: string, key: string, value: string): void;
}

declare module "engine:jsonl" {
  /** 追加一行（自动补 '\n'；flock 原子追加跨进程不撕裂；文件不存在则创建）。 */
  export function append(path: string, line: string): void;
  /** 读取全部行（不带行尾 '\n'；缺文件 → []）。 */
  export function read(path: string): string[];
  /** 整文件原子替换（同目录临时文件 + fsync + rename）。 */
  export function writeAtomic(path: string, content: string): void;
  /** 存在性检查。 */
  export function exists(path: string): boolean;
}

declare module "engine:edit" {
  /** 6 位大写 hex 内容指纹 tag：LF 归一（剥 BOM / CRLF→LF）+ 逐行去行尾空白 +
   *  忽略结尾换行后取 XXH32 低 24 位。同一内容恒得同一 tag；CRLF 与行尾截尾不漂移。
   *  纯指纹，不登记出处（铸造并登记请用 record）。 */
  export function hash(content: string): string;
  /** 登记一版文件并返回其 tag。`seenLines` 为数组（Read / Grep）→ 引擎自己读盘取全文并登记
   *  「模型真正看到过的 1 起始行号」（Read 的展示行 / Grep 的命中行）；读盘失败返回 null。
   *  `seenLines` 为 null（Write）→ `content` 为写入的完整内容，整文件可见（Authored），之后不被
   *  部分展示收窄。同 tag 同内容重复登记时合并 seen。行号与 Read 的 `N:` 编号一致。 */
  export function record(path: string, seenLines: number[] | null, content?: string): string | null;
  /** hashline 编辑的单文件响应。 */
  export interface EditFile {
    /** 落盘后的绝对路径（MV 为目标）。 */
    path: string;
    /** 编辑后内容的 tag（下一次 Edit 的 `[path#tag]` 头锚点）。 */
    tag: string;
    /** 模型可读响应：`[path#tag]` 头 + 以新行号编号的预览行（`N:text`，被删行 `-N:text`）+ 警告。 */
    text: string;
    /** 是否实际写盘（false = no-op）。 */
    changed: boolean;
  }
  /** hashline 编辑输出。 */
  export interface EditOutput {
    /** 各文件响应以空行相接（直接作为工具输出）。 */
    text: string;
    files: EditFile[];
  }
  /** hashline 编辑选项。 */
  export interface EditOptions {
    /** Sandbox 写围栏 roots（Full Access 省略）：引擎按解析后的真实落盘目标（含按 tag 重绑定的
     *  源路径、MV 目标）判定，越界拒绝且不落盘；拒绝文案与 sandbox.ts 的 denialMessage 同形。 */
    writableRoots?: string[];
  }
  /** 应用一个 hashline patch（对齐 oh-my-pi）：`[<path>#<tag>]` section（可多文件）+
   *  PUT / CUT / MV / REM → tag 校验（stale 走 Recovery）→ seen-line 守卫 → 全部 section
   *  内存应用 → 按序原子写 → 登记快照。任一环节失败抛可捕获异常，文案面向模型，且不落盘。 */
  export function edit(input: string, opts?: EditOptions): EditOutput;
}

declare module "engine:process" {
  /** exec 结果。 */
  export interface ExecResult {
    /** 标准输出（原样收集；非法 UTF-8 有损解码）。 */
    stdout: string;
    /** 标准错误（原样收集）。 */
    stderr: string;
    /** 退出码（WEXITSTATUS；信号终止 → 128+signum 的 shell 惯例）。 */
    exitCode: number;
    /** 超时被整组 SIGKILL 时为 true。 */
    timedOut: boolean;
  }
  /** exec 选项。 */
  export interface ExecOptions {
    /** 工作目录（缺省 = 进程 cwd；不是目录 → Promise reject）。 */
    cwd?: string;
    /** 超时毫秒（缺省 120000；到点 kill(-pgid, SIGKILL) 整个进程组，timedOut=true）。 */
    timeoutMs?: number;
    /**
     * Sandbox 访问模式（M8-b）的写围栏 roots：有值 = 子进程（及其后代）写权限只放行
     * 这些根及其子树；空数组 = 全盘禁写（fail-closed）。缺省 = Full Access 不约束。
     * 由 Bash 工具按会话访问模式注入；平台 confinement 不可用时 reject 可捕获 Error
     * （绝不静默放行）。
     */
    writableRoots?: string[];
    /**
     * 取消信号（M13-a）：signal.abort() 后整个子进程组（含后台孙进程）被 SIGKILL 并
     * reap，Promise **reject** 可捕获 Error（name="AbortError"，message="aborted"），
     * 不再 resolve ExecResult。缺省不可取消（既有行为不变）。
     */
    signal?: import("engine:runtime").AbortSignal;
  }
  /**
   * 运行 `/bin/sh -c <command>`（子进程 setsid 成独立进程组）：并发收集 stdout/stderr，
   * 超时整组 SIGKILL 并 reap。阻塞工作在后台线程执行，返回 Promise（不阻塞 JS loop）。
   * options 也可直接传 cwd 字符串（位置简写）。spawn 失败（pipe/fork/cwd 非目录/
   * 起线程失败）reject 可捕获 Error。
   */
  export function exec(command: string, options?: ExecOptions | string): Promise<ExecResult>;
  /**
   * 长活子进程句柄（M15-a）：面向 MCP stdio 等交互协议——stdin 逐行写、stdout 逐行读。
   * 子进程 setsid 成独立进程组（pid 同时是 pgid），stderr 继承父进程（不建管道）。
   */
  export interface ProcessHandle {
    /** 写一行到子进程 stdin（缺省补 '\n'）。线程安全、非阻塞 best-effort；已退出/关闭 → 可捕获 Error。 */
    write(line: string): void;
    /** 读 stdout 的下一行（不含结尾 '\n'）；EOF → null；并发调用按 FIFO 顺序交付。 */
    readLine(): Promise<string | null>;
    /** 整组 SIGKILL（幂等）；退出码经 exited 落定。 */
    kill(): void;
    /** 子进程退出码（128+signum 的 shell 惯例），进程退出时落定。 */
    readonly exited: Promise<number>;
    /** 子进程 pid（setsid 后同时是进程组 id）。 */
    readonly pid: number;
  }
  /** spawn 选项。 */
  export interface SpawnOptions {
    /** 工作目录（缺省 = 进程 cwd；不是目录 → 可捕获 Error）。 */
    cwd?: string;
  }
  /**
   * 启动长活子进程 `/bin/sh -c <command>`（stdin/stdout 双管道，stderr 继承父进程）。
   * 返回 ProcessHandle：write/readLine 行式交互，kill 整组回收，exited 落定退出码。
   * 读线程与 JS 事件循环解耦（JSValue 不过线程边界）；句柄存活期间撑住事件循环并参与
   * 会话 drain，回收时 kill + reap + join（无僵尸/悬挂线程）。spawn 失败（pipe/fork/
   * cwd 非目录/起线程失败）→ 可捕获 Error。
   */
  export function spawn(command: string, opts?: SpawnOptions): ProcessHandle;
  /**
   * 平台写围栏（Sandbox 访问模式）是否可用：macOS = seatbelt（/usr/bin/sandbox-exec），
   * Linux = landlock（内核 ABI >= 1）。不可用时带 writableRoots 的 exec 会 reject。
   */
  export function sandboxAvailable(): boolean;
}

declare module "engine:llm" {
  /**
   * SSE wire 方言：引擎据同一传输核选择适配器，产出统一的 StreamEvent 词汇。
   * 缺省 anthropic-messages（既有行为不变）；openai-completions = OpenAI Chat Completions
   * （data: 行 + [DONE]）；openai-responses = OpenAI Responses（语义化 event: 行）。
   */
  export type LlmWire = "anthropic-messages" | "openai-completions" | "openai-responses";
  /** chat 请求（body 为已序列化的 JSON 字符串；请求体构造在业务层/provider 方言）。 */
  export interface ChatRequest {
    /** 完整 endpoint URL。 */
    url: string;
    /** header 列表，每行一条 "name: value"（libcurl 形状，稳健有序）；含 CR/LF 抛 TypeError。 */
    headerList?: string[];
    /** 请求体（JSON 字符串）。 */
    body: string;
    /** SSE wire 方言（缺省 anthropic-messages）；未知值抛可捕获 TypeError。 */
    wire?: LlmWire;
    /** 可选请求级硬超时（毫秒）；缺省不限总时长（连接 30s / 空闲 300s 超时仍生效）。 */
    timeoutMs?: number;
    /** 是否把原始 wire 帧随事件透传（诊断用；缺省 false，不拷贝/不跨边界）。 */
    includeRaw?: boolean;
  }
  /** 流事件（C++ SSE 解析器产出；字段按事件类型部分出现）。 */
  export interface StreamEvent {
    type:
      | "message_start"
      | "text_delta"
      | "thinking_start"
      | "thinking_delta"
      | "thinking_end"
      | "toolcall_start"
      | "toolcall_delta"
      | "toolcall_end"
      | "usage"
      | "provider_state"
      | "done"
      | "error";
    /** delta 文本（text/thinking/toolcall 参数增量；引擎恒为字符串，空增量给 ""）。 */
    text: string;
    /** 内容块身份（Anthropic block index / OpenAI Responses output_index / Chat tool_calls index；
     *  text_delta 无块 index 时缺省）。并行 toolcall 块可交错，消费方按此归并。 */
    contentIndex?: number;
    /** 工具调用 id / 名（toolcall_* 事件携带）。 */
    toolCallId?: string;
    toolName?: string;
    /** thinking 块签名（thinking_end 携带，Anthropic extended thinking 回传必需）。 */
    signature?: string;
    /** redacted_thinking 块的 opaque data（thinking_end 携带，与 signature 互斥）。 */
    redactedData?: string;
    /** provider_state 事件：协议级回放状态的 provider 标识（如 "openai-responses"）。 */
    provider?: string;
    /** provider_state 事件：原始回放状态 JSON（OpenAI Responses 为 response.output items 数组）。 */
    providerData?: string;
    /** 停止原因（usage 事件携带，如 "end_turn" / "tool_use"；各 wire 归一为 Anthropic 词汇）。 */
    stopReason?: string;
    /** 输入 tokens（message_start / usage 事件携带；Anthropic 为未命中缓存的新增输入）。 */
    inputTokens?: number;
    /** 输出 tokens（usage 事件携带，为该响应的累计快照）。 */
    outputTokens?: number;
    /** 推理 token（usage 事件携带，outputTokens 的子集；OpenAI wire 携带）。 */
    reasoningTokens?: number;
    /** prompt cache 命中（cache read）的 tokens（message_start / usage 事件携带）。 */
    cacheReadTokens?: number;
    /** 写入 prompt cache（cache creation）的 tokens（Anthropic wire 携带）。 */
    cacheWriteTokens?: number;
    /** cache creation 中 1h TTL 桶的 tokens（Anthropic 扩展保留）。 */
    cacheWrite1hTokens?: number;
    /** 错误消息（error 事件）。 */
    error?: string;
    /** 结构化错误类型（error 事件）：http / network / stream / protocol / provider。 */
    errorType?: "http" | "network" | "stream" | "protocol" | "provider";
    /** HTTP 状态码（errorType=http 时；0/缺省=无）。 */
    httpStatus?: number;
    /** 服务端 Retry-After 换算毫秒（有则给出，供退避层作为下界）。 */
    retryAfterMs?: number;
    /** 服务端 request-id（诊断用，若有）。 */
    requestId?: string;
    /** 错误响应体（error 事件携带）：传输级 http 错误为响应体前 2KiB；provider SSE error 帧为该帧 data 原文（JSON）。韧性层据此解析业务码。 */
    errorBody?: string;
    /** 原始 wire 帧（仅 includeRaw:true 时随事件透传）。 */
    raw?: string;
  }
  /**
   * 流式 chat 句柄：AsyncIterator（for await 消费；break/return 触发 TCP cancel），
   * 另带显式 cancel() 供宿主侧取消（如 M13-b run abort 时中断在途流）。
   */
  export interface ChatStream extends AsyncIterableIterator<StreamEvent> {
    /** 取消在途传输（幂等）：挂起的 next() reject "aborted"，此后 next() → done。 */
    cancel(): void;
  }
  /** 发起流式 chat，返回可取消的异步迭代句柄（单次消费）。 */
  export function chat(req: ChatRequest): ChatStream;
}

declare module "engine:codemode" {
  /** codemode 执行失败的四向分类。 */
  export type CodemodeErrorKind = "Script" | "Timeout" | "Aborted" | "Sandbox";
  /** 为什么失败。Script=脚本自身；Timeout=@options deadline；Aborted=宿主取消；
   *  Sandbox=沙箱/护栏层（hang、熔断、VM 内部破损），永不因脚本自身逻辑。 */
  export interface CodemodeError {
    kind: CodemodeErrorKind;
    message: string;
    stack?: string;
  }
  /** 输出流的 text 变体（text() / console.*；console=true 渲染进尾部 <console_output> 块）。 */
  export interface CodemodeTextItem {
    type: "text";
    text: string;
    console: boolean;
  }
  /** 输出流的 image 变体（image() 校验通过的 base64 数据；不进渲染文本）。 */
  export interface CodemodeImageItem {
    type: "image";
    /** base64 图像数据（已剥空白；PNG/JPEG/GIF/WebP 按签名探测）。 */
    data: string;
    mimeType: string;
  }
  /** 输出流的一项（发射序，含失败前产出）。 */
  export type CodemodeOutputItem = CodemodeTextItem | CodemodeImageItem;
  /** 一次嵌套工具调用的记录（发射序，与完成序无关）。 */
  export interface CodemodeCallRecord {
    name: string;
    /** ok=正常返回；error=回调抛错/reject/isError；cancelled=终态时未落定。 */
    status: "ok" | "error" | "cancelled";
    durationMs: number;
    /** status=error 时的失败文本。 */
    error: string | null;
  }
  /** store 变更（成功执行才有；值保持序列化 JSON 文本端到端）。 */
  export interface CodemodeStoreWrites {
    /** [key, json] 对，按写入序（store(key, undefined) 进入 delete）。 */
    set: [string, string][];
    delete: string[];
  }
  /** execute 选项（显式参数覆盖源码 @options 指令；默认 10000 tokens / 缺省 10 分钟截止）。 */
  export interface ExecuteOptions {
    /** 输出文本软 token 预算（估算 chars/4），超出保留头尾 + omission marker。 */
    maxOutputTokens?: number;
    /** 整个执行的硬截止毫秒；到点以 Timeout 分类收尾（显式给定时熔断只看它）。 */
    timeoutMs?: number;
    /**
     * 宿主取消面（M13-a）：run 的 AbortSignal；abort() 置位即在途脚本以 Aborted 分类
     * 收尾（含等待嵌套工具期间），不传则仅受 deadline 约束。
     */
    signal?: import("engine:runtime").AbortSignal;
  }
  /**
   * toolCallback 返回契约（业务 dispatch 的形状）：沙箱内 `tools.<name>(args)` 的
   * Promise 落定值。output 必备；isError=true 仍 resolve 进沙箱（脚本可见错误面），
   * 仅调用记录按 error 计。回调抛错/reject → 沙箱调用 reject(new Error(文本))。
   */
  export interface ToolCallResult {
    output: string;
    isError?: boolean;
    details?: unknown;
    /**
     * 工具结构化结果（M21）：业务 dispatch 透传的可选字段（工具声明 outputSchema 时已
     * 校验），引擎按 JSON 原样桥接入沙箱供脚本编程消费；不进入模型上下文。
     */
    structuredContent?: unknown;
  }
  /** 一次 codemode 执行的结果（失败也是结果：error 置位，partial output 保留）。 */
  export interface ExecuteResult {
    /** 渲染输出文本（body + <console_output> 块），软截断到 maxOutputTokens。 */
    text: string;
    /** 脚本 return 值的 JSON 文本；无返回或失败为 null。 */
    value: string | null;
    /** 输出项（发射序，含失败前产出）。 */
    output: CodemodeOutputItem[];
    /** text 被软截断时的全文；未截断时缺省。 */
    fullOutput?: string;
    /** 失败分类；成功为 null。 */
    error: CodemodeError | null;
    /** 脚本执行墙钟毫秒。 */
    wallTimeMs: number;
    storeWrites: CodemodeStoreWrites;
    /** 嵌套工具调用记录（发射序前 100 条）；无 toolCallback 时为空数组。 */
    calls: CodemodeCallRecord[];
    /** 发出的嵌套调用真实总数（calls 被截断时仍准确）。 */
    totalCalls: number;
  }
  /**
   * 在隔离 QuickJS 沙箱（全新 runtime + context，无 timers/fetch/fs/process/
   * require/modules，256MiB 堆 + 1MiB 栈上限 + 中断熔断 + hang 检测）中运行一段
   * 模型写的 JS（async function body）。可选首行 `// @options: {...}` 指令设定
   * max_output_tokens / timeout_ms。
   * M4-b 工具桥接：传 toolCallback 时脚本内 `tools.<name>(args)` 跨线程调到主循环
   * （逐个调用，回调在宿主层叠加 hooks/锁/校验；嵌套结果只回到沙箱 promise，不进
   * 模型上下文）。在途调用上限 32（溢出即刻拒绝）；进程级并发执行上限 2（排队
   * 60s 超时以 Sandbox 收尾）。不传 toolCallback 时 tools.<name> 调用即 reject。
   * 执行在后台线程，返回 Promise（不阻塞 JS loop）。
   */
  export function execute(
    source: string,
    options?: ExecuteOptions,
    toolCallback?: (name: string, args: unknown) => Promise<ToolCallResult> | ToolCallResult,
  ): Promise<ExecuteResult>;
}

declare module "engine:net" {
  /** HTTP 请求描述（headers 为 libcurl 形状的 "Name: value" 串数组，稳健有序）。 */
  export interface NetRequest {
    /** 完整 URL（必填）。 */
    url: string;
    /** HTTP 动词（缺省：有 body → POST，否则 GET）。 */
    method?: string;
    /** 请求头列表，每条一个 "Name: value"。 */
    headers?: string[];
    /** 请求体（UTF-8 字符串）。 */
    body?: string;
    /**
     * 取消信号（M13-a）：abort() 后中断在途传输，fetch 的 Promise **reject** 可捕获
     * Error（name="AbortError"，message="aborted"），不再 resolve NetResponse。
     * 缺省不可取消（既有行为不变）。
     */
    signal?: import("engine:runtime").AbortSignal;
  }
  /** fetch 响应（HTTP 状态码不抛错——错误面判定交业务；transport 失败才 reject）。 */
  export interface NetResponse {
    /** HTTP 状态码（跟随重定向后的最终响应）。 */
    status: number;
    /** 响应头对象（key 小写；重复 header 以 ", " 折叠）。 */
    headers: Record<string, string>;
    /** 响应体（非法 UTF-8 有损解码；上限 16MiB，超出 reject）。 */
    body: string;
  }
  /**
   * 通用 HTTP 请求（M5-a）：后台线程 libcurl 阻塞传输，返回 Promise（不阻塞 JS loop）。
   * DNS/连接/超时（总超时 300s）等 transport 错误 reject 可捕获 Error；任何 HTTP 状态
   * 码（含 4xx/5xx）正常 resolve，业务按 status 判定。可选 signal abort 后传输即刻中断
   * 并 reject AbortError（M15-b）。
   */
  export function fetch(req: NetRequest): Promise<NetResponse>;
  /** 原始 SSE 帧（通用协议形状：event 缺省 "message"；多行 data 以 \n 拼接）。 */
  export interface SseFrame {
    event: string;
    data: string;
  }
  /**
   * 原始 SSE 帧流（M5-a 长尾协议原语）：AsyncIterator 逐帧产出，无任何 provider 协议
   * 语义。消费驱动背压 + for await break/return（或 cancel()）即刻断 TCP。连接长活
   * （无总超时；持续 ~5min 无字节判定死链）。transport 失败 / HTTP >= 400 → in-flight
   * 及下一次 next() reject 可捕获 Error，此后 next() → done。
   */
  export function sse(req: NetRequest): AsyncIterableIterator<SseFrame> & { cancel(): void };
}

declare module "engine:crypto" {
  /**
   * 密码学安全随机字节（系统 CSPRNG）：0 <= n <= 16MiB 整数，越界抛可捕获 TypeError。
   */
  export function randomBytes(n: number): Uint8Array;
  /**
   * SHA-256 摘要（小写 hex，64 字符）。data: 字符串（按 UTF-8 字节）或 TypedArray 视图
   * （subarray 切片正确）或 ArrayBuffer。
   */
  export function sha256(data: string | Uint8Array | ArrayBuffer): string;
  /** HMAC 算法档位。 */
  export type HashAlg = "sha1" | "sha224" | "sha256" | "sha384" | "sha512";
  /**
   * HMAC 摘要（小写 hex；alg 缺省 "sha256"）。key/data 同 sha256 的字节语义。
   * 未知算法名抛可捕获 TypeError。
   */
  export function hmac(key: string | Uint8Array | ArrayBuffer,
                       data: string | Uint8Array | ArrayBuffer,
                       alg?: HashAlg): string;
}

declare module "engine:plugin" {
  /** 已加载插件条目（alive=false 表示宿主已崩溃/退出，尚未 unload）。 */
  export interface PluginInfo {
    id: string;
    alive: boolean;
  }
  /** 插件经 engine:runtime.emit 上报的事件（payload 为原 JSON 值）。 */
  export interface PluginEvent {
    type: string;
    payload: unknown;
  }
  /**
   * 加载第三方插件（插件 = 不可信 JS 子进程；manifest 见 tests/plugins/weather/plugin.json）。
   * 同步等待宿主 ready（含导出表）。失败抛可捕获 Error（manifest/入口/权限/启动错误）。
   * entryPath 缺省取 manifest.entry（相对 manifest 目录）。
   */
  export function loadPlugin(manifestPath: string, entryPath?: string): string;
  /**
   * 调用插件导出的函数：args 为位置参数数组（工具桥约定单对象参数 `[args]`）。
   * 阻塞 RPC 在后台线程执行，返回 Promise（不阻塞 JS loop）；插件崩溃/超时/未导出 →
   * reject 可捕获 Error。timeoutMs 覆盖宿主缺省调用超时（10s）。
   */
  export function callPlugin(
    id: string,
    functionName: string,
    args?: unknown[],
    timeoutMs?: number,
  ): Promise<unknown>;
  /** 卸载插件（shutdown → 回收子进程）；未知 id 返回 false。 */
  export function unloadPlugin(id: string): boolean;
  /** 当前已加载插件（含已崩溃未卸载的实例）。 */
  export function plugins(): PluginInfo[];
  /** 插件上报的事件（engine:runtime.emit），按上报序。 */
  export function pluginEvents(id: string): PluginEvent[];
  /** ready 帧上报的可调用导出函数名（host 只上报 function 类型的导出）。 */
  export function pluginExports(id: string): string[];
}

declare module "engine:json" {
  /**
   * 已解析 JSON 文档句柄（simdjson DOM；opaque 类，由引擎 finalizer 释放，无泄漏）。
   * parser 与文档缓冲一体持有，句柄存续期间 get/extract/materialize 均可用。
   */
  export class JsonDoc {
    private constructor();
  }
  /**
   * 解析 JSON 文本 → 句柄。语法错误抛可捕获 Error（simdjson 错误消息）。
   * 单文档上限：simdjson 默认深度（1024）。
   */
  export function parse(text: string): JsonDoc;
  /**
   * 按 JSON Pointer（RFC 6901，如 "/messages/0/content"）取值。指针不存在/越界抛
   * 可捕获 Error。返回值类型：object/array/string/number/boolean/null。
   */
  export function get(doc: JsonDoc, pointer: string): unknown;
  /**
   * 批量按 JSON Pointer 取值（一次调用多路取值，摊薄 FFI 成本）；任一指针失败抛
   * 可捕获 Error（全有或全无）。
   */
  export function extract(doc: JsonDoc, pointers: string[]): unknown[];
  /** 全量物化为 JS 值（element → JSValue 递归；大整数超 double 精度时按 number 降级）。 */
  export function materialize(doc: JsonDoc): unknown;
}
