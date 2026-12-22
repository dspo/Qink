// harness CLI（MVP）：驱动 JS 业务脚本完成会话管理与 agent 运行。architecture.md §18 D3。
// 子命令：run / new / prompt / resume / list。事件以 JSONL 输出 stdout，日志 stderr。
// pi 格式会话的落盘/恢复/枚举由 business/session*.js 在 JS 层实现；CLI 只装配 __config
// 并运行脚本，业务脚本经 engine:runtime.print 写 raw JSON 到 stdout（CLI 直接转发）。
// LLM 配置经环境变量：ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY / ANTHROPIC_MODEL。
#include <charconv>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <map>
#include <memory>
#include <string>

#include "harness/harness.h"

namespace fs = std::filesystem;
using harness::Engine;

static std::string Env(const char *k, const char *def = "") {
    const char *v = std::getenv(k);
    return v ? v : def;
}

static std::string SessionsDir() { return Env("HARNESS_SESSIONS", "sessions"); }

static std::string Option(int argc, char **argv, const std::string &name, const std::string &def);

static bool HasFlag(int argc, char **argv, const std::string &name) {
    for (int i = 1; i < argc; i++)
        if (name == argv[i]) return true;
    return false;
}

// --workers N（或 HARNESS_WORKERS）：N>0 启用 Worker 线程池（会话按 id 亲和路由）；
// 缺省/0 保持单 Worker 内联（默认路径）。
static std::unique_ptr<Engine> MakeEngine(int argc, char **argv) {
    const std::string v = Option(argc, argv, "--workers", Env("HARNESS_WORKERS", "0"));
    int n = 0;
    const auto *begin = v.data();
    const auto *end = begin + v.size();
    const auto [ptr, ec] = std::from_chars(begin, end, n);
    if (ec != std::errc{} || ptr != end || n <= 0) return std::make_unique<Engine>();
    return std::make_unique<Engine>(
        harness::EngineOptions{.worker_count = static_cast<unsigned>(n), .entry_path = {}});
}

static void PrintEvents(const harness::RunResult &r) {
    for (const auto &[type, payload] : r.events)
        std::printf("{\"type\":\"%s\",\"payload\":%s}\n", type.c_str(), payload.c_str());
    std::fflush(stdout);
}

// 授予凭证库（HARNESS_GRANTED_STORE=name=path）：probe/e2e 绑定临时 SQLite 库；
// 缺省不授予（engine:granted readStore/writeStore 未授名即拒——CLI 无 store 面）。
static harness::SessionOptions MakeSessionOptions() {
    harness::SessionOptions options;
    const std::string spec = Env("HARNESS_GRANTED_STORE");
    if (!spec.empty()) {
        const auto eq = spec.find('=');
        if (eq != std::string::npos) {
            options.granted_stores.push_back(harness::GrantedStore{
                spec.substr(0, eq), spec.substr(eq + 1), harness::GrantedStore::Mode::kReadWrite});
        }
    }
    return options;
}

// 运行业务脚本：config 注入 globalThis.__config；事件 JSONL 走 stdout，错误走 stderr。
static int RunScript(const std::string &script, const std::map<std::string, std::string> &config,
                     int argc, char **argv) {
    auto e = MakeEngine(argc, argv);
    auto r = e->RunFile(script, config, {}, MakeSessionOptions());
    PrintEvents(r);
    if (!r.ok) std::fprintf(stderr, "error: %s\n", r.error.c_str());
    return r.ok ? r.exit_code : 1;
}

