// M2-b 验收：hashline Edit 机制（headless）。重点：Tag 指纹确定性 + 归一不变量
// （尾随空白 / CRLF / 结尾换行不漂移）、ParsePatch（SWAP/DEL/INS 单多 hunk、转义体行、
// 同路径合并、具名错误）、Apply（回前向、原始行号跨 hunk 不漂移、重叠/越界拒绝、
// 边界回声修剪）、UnifiedDiff、Persist 风格还原、EditFile（tag 校验 / stale 拒绝
// 的漂移与从未铸造区分 / CRLF+BOM+结尾换行保持 / 原子落盘）。
#include "harness/edit/hashline.h"

#include <unistd.h>  // mkdtemp

#include <algorithm>
#include <cstdio>
#include <filesystem>
#include <format>
#include <fstream>
#include <iterator>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace fs = std::filesystem;
using harness::edit::Apply;
using harness::edit::ApplyResult;
using harness::edit::EditFile;
using harness::edit::EditResult;
using harness::edit::FilePatch;
using harness::edit::InsPos;
using harness::edit::Op;
using harness::edit::ParsedPatch;
using harness::edit::ParseError;
using harness::edit::ParsePatch;
using harness::edit::Persist;
using harness::edit::RecordMintedTag;
using harness::edit::Tag;
using harness::edit::TagMinted;
using harness::edit::TagOfRawFile;
using harness::edit::UnifiedDiff;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

// 唯一临时目录（mkdtemp），用完整体回收
static std::string MakeTempDir() {
    std::string tmpl = (fs::temp_directory_path() / "hashline-test-XXXXXX").string();
    std::vector<char> buf(tmpl.begin(), tmpl.end());
    buf.push_back('\0');
    const char *d = ::mkdtemp(buf.data());
    return d != nullptr ? std::string(d) : std::string();
}

static std::string ReadRaw(const std::string &path) {
    std::ifstream f(path, std::ios::binary);
    return {std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>()};
}

static void WriteRaw(const std::string &path, std::string_view content) {
    std::ofstream f(path, std::ios::binary | std::ios::trunc);
    f.write(content.data(), static_cast<std::streamsize>(content.size()));
}

