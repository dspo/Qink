// hashline Edit 机制（M2-b）：行锚定 patch + 内容指纹 TAG 校验。
// 移植  -harness core/hashline（自有仓库，不受 clean-room 约束）：
// hash.rs（Tag 指纹）/ parser.rs（patch 文法）/ apply.rs（回前向应用）/ edit.rs（persist 风格还原）。
// 本里程碑落 CORE 子集：Tag + SWAP/DEL/INS + tag 校验 + 回前向应用 + stale 拒绝；
// 拉伸项（CUT/PASTE 剪贴板、.BLK 括号块、REM/MV 文件级、3-way stale 恢复）显式延后。
// 纯机制层（std::expected 错误面，无可捕获异常）；JS 绑定见 edit_module.cpp（engine:edit）。
//
// 核心契约：patch 里的行号一律引用「Read 时的原始文件」，跨 hunk 不漂移
// （应用按行号从后向前，前面的编辑不动后面 hunk 的行号）；每个 section 头
// `[<path>#<TAG>]` 携带 Read 铸造的 tag，全部校验通过才落盘（all-or-nothing）。
#pragma once

#include <cstddef>
#include <expected>
#include <string>
#include <string_view>
#include <vector>

namespace harness::edit {

// ---- 内容指纹（hash.rs）----

// 6 位大写 hex tag：内容先做 LF 归一（剥 BOM、CRLF/孤立 CR → LF），再逐行去掉
// 行尾空白（空格/tab/'\r'），最后忽略文件结尾换行符，取 XXH32（seed 0）低 24 位。
// 同一内容恒得同一 tag；CRLF 与 display 截尾不漂移 tag。
// 「忽略结尾换行符」相对  hash.rs 的一处放宽：engine:fs read_file 是 getline
// 语义（本就丢结尾换行），而 EditFile 读原始字节——两侧必须对同一文件得同一 tag，
// 故把结尾换行吸收进归一（行内容级别的空白仍敏感）。
[[nodiscard]] std::string Tag(std::string_view content);

// 原始文件字节 → tag：先做 read_file 投影（getline 语义去结尾换行、保留 '\r'），
// 再走 Tag()。EditFile 用它；Tag() 则已假定输入是投影后的形状（JS Read 侧）。
[[nodiscard]] std::string TagOfRawFile(std::string_view raw);

// LF 归一：剥前导 BOM，CRLF → LF，孤立 CR → LF。
[[nodiscard]] std::string NormalizeToLf(std::string_view raw);

// 原始字节是否为 CRLF 行尾 / 带前导 BOM（persist 风格还原用）。
[[nodiscard]] bool DetectCrlf(std::string_view raw);
[[nodiscard]] bool HasBom(std::string_view raw);

// 写盘风格还原（edit.rs persist）：apply 只见 LF 行数组，落盘前恢复原文件的
// BOM / CRLF 行尾 / 结尾换行，使每次编辑是最小内容增量而非全文件重排。
[[nodiscard]] std::string Persist(std::string_view lf_text, bool crlf, bool bom,
                                  bool trailing_nl);

// ---- patch 模型（parser.rs CORE 子集）----

// INS 落点：锚行前 / 锚行后 / 文件头 / 文件尾。
enum class InsPos { Pre, Post, Head, Tail };

struct Op {
    enum class Kind { Swap, Del, Ins };
    Kind kind = Kind::Swap;
    // Swap/Del：1 起始、双端闭区间 [start, end]（原始行号）。
    std::size_t start = 0;
    std::size_t end = 0;
    // Ins：Head/Tail 无锚（anchor_set=false）；Pre/Post 锚 1 起始行号。
    bool anchor_set = false;
    std::size_t anchor = 0;
    InsPos pos = InsPos::Pre;
    // body：替换/插入的最终内容行（不带行尾符）。
    std::vector<std::string> body;
};

// 一个文件 section：`[<path>#<TAG>]` 头 + 其下 ops。
struct FilePatch {
    std::string path;
    std::string tag;
    std::vector<Op> ops;
};

// 解析结果：sections（同路径 section 已按  merge_same_path_sections 语义
// 合并）+ 模型可读的容错警告（如裸体行被当作字面内容）。
struct ParsedPatch {
    std::vector<FilePatch> files;
    std::vector<std::string> warnings;
};

// 解析失败：patch 内 1 起始行号 + 原因（模型可读）。
struct ParseError {
    std::size_t line = 0;
    std::string message;
};

// 解析 patch 文本。文法（CORE）：
//   *** Begin Patch / *** End Patch   可选信封，静默吞掉
//   [<path>#<TAG>]                    section 头（TAG = 6 位大写 hex）
//   SWAP N.=M:  / SWAP N:             区间替换（后随 +TEXT 体行）
//   DEL N.=M    / DEL N               区间删除（无体）
//   INS.PRE N: / INS.POST N: / INS.HEAD: / INS.TAIL:   插入（后随体行）
//   +TEXT                             体行；`+` 独占一行 = 空行；
//                                     `+-x`/`++x` 转义字面 `-`/`+` 行首
// 容错（移植 parser.rs 相应分支）：区间分隔符宽松（`-`/`=`/`.`/`..`/空格/`…`
// 皆可，悬空分隔符坍缩为 N.=N）；体行缺 `+` 前缀按字面内容收（警告）；
// `-old` 统一 diff 残留行按  resolve_minus_rows 规则处置；
// `*** Update File:` 等 apply_patch 信封行具名报错。
[[nodiscard]] std::expected<ParsedPatch, ParseError> ParsePatch(std::string_view patch);

// ---- apply（apply.rs CORE）----

// 应用结果：新 LF 文本 + 新行出身表（供 unified diff 精确对齐）。
// line_origin[i] < old_line_count ⇒ 新第 i 行即旧行该下标（0 起）未被改动；
// ≥ old_line_count ⇒ patch 插入的新行。
struct ApplyResult {
    std::string text;
    std::size_t old_line_count = 0;
    std::vector<std::size_t> line_origin;
};

// 对 LF 归一文本应用 ops。行号引用原始内容；hunks 全量校验后从后向前应用
// （行号不漂移）；消费区间（Swap/Del）重叠、插入点落入消费区间 → 报错
// all-or-nothing。SWAP 体回声上下文的边界修剪（repair_boundaries）同 。
[[nodiscard]] std::expected<ApplyResult, std::string> Apply(std::string_view lf_text,
                                                            const std::vector<Op>& ops);

// ---- unified diff ----

// 依据 ApplyResult 的出身表生成 unified diff（3 行上下文，`---/+++/<path>` 头，
// `@@ -a,b +c,d @@` hunk 头）。出身表即实际变换，精确无启发式。
[[nodiscard]] std::string UnifiedDiff(std::string_view old_lf, const ApplyResult& applied,
                                      std::string_view path);

// ---- EditFile：读 → 验 tag → 应用 → 原子写 ----

struct EditResult {
    std::string new_tag;                 // 编辑后内容的 tag（模型下一次编辑的锚）
    std::string diff;                    // unified diff（空串 = 无变化）
    std::vector<std::string> warnings;   // parser 容错警告（透传给模型）
};

// 单文件 hashline 编辑：读原始字节 → 逐 section 校验 tag（不匹配 → stale 错误，
// 文案区分「漂移」与「本会话从未铸造」）→ 应用 → Persist 风格还原 → 原子写
// （jsonl::WriteAtomic：同目录临时文件 + fsync + rename）。全量校验通过才写。
// patch 的 section path 仅作展示；落盘文件以 path 参数为准（engine:edit 契约）。
[[nodiscard]] std::expected<EditResult, std::string> EditFile(const std::string& path,
                                                              std::string_view patch);

// ---- tag 出身登记（进程局部，区分「漂移」与「从未铸造」）----

// Read 侧每铸一个 tag（engine:edit.hash）记一笔；EditFile 判 stale 时：
// tag 在册 → 「文件在 Read 与 Edit 之间被改动」（漂移）；
// 不在册 → 「tag 非本会话铸造（编造或上一会话遗留）」。进程局部 + 有界。
void RecordMintedTag(std::string tag);
[[nodiscard]] bool TagMinted(std::string_view tag);

}  // namespace harness::edit