// LLM 配置：CLI  flag 优先，环境变量回退，最后默认值。
static std::map<std::string, std::string> LlmConfig(int argc, char **argv, const std::string &input,
                                                    const std::string &sessionPath) {
    return {
        {"input", input},
        {"sessionPath", sessionPath},
        {"wire", Option(argc, argv, "--wire-api", Env("ANTHROPIC_WIRE_API", "anthropic-messages"))},
        {"baseUrl",
         Option(argc, argv, "--endpoint", Env("ANTHROPIC_BASE_URL", "https://api.anthropic.com"))},
        {"apiKey", Option(argc, argv, "--apikey", Env("ANTHROPIC_API_KEY", ""))},
        {"model", Option(argc, argv, "--model", Env("ANTHROPIC_MODEL", "claude-sonnet-4-5"))},
        {"reasoningEffort",
         Option(argc, argv, "--reasoning-effort", Env("ANTHROPIC_REASONING_EFFORT", ""))},
        // Provider 路由/降级（M15-c）：虚拟模型 routes JSON + 有序 fallback 列表（逗号分隔或
        // JSON 数组）；缺省空 → identity 路由、无降级（既有行为不变）。
        {"virtualModels",
         Option(argc, argv, "--virtual-models", Env("HARNESS_VIRTUAL_MODELS", ""))},
        {"fallbackModels",
         Option(argc, argv, "--fallback-models", Env("HARNESS_FALLBACK_MODELS", ""))},
        // 有界重试（M11）：缺省 5；显式 0 = 不重试（受控环境/降级回归用）。
        {"maxRetries", Option(argc, argv, "--max-retries", Env("HARNESS_MAX_RETRIES", ""))},
        // prompt-cache 断点保留级别（M9-b）：short（缺省 5m）| long（1h TTL）| none（无断点）。
        {"cacheRetention",
         Option(argc, argv, "--cache-retention", Env("ANTHROPIC_CACHE_RETENTION", ""))},
        // prompt-cache warming（M16-a）：缺省关；TTL 毫秒（缺省 300000）与价格 JSON 可配。
        // 仅长活会话有意义（CLI 单 run 结束即 exit，warming 定时器在 exit 前取消）。
        {"cacheWarming", Option(argc, argv, "--cache-warming", Env("HARNESS_CACHE_WARMING", ""))},
        {"cacheTtlMs", Option(argc, argv, "--cache-ttl-ms", Env("HARNESS_CACHE_TTL_MS", ""))},
        {"cacheWarmingPrices",
         Option(argc, argv, "--cache-warming-prices", Env("HARNESS_CACHE_WARMING_PRICES", ""))},
        // 上下文管理（M12）：窗口 / 输出预留 / 保留段预算 / 压缩开关（缺省 200000/16384/20000/on）。
        {"contextWindow",
         Option(argc, argv, "--context-window", Env("HARNESS_CONTEXT_WINDOW", ""))},
        {"reserveTokens",
         Option(argc, argv, "--reserve-tokens", Env("HARNESS_RESERVE_TOKENS", ""))},
        {"keepRecentTokens",
         Option(argc, argv, "--keep-recent-tokens", Env("HARNESS_KEEP_RECENT_TOKENS", ""))},
        {"compaction", Option(argc, argv, "--compaction", Env("HARNESS_COMPACTION", ""))},
        // 控制流（M13-b）：安全轮数上限（opt-in 兜底；缺省 0 = 不限，收敛靠提醒流）。
        {"maxTurns", Option(argc, argv, "--max-turns", Env("HARNESS_MAX_TURNS", ""))},
        // <harness> 预算提醒旋钮（runtime reminders）：缺省 on；doom 提醒不随此关。
        {"budgetReminders",
         Option(argc, argv, "--budget-reminders", Env("HARNESS_BUDGET_REMINDERS", ""))},
        // 系统提示环境段（专业化改造 commit 3/3）：platform/shell/project 元数据可选下发，
        // 空串 = environment 段相应行省略。宿主链路（ThinkingLink）由 Qt 侧现读填入；CLI
        // 缺省空（测试/特殊部署经 flag/env 显式给）。
        {"platform", Option(argc, argv, "--platform", Env("HARNESS_PLATFORM", ""))},
        {"shell", Option(argc, argv, "--shell", Env("HARNESS_SHELL", ""))},
        {"projectRoot", Option(argc, argv, "--project-root", Env("HARNESS_PROJECT_ROOT", ""))},
        {"projectDirs", Option(argc, argv, "--project-dirs", Env("HARNESS_PROJECT_DIRS", ""))},
        // addendum（cfg.systemPromptAppend）：追加在全部命名段之后的自定义文案。
        {"systemPromptAppend",
         Option(argc, argv, "--system-prompt-append", Env("HARNESS_SYSTEM_PROMPT_APPEND", ""))},
        // 工具输出预算 + spill/artifact store（M14-a / M19）：内联字符预算、spill 开关、
        // 存储目录与 spill 内联阈值（缺省 30000 / on / <session>.spill / 30000）。
        {"toolOutputMaxChars",
         Option(argc, argv, "--tool-output-max-chars", Env("HARNESS_TOOL_OUTPUT_MAX_CHARS", ""))},
        {"spill", Option(argc, argv, "--spill", Env("HARNESS_SPILL", ""))},
        {"spillDir", Option(argc, argv, "--spill-dir", Env("HARNESS_SPILL_DIR", ""))},
        {"spillInlineChars",
         Option(argc, argv, "--spill-inline-chars", Env("HARNESS_SPILL_INLINE_CHARS", ""))},
        // 第三方插件（M7-c）：manifest 路径列表（逗号分隔）；缺省不加载（既有行为不变）。
        {"plugins", Option(argc, argv, "--plugins", Env("HARNESS_PLUGINS", ""))},
        // MCP server（M15-b）：McpServerConfig JSON 数组文本；缺省不连接（既有行为不变）。
        {"mcpServers", Option(argc, argv, "--mcp-servers", Env("HARNESS_MCP_SERVERS", ""))},
        // 访问模式（M8-b）：Full Access（缺省）| Sandbox + writable roots（逗号分隔或 JSON 数组）。
        {"accessMode", Option(argc, argv, "--access-mode", Env("HARNESS_ACCESS_MODE", ""))},
        {"writableRoots",
         Option(argc, argv, "--writable-roots", Env("HARNESS_WRITABLE_ROOTS", ""))},
        // 可重入业务入口（P0b-2）：interactive=1 → agent.js 顶层走交互式长活会话
        //（onCommand 接 dispatch routes，cfg.input 作首轮种子）；缺省单 run 即退出。
        {"interactive", Option(argc, argv, "--interactive", Env("HARNESS_INTERACTIVE", ""))},
        {"debug", HasFlag(argc, argv, "--debug") ? "1" : ""},
    };
}