static bool IsSixUpperHex(const std::string &s) {
    if (s.size() != 6) return false;
    const auto isUpperHex = [](char c) { return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F'); };
    return std::ranges::all_of(s, isUpperHex);
}

// patch 首个 section 的 tag 替换为给定 tag（构造 stale / fresh 用例）。
static std::string Retag(std::string patch, const std::string &tag) {
    const size_t b = patch.find('#');
    if (b == std::string::npos) return patch;
    size_t e = b;
    while (e < patch.size() && patch[e] != ']') ++e;
    return patch.substr(0, b + 1) + tag + patch.substr(e);
}

int main() {
    const std::string dir = MakeTempDir();
    if (dir.empty()) {
        std::printf("FAIL hashline.tempdir\n");
        return 1;
    }

    // ---- Tag：确定性 / 形状 / 归一不变量 ----
    const std::string t1 = Tag("fn main() {\n    println!(\"hi\");\n}\n");
    Check(IsSixUpperHex(t1), "hashline.tag.six_upper_hex");
    Check(t1 == Tag("fn main() {\n    println!(\"hi\");\n}\n"), "hashline.tag.deterministic");
    Check(t1 == Tag("fn main() {   \n    println!(\"hi\");\t\n}\n"),
          "hashline.tag.trailing_ws_stable");
    Check(Tag("a\nb\nc\n") == Tag("a\r\nb\r\nc\r\n"), "hashline.tag.crlf_stable");
    Check(Tag("fn main() {}\n") != Tag("fn other() {}\n"), "hashline.tag.content_differs");
    Check(Tag("") == Tag("\n"), "hashline.tag.empty_vs_newline");
    // 关键契约：engine:fs read_file（getline 语义）形状与原始字节形状同 tag——
    // 结尾换行 / 结尾空行不漂移，Read 侧与 EditFile 侧必然一致。
    Check(Tag("a\nb") == Tag("a\nb\n"), "hashline.tag.terminator_insensitive");
    Check(TagOfRawFile("a\nb\n\n") == TagOfRawFile("a\nb\n") &&
              TagOfRawFile("a\nb\n\n") == Tag("a\nb"),
          "hashline.tag.raw_projection_matches_read");
    Check(Tag("hello") == Tag("hello"), "hashline.tag.no_newline_stable");

    // ---- Persist：行尾风格 / BOM / 结尾换行还原测试向量 ----
    Check(Persist("a\nb", false, false, true) == "a\nb\n", "hashline.persist.lf_trailing");
    Check(Persist("a\nb", true, false, true) == "a\r\nb\r\n", "hashline.persist.clf_trailing");
    Check(Persist("a\nb", false, false, false) == "a\nb", "hashline.persist.no_trailing");
    Check(Persist("", false, false, true).empty(), "hashline.persist.empty");
    Check(Persist("x", false, true, false) == "\xEF\xBB\xBFx", "hashline.persist.bom");
    Check(Persist("a\nb\n", true, false, true) == "a\r\nb\r\n\r\n",
          "hashline.persist.trailing_blank_crlf");

    // ---- ParsePatch：SWAP / DEL / INS 文法 ----
    {
        auto p = ParsePatch("[a.rs#1A2B3C]\nSWAP 2.=3:\n+x\n+y");
        Check(p.has_value() && p->files.size() == 1 && p->warnings.empty(),
              "hashline.parse.swap_range");
        if (p && !p->files.empty()) {
            const Op &op = p->files[0].ops[0];
            Check(op.kind == Op::Kind::Swap && op.start == 2 && op.end == 3 &&
                      op.body.size() == 2 && op.body[0] == "x" && op.body[1] == "y",
                  "hashline.parse.swap_range_fields");
        }
        auto q = ParsePatch("[a.rs#1A2B3C]\nSWAP 5:\n+z");
        Check(q.has_value() && q->files[0].ops[0].start == 5 && q->files[0].ops[0].end == 5,
              "hashline.parse.swap_single");
        auto r = ParsePatch("[a.rs#1A2B3C]\nDEL 2.=4\nDEL 7");
        Check(r.has_value() && r->files[0].ops.size() == 2 &&
                  r->files[0].ops[0].kind == Op::Kind::Del && r->files[0].ops[0].start == 2 &&
                  r->files[0].ops[0].end == 4 && r->files[0].ops[1].start == 7 &&
                  r->files[0].ops[1].end == 7,
              "hashline.parse.del_range_and_single");
    }
    {
        auto p = ParsePatch(
            "[a.rs#1A2B3C]\nINS.PRE 2:\n+x\nINS.POST 3:\n+y\nINS.HEAD:\n+h\nINS.TAIL:\n+t");
        Check(p.has_value() && p->files[0].ops.size() == 4, "hashline.parse.ins_variants");
        if (p && p->files[0].ops.size() == 4) {
            const auto &ops = p->files[0].ops;
            Check(ops[0].pos == InsPos::Pre && ops[0].anchor_set && ops[0].anchor == 2 &&
                      ops[1].pos == InsPos::Post && ops[1].anchor == 3 && !ops[2].anchor_set &&
                      ops[2].pos == InsPos::Head && ops[3].pos == InsPos::Tail,
                  "hashline.parse.ins_positions");
        }
    }
    {
        // 体行转义：`+` 独占 = 空行；+-x / ++x 转义字面；体内空行保留；前导空白保留。
        auto p = ParsePatch("[a.rs#1A2B3C]\nSWAP 1.=1:\n+\n+-x\n++y");
        Check(p.has_value() && p->files[0].ops[0].body.size() == 3 &&
                  p->files[0].ops[0].body[0].empty() && p->files[0].ops[0].body[1] == "-x" &&
                  p->files[0].ops[0].body[2] == "+y",
              "hashline.parse.body_escapes");
        auto q = ParsePatch("[a.rs#1A2B3C]\nSWAP 1.=1:\n+    code");
        Check(q.has_value() && q->files[0].ops[0].body[0] == "    code",
              "hashline.parse.body_leading_ws");
        auto s = ParsePatch("[a.rs#1A2B3C]\nSWAP 1.=1:\n+a\n\n+b");
        Check(s.has_value() && s->files[0].ops[0].body.size() == 3 &&
                  s->files[0].ops[0].body[1].empty(),
              "hashline.parse.interior_blank");
    }
    {
        // 信封可选 + 多 section + 同路径同 tag 合并。
        auto with = ParsePatch("*** Begin Patch\n[a.rs#1A2B3C]\nDEL 1\n*** End Patch");
        auto without = ParsePatch("[a.rs#1A2B3C]\nDEL 1");
        Check(with.has_value() && without.has_value() &&
                  with->files.size() == without->files.size() &&
                  with->files[0].ops.size() == without->files[0].ops.size(),
              "hashline.parse.envelope_optional");
        auto multi = ParsePatch("[a.rs#1A2B3C]\nDEL 1\n[b.rs#3C4D5E]\nDEL 2");
        Check(multi.has_value() && multi->files.size() == 2 && multi->files[0].path == "a.rs" &&
                  multi->files[1].path == "b.rs",
              "hashline.parse.multiple_sections");
        auto same = ParsePatch("[a.rs#1A2B3C]\nDEL 1\n[a.rs#1A2B3C]\nDEL 2");
        Check(same.has_value() && same->files.size() == 1 && same->files[0].ops.size() == 2,
              "hashline.parse.same_path_merged");
        auto mixed = ParsePatch("[a.rs#1A2B3C]\nDEL 1\n[a.rs#999999]\nDEL 2");
        Check(!mixed.has_value(), "hashline.parse.mixed_tags_rejected");
    }
    {
        // 宽容分隔符 / 悬空分隔符。
        auto p1 = ParsePatch("[a.rs#1A2B3C]\nSWAP 2-4:\n+x");
        auto p2 = ParsePatch("[a.rs#1A2B3C]\nSWAP 2..4:\n+x");
        auto p3 = ParsePatch("[a.rs#1A2B3C]\nSWAP 2 4:\n+x");
        auto p4 = ParsePatch("[a.rs#1A2B3C]\nSWAP 5-:\n+x");
        auto rng = [](const auto &p) {
            return p.has_value() && p->files[0].ops[0].start == 2 && p->files[0].ops[0].end == 4;
        };
        Check(rng(p1) && rng(p2) && rng(p3), "hashline.parse.lenient_separators");
        Check(p4.has_value() && p4->files[0].ops[0].start == 5 && p4->files[0].ops[0].end == 5,
              "hashline.parse.dangling_separator");
        auto dc = ParsePatch("[a.rs#1A2B3C]\nDEL 2.=4:");
        Check(dc.has_value() && dc->files[0].ops[0].end == 4, "hashline.parse.del_trailing_colon");
        auto es = ParsePatch("[a.rs#1A2B3C]\nSWAP 3.=5:");
        Check(
            es.has_value() && es->files[0].ops[0].kind == Op::Kind::Del && es->warnings.size() == 1,
            "hashline.parse.empty_swap_becomes_del");
    }
    {
        // 具名错误面。
        auto bad_tag = ParsePatch("[a.rs#bad]\nDEL 1");
        Check(!bad_tag.has_value() && bad_tag.error().message.contains("snapshot tag"),
              "hashline.parse.bad_tag_error");
        Check(!ParsePatch("[a.rs#1A2B3C]\nDEL 0").has_value(), "hashline.parse.zero_line_error");
        auto unk = ParsePatch("[a.rs#1A2B3C]\nFROB 1");
        Check(!unk.has_value() && unk.error().message.contains("unrecognized"),
              "hashline.parse.unrecognized_header");
        Check(!ParsePatch("[a.rs#1A2B3C]\nINS.PRE 2:").has_value(),
              "hashline.parse.empty_ins_error");
        auto ap = ParsePatch("[a.rs#1A2B3C]\n*** Update File: b.rs");
        Check(!ap.has_value() && ap.error().message.contains("apply_patch"),
              "hashline.parse.apply_patch_rejected");
        Check(!ParsePatch("DEL 1").has_value(), "hashline.parse.no_section_error");
        Check(!ParsePatch("[a.rs#1A2B3C]\nSWAP 2.=2:\n-    old_code();").has_value(),
              "hashline.parse.minus_only_rejected");
    }
    {
        // 容错：裸体行收为内容（警告）；-old 与 + 并存 → 丢弃旧行（警告）；bullet 保留。
        auto bare = ParsePatch("[a.rs#1A2B3C]\nSWAP 1.=1:\nfn f() {\n}");
        Check(bare.has_value() && bare->files[0].ops[0].body.size() == 2 &&
                  bare->files[0].ops[0].body[1] == "}" && !bare->warnings.empty(),
              "hashline.parse.bare_body_recovered");
        auto diff = ParsePatch("[a.rs#1A2B3C]\nSWAP 2.=2:\n-old();\n+new();");
        Check(diff.has_value() && diff->files[0].ops[0].body.size() == 1 &&
                  diff->files[0].ops[0].body[0] == "new();" && !diff->warnings.empty(),
              "hashline.parse.diff_old_rows_dropped");
        auto bullet = ParsePatch("[a.md#1A2B3C]\nSWAP 1.=1:\n- task");
        Check(bullet.has_value() && bullet->files[0].ops[0].body.size() == 1 &&
                  bullet->files[0].ops[0].body[0] == "- task",
              "hashline.parse.minus_bullet_kept");
    }

    // ---- Apply：回前向 + 原始行号不漂移 ----
    {
        auto r =
            Apply("A\nB\nC", {Op{.kind = Op::Kind::Swap, .start = 2, .end = 2, .body = {"Y"}}});
        Check(r.has_value() && r->text == "A\nY\nC", "hashline.apply.swap_single");
        auto g = Apply("A\nB\nC",
                       {Op{.kind = Op::Kind::Swap, .start = 2, .end = 2, .body = {"X", "Y", "Z"}}});
        Check(g.has_value() && g->text == "A\nX\nY\nZ\nC", "hashline.apply.swap_range_grows");
        auto d = Apply("A\nB\nC\nD", {Op{.kind = Op::Kind::Del, .start = 2, .end = 3, .body = {}}});
        Check(d.has_value() && d->text == "A\nD", "hashline.apply.del_range");
    }
    {
        //  ins_pre_post_head_tail：锚引用原始文件，PRE 先于 POST（同锚稳定序）。
        const Op head{.kind = Op::Kind::Ins, .pos = InsPos::Head, .body = {"H"}};
        const Op tail{.kind = Op::Kind::Ins, .pos = InsPos::Tail, .body = {"T"}};
        const Op pre{.kind = Op::Kind::Ins,
                     .anchor_set = true,
                     .anchor = 2,
                     .pos = InsPos::Pre,
                     .body = {"PRE"}};
        const Op post{.kind = Op::Kind::Ins,
                      .anchor_set = true,
                      .anchor = 2,
                      .pos = InsPos::Post,
                      .body = {"POST"}};
        const std::vector<Op> ops = {head, tail, pre, post};
        auto r = Apply("A\nB\nC", ops);
        Check(r.has_value() && r->text == "H\nA\nPRE\nPOST\nB\nC\nT",
              "hashline.apply.ins_pre_post_head_tail");
    }
    {
        // 多 hunk：行号均引用原始文件，回前向保证互不漂移。
        auto r =
            Apply("A\nB\nC", {Op{.kind = Op::Kind::Swap, .start = 1, .end = 1, .body = {"X"}},
                              Op{.kind = Op::Kind::Swap, .start = 3, .end = 3, .body = {"Z"}}});
        Check(r.has_value() && r->text == "X\nB\nZ", "hashline.apply.multi_hunk_original_lines");
        // 出身表：旧行 1(B) 保留。
        Check(r.has_value() && r->old_line_count == 3 && r->line_origin.size() == 3 &&
                  r->line_origin[1] == 1,
              "hashline.apply.line_origin");
    }
    {
        // 冲突拒绝：消费区间重叠 / 插入点落入消费区间 / 越界 / 空 INS 体。
        auto ov =
            Apply("A\nB\nC\nD", {Op{.kind = Op::Kind::Swap, .start = 1, .end = 3, .body = {"X"}},
                                 Op{.kind = Op::Kind::Swap, .start = 2, .end = 4, .body = {"Y"}}});
        Check(!ov.has_value(), "hashline.apply.overlap_rejected");
        const Op in_pre{.kind = Op::Kind::Ins,
                        .anchor_set = true,
                        .anchor = 5,
                        .pos = InsPos::Pre,
                        .body = {"X"}};
        const Op in_swap{.kind = Op::Kind::Swap, .start = 5, .end = 5, .body = {"Y"}};
        Check(!Apply("A\nB\nC\nD\nE", {in_pre, in_swap}).has_value(),
              "hashline.apply.ins_inside_swap_rejected");
        const Op adj_post{.kind = Op::Kind::Ins,
                          .anchor_set = true,
                          .anchor = 5,
                          .pos = InsPos::Post,
                          .body = {"Z"}};
        auto adj = Apply("A\nB\nC\nD\nE", {adj_post, in_swap});
        Check(adj.has_value() && adj->text == "A\nB\nC\nD\nY\nZ",
              "hashline.apply.ins_post_adjacent_ok");
        auto oob =
            Apply("A\nB", {Op{.kind = Op::Kind::Swap, .start = 1, .end = 99, .body = {"X"}}});
        Check(!oob.has_value(), "hashline.apply.out_of_bounds");
        const Op empty_ins{
            .kind = Op::Kind::Ins, .anchor_set = true, .anchor = 1, .pos = InsPos::Pre, .body = {}};
        Check(!Apply("A", {empty_ins}).has_value(), "hashline.apply.empty_ins_rejected");
    }
    {
        // 边界回声修剪：复读上下文行被剪；结构性 opener 保留；体不剪空。
        auto below = Apply(
            "A\nB\nC", {Op{.kind = Op::Kind::Swap, .start = 2, .end = 2, .body = {"NEW", "C"}}});
        Check(below.has_value() && below->text == "A\nNEW\nC",
              "hashline.apply.repair_drops_below_echo");
        auto above = Apply(
            "A\nB\nC", {Op{.kind = Op::Kind::Swap, .start = 2, .end = 2, .body = {"A", "NEW"}}});
        Check(above.has_value() && above->text == "A\nNEW\nC",
              "hashline.apply.repair_drops_above_echo");
        auto keep =
            Apply("A\nB\n{", {Op{.kind = Op::Kind::Swap, .start = 2, .end = 2, .body = {"{"}}});
        Check(keep.has_value() && keep->text == "A\n{\n{",
              "hashline.apply.repair_keeps_unbalanced");
        auto never = Apply("A\nB\n}\n",
                           {Op{.kind = Op::Kind::Swap, .start = 2, .end = 2, .body = {"}", "}"}}});
        Check(never.has_value() && never->text == "A\n}\n}",
              "hashline.apply.repair_never_empties_body");
    }

    // ---- UnifiedDiff ----
    {
        const std::string old_lf = "a\nb\nc\nd\ne\nf\ng\nh";
        ApplyResult applied;
        applied.old_line_count = 8;
        // b→B（换）、f→x,y（换并扩）：出身表直接对齐。
        applied.line_origin = {0, 100, 2, 3, 4, 101, 102, 6, 7};
        applied.text = "a\nB\nc\nd\ne\nx\ny\ng\nh";
        const std::string diff = UnifiedDiff(old_lf, applied, "f.txt");
        Check(diff.starts_with("--- f.txt\n+++ f.txt\n"), "hashline.diff.header");
        Check(diff.contains("@@ -1,8 +1,9 @@"), "hashline.diff.hunk_header");
        Check(diff.contains("-b") && diff.contains("+B") && diff.contains("-f") &&
                  diff.contains("+x"),
              "hashline.diff.rows");
        // 无变化 → 空 diff。
        ApplyResult same;
        same.old_line_count = 2;
        same.line_origin = {0, 1};
        same.text = "a\nb";
        Check(UnifiedDiff("a\nb", same, "f.txt").empty(), "hashline.diff.empty_when_same");
    }

    // ---- EditFile：tag 校验 / stale 拒绝 / 风格保持 / 落盘 ----
    const std::string path = (fs::path(dir) / "code.txt").string();
    const std::string original = "hello world\nfind me here\nbye\n";
    WriteRaw(path, original);
    const std::string raw = ReadRaw(path);
    const std::string live_tag = TagOfRawFile(raw);  // Read 侧铸造（hash(content) 同值）
    RecordMintedTag(live_tag);                       // hash() 绑定侧会在铸造时登记

    // fresh patch：SWAP 2（行号引用原始文件），成功 → 落盘 + 新 tag + diff。
    const std::string patch = std::format("[{}#{}]\nSWAP 2.=2:\n+found you", path, live_tag);
    auto r = EditFile(path, patch);
    Check(r.has_value(), "hashline.edit.fresh_ok");
    if (r) {
        Check(IsSixUpperHex(r->new_tag), "hashline.edit.new_tag_shape");
        Check(r->new_tag == TagOfRawFile(ReadRaw(path)), "hashline.edit.new_tag_matches_disk");
        Check(ReadRaw(path) == "hello world\nfound you\nbye\n", "hashline.edit.disk_content");
        Check(r->diff.contains("@@") && r->diff.contains("-find me here") &&
                  r->diff.contains("+found you"),
              "hashline.edit.diff_rows");
        Check(r->warnings.empty(), "hashline.edit.no_warnings");
    }

    // stale：引用旧 tag → 拒绝且不动盘（「漂移」措辞，tag 已在册）。
    auto stale = EditFile(path, Retag(patch, live_tag));
    Check(!stale.has_value() && stale.error().contains("stale tag, re-read the file") &&
              stale.error().contains("changed between read and edit"),
          "hashline.edit.stale_drifted");
    Check(ReadRaw(path) == "hello world\nfound you\nbye\n", "hashline.edit.stale_no_write");

    // stale：从未铸造（本会话外）→ 区分措辞。
    auto forged = EditFile(path, Retag(patch, "F00BAA"));
    Check(!forged.has_value() && forged.error().contains("not from this session"),
          "hashline.edit.stale_never_minted");

    // 解析错误面。
    auto bad = EditFile(path, "DEL 1");
    Check(!bad.has_value() && bad.error().contains("no [PATH#TAG] section"),
          "hashline.edit.no_section");
    auto oob =
        EditFile(path, std::format("[{}#{}]\nSWAP 9.=9:\n+x", path, TagOfRawFile(ReadRaw(path))));
    Check(!oob.has_value() && oob.error().contains("out of bounds"), "hashline.edit.range_oob");

    // CRLF + BOM + 结尾换行保持：最小内容增量。
    const std::string crlf_path = (fs::path(dir) / "crlf.txt").string();
    WriteRaw(crlf_path,
             "\xEF\xBB\xBF"
             "first\r\nsecond\r\n");
    const std::string crlf_tag = TagOfRawFile(ReadRaw(crlf_path));
    auto crlf_edit = EditFile(crlf_path, std::format("[{}#{}]\nDEL 2", crlf_path, crlf_tag));
    Check(crlf_edit.has_value(), "hashline.edit.crlf_ok");
    Check(ReadRaw(crlf_path) ==
              "\xEF\xBB\xBF"
              "first\r\n",
          "hashline.edit.crlf_bom_preserved");
    if (crlf_edit) {
        Check(TagOfRawFile(ReadRaw(crlf_path)) == crlf_edit->new_tag, "hashline.edit.crlf_new_tag");
    }

    // 无结尾换行的文件保持无结尾换行。
    const std::string nonl_path = (fs::path(dir) / "nonl.txt").string();
    WriteRaw(nonl_path, "x\ny");
    auto nonl_edit = EditFile(nonl_path, std::format("[{}#{}]\nINS.TAIL:\n+z", nonl_path,
                                                     TagOfRawFile(ReadRaw(nonl_path))));
    Check(nonl_edit.has_value() && ReadRaw(nonl_path) == "x\ny\nz",
          "hashline.edit.no_trailing_newline_preserved");

    // 多 hunk 一发编辑：行号引用同一原始快照。
    const std::string multi_path = (fs::path(dir) / "multi.txt").string();
    WriteRaw(multi_path, "1\n2\n3\n4\n5");
    const std::string multi_tag = TagOfRawFile(ReadRaw(multi_path));
    auto multi_edit = EditFile(
        multi_path,
        std::format("[{}#{}]\nSWAP 1.=1:\n+one\nDEL 4\nINS.POST 2:\n+2b", multi_path, multi_tag));
    Check(multi_edit.has_value() && ReadRaw(multi_path) == "one\n2\n2b\n3\n5",
          "hashline.edit.multi_hunk");

    // 体行容错经 EditFile 生效：裸体行收编 + 警告透传。
    const std::string bare_path = (fs::path(dir) / "bare.txt").string();
    WriteRaw(bare_path, "a\nb\nc");
    auto bare_edit = EditFile(bare_path, std::format("[{}#{}]\nSWAP 2.=2:\n+X\n}}", bare_path,
                                                     TagOfRawFile(ReadRaw(bare_path))));
    Check(bare_edit.has_value() && ReadRaw(bare_path) == "a\nX\n}\nc" &&
              bare_edit->warnings.size() == 1,
          "hashline.edit.bare_body_warning_passthrough");

    // 缺文件错误面。
    Check(!EditFile((fs::path(dir) / "nope.txt").string(), "[x#ABCDEF]\nDEL 1").has_value(),
          "hashline.edit.missing_file");

    // 清理临时目录（失败留痕，不静默）。
    std::error_code ec;
    fs::remove_all(dir, ec);
    Check(!ec, "hashline.cleanup");

    std::printf("%s (%d failures)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail);
    return g_fail == 0 ? 0 : 1;
}