static std::string Option(int argc, char **argv, const std::string &name, const std::string &def) {
    for (int i = 1; i < argc - 1; i++)
        if (name == argv[i]) return argv[i + 1];
    return def;
}

int main(int argc, char **argv) {
    if (argc < 2) {
        std::fprintf(
            stderr,
            "usage:\n"
            "  harness run <script.js|script.qbc>   (extension selects dev source /"
            " delivery bytecode)\n"
            "  harness new [--cwd DIR] [--dir SESSIONS]\n"
            "  harness prompt <sid> <text> [--script agent.js] [--dir SESSIONS]\n"
            "  harness resume <sid> [text] [--script agent.js] [--dir SESSIONS]\n"
            "  harness list [--dir SESSIONS]\n"
            "\nWorker pool: --workers N (or HARNESS_WORKERS; default 0 = single inline worker)\n"
            "\nAccess mode: --access-mode full-access|sandbox  --writable-roots a,b\n"
            "  (or HARNESS_ACCESS_MODE / HARNESS_WRITABLE_ROOTS; default full-access)\n"
            "\nLLM flags (prompt/resume; env fallback): --wire-api "
            "anthropic-messages|openai-completions|openai-responses\n"
            "  --endpoint URL  --apikey KEY  --model M  --reasoning-effort low|medium|high\n"
            "  --cache-retention short|long|none  (or ANTHROPIC_CACHE_RETENTION; default short)\n"
            "  --cache-warming on|off  --cache-ttl-ms N  --cache-warming-prices JSON\n"
            "  (or HARNESS_CACHE_WARMING / HARNESS_CACHE_TTL_MS / HARNESS_CACHE_WARMING_PRICES;\n"
            "   default off / 300000 / built-in table; idle warming needs a long-lived host)\n"
            "  --context-window N  --reserve-tokens N  --keep-recent-tokens N  --compaction "
            "on|off\n"
            "  (or HARNESS_CONTEXT_WINDOW / HARNESS_RESERVE_TOKENS / HARNESS_KEEP_RECENT_TOKENS /\n"
            "   HARNESS_COMPACTION; defaults 200000 / 16384 / 20000 / on)\n"
            "  --max-turns N  (or HARNESS_MAX_TURNS; default 0 = unlimited, opt-in cap)\n"
            "  --budget-reminders on|off  (or HARNESS_BUDGET_REMINDERS; default on)\n"
            "  --platform NAME  --shell PATH  --project-root DIR  --project-dirs a,b\n"
            "  --system-prompt-append TEXT\n"
            "  (or HARNESS_PLATFORM / HARNESS_SHELL / HARNESS_PROJECT_ROOT /\n"
            "   HARNESS_PROJECT_DIRS / HARNESS_SYSTEM_PROMPT_APPEND; default empty =\n"
            "   environment section lines omitted; append lands after all named sections)\n"
            "  --max-retries N  (or HARNESS_MAX_RETRIES; default 5, 0 = no retry)\n"
            "  --tool-output-max-chars N  --spill on|off  --spill-dir DIR  --spill-inline-chars N\n"
            "  (or HARNESS_TOOL_OUTPUT_MAX_CHARS / HARNESS_SPILL / HARNESS_SPILL_DIR /\n"
            "   HARNESS_SPILL_INLINE_CHARS; defaults 30000 / on / <session>.spill / 30000)\n"
            "  --virtual-models '{\"fast\":{\"model\":\"claude-haiku\"}}'  (virtual model routes)\n"
            "  --fallback-models a,b  (ordered fallback chain; comma list or JSON array)\n"
            "  --plugins a/plugin.json[,b/plugin.json]  (third-party plugin manifests)\n"
            "  --mcp-servers '[{\"name\":\"s\",\"command\":\"cmd\",\"args\":[]}]'  (MCP servers "
            "JSON)\n");
        return 2;
    }
    std::string cmd = argv[1];

    if (cmd == "run") {
        if (argc < 3) return 2;
        // --config k=v（可重复）：注入 globalThis.__config（与 new/prompt 的 config 装配
        // 同一面）；focused 自测（如 net 需要注入 mock server 地址）经此传参。
        std::map<std::string, std::string> config;
        for (int i = 3; i < argc - 1; i++) {
            if (std::strcmp(argv[i], "--config") == 0) {
                std::string kv = argv[i + 1];
                auto eq = kv.find('=');
                if (eq != std::string::npos) config.emplace(kv.substr(0, eq), kv.substr(eq + 1));
                i++;
            }
        }
        // 访问模式 flags（M8-b）：--config 显式给的键优先，其次 flag/env，缺省 Full Access。
        if (!config.contains("accessMode"))
            config["accessMode"] =
                Option(argc, argv, "--access-mode", Env("HARNESS_ACCESS_MODE", ""));
        if (!config.contains("writableRoots"))
            config["writableRoots"] =
                Option(argc, argv, "--writable-roots", Env("HARNESS_WRITABLE_ROOTS", ""));
        auto e = MakeEngine(argc, argv);
        auto r = e->RunFile(argv[2], config, {}, MakeSessionOptions());
        PrintEvents(r);
        if (!r.ok) std::fprintf(stderr, "error: %s\n", r.error.c_str());
        return r.ok ? r.exit_code : 1;
    }

    // new/list：pi 格式会话管理在 JS（business/session_cli.js），CLI 只转发其 raw JSON stdout。
    if (cmd == "new") {
        std::string dir = Option(argc, argv, "--dir", SessionsDir());
        std::string cwd = Option(argc, argv, "--cwd", fs::current_path().string());
        std::string script = Option(argc, argv, "--script", "business/session_cli.js");
        return RunScript(script, {{"op", "new"}, {"cwd", cwd}, {"dir", dir}}, argc, argv);
    }

    if (cmd == "list") {
        std::string dir = Option(argc, argv, "--dir", SessionsDir());
        std::string script = Option(argc, argv, "--script", "business/session_cli.js");
        return RunScript(script, {{"op", "list"}, {"dir", dir}}, argc, argv);
    }

    if (cmd == "prompt" || cmd == "resume") {
        if (argc < 3) return 2;
        std::string sid = argv[2];
        std::string input = (argc >= 4 && argv[3][0] != '-') ? argv[3] : "";
        std::string dir = Option(argc, argv, "--dir", SessionsDir());
        std::string script = Option(argc, argv, "--script", "business/agent.js");
        std::string path = dir + "/" + sid + ".jsonl";
        if (!fs::exists(path)) {
            std::fprintf(stderr, "session not found: %s\n", path.c_str());
            return 1;
        }
        auto cfg = LlmConfig(argc, argv, input, path);
        const std::string wire = cfg["wire"];
        if (wire != "anthropic-messages" && wire != "openai-completions" &&
            wire != "openai-responses") {
            std::fprintf(stderr,
                         "unsupported --wire-api %s (supported: anthropic-messages|"
                         "openai-completions|openai-responses)\n",
                         wire.c_str());
            return 2;
        }
        return RunScript(script, cfg, argc, argv);
    }

    std::fprintf(stderr, "unknown command: %s\n", cmd.c_str());
    return 2;
}
