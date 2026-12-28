// piano_wire_test：PianoWire op 应用器语义锁定（docs/piano-protocol.md §6）。
// 覆盖七类 op 的正语义（嵌套造路径 / 末尾拼接 / 重排 / 根替换）、严格错误面
// （坏 tag / 元数 / 载荷 / 越界 / 非双射置换）、JSON 解析（数字保持 double、
// 2^53 id 无精度损失）与一条真实视图流序列。纯控制台。
#include <QCoreApplication>
#include <QJsonDocument>
#include <QJsonObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "PianoWire.h"

namespace {

using steer::piano::PianoWireError;
using steer::piano::PianoWireFailure;

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

// 便捷 op 构造。
QVariantList opR(QVariant value) { return QVariantList{QStringLiteral("r"), std::move(value)}; }
QVariantList opS(const QVariantList &path, QVariant value) {
    return QVariantList{QStringLiteral("s"), path, std::move(value)};
}
QVariantList opD(const QVariantList &path) { return QVariantList{QStringLiteral("d"), path}; }
QVariantList opA(const QVariantList &path, QVariant delta) {
    return QVariantList{QStringLiteral("a"), path, std::move(delta)};
}
QVariantList opT(const QVariantList &path, double n) {
    return QVariantList{QStringLiteral("t"), path, n};
}
QVariantList opP(const QVariantList &path, int index, int removeCount, const QVariantList &values) {
    return QVariantList{QStringLiteral("p"), path, index, removeCount, values};
}
QVariantList opM(const QVariantList &path, const QVariantList &permutation) {
    return QVariantList{QStringLiteral("m"), path, permutation};
}

bool ok(const std::expected<void, PianoWireFailure> &result) { return result.has_value(); }

PianoWireError code(const std::expected<void, PianoWireFailure> &result) {
    return result.has_value() ? PianoWireError::BadOp : result.error().code;
}

bool hasKey(const QVariant &root, const QVariantList &path, const QString &key) {
    QVariant node = root;
    for (const QVariant &seg : path) {
        if (seg.typeId() == QMetaType::QString)
            node = node.toMap().value(seg.toString());
        else
            node = node.toList().value(seg.toInt());
    }
    return node.toMap().contains(key);
}

QVariant at(const QVariant &root, const QVariantList &path) {
    QVariant node = root;
    for (const QVariant &seg : path) {
        if (seg.typeId() == QMetaType::QString)
            node = node.toMap().value(seg.toString());
        else
            node = node.toList().value(seg.toInt());
    }
    return node;
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    Q_UNUSED(app)

    using P = QVariantList;  // 路径速记

    // ── JSON 解析 ────────────────────────────────────────────────
    {
        const auto parsed = steer::piano::parseJsonPayload(
            QByteArrayLiteral("{\"a\":1,\"b\":[\"x\",2.5],\"id\":9007199254740991}"));
        check(parsed.has_value(), "parse: object payload parses");
        if (parsed.has_value()) {
            check(parsed->toMap().value(QStringLiteral("a")).toDouble() == 1.0,
                  "parse: integers stay double");
            check(parsed->toMap().value(QStringLiteral("id")).toDouble() == 9007199254740991.0,
                  "parse: 2^53-1 id keeps precision");
            check(parsed->toMap().value(QStringLiteral("b")).toList().size() == 2,
                  "parse: nested list converts");
        }
        check(!steer::piano::parseJsonPayload(QByteArrayLiteral("{broken")).has_value(),
              "parse: broken JSON fails");
        check(!steer::piano::parseJsonPayload(QByteArrayLiteral("")).has_value(),
              "parse: empty payload fails");
    }

    // ── r：整体替换 ──────────────────────────────────────────────
    {
        QVariant root;
        check(ok(steer::piano::applyOp(&root, opR(QVariant(42)))), "r: replaces empty root");
        check(root.toInt() == 42, "r: root value written");
        check(ok(steer::piano::applyOp(&root, opR(QVariantMap{{QStringLiteral("x"), 1}}))),
              "r: replaces map root");
        check(root.toMap().contains(QStringLiteral("x")), "r: map root visible");
        check(code(steer::piano::applyOp(&root, QVariantList{QStringLiteral("r")})) ==
                  PianoWireError::BadArity,
              "r: arity 1 is an error");
        check(code(steer::piano::applyOp(
                  &root, QVariantList{QStringLiteral("r"), QVariant(1), QVariant(2)})) ==
                  PianoWireError::BadArity,
              "r: arity 3 is an error");
    }

    // ── s：赋值（造缺失对象；数组下标越界报错）────────────────────
    {
        QVariant root;
        check(
            ok(steer::piano::applyOp(&root, opS(P{QStringLiteral("docs"), QStringLiteral("pi.live"),
                                                  QStringLiteral("contextTokens")},
                                                123))),
            "s: creates missing intermediate objects");
        check(at(root, P{QStringLiteral("docs"), QStringLiteral("pi.live")}).toMap().size() == 1,
              "s: intermediates are empty maps");
        // 缺失数组不能凭空按下标造（下标只寻址已存在的数组）：先显式置空数组。
        check(ok(steer::piano::applyOp(&root, opS(P{QStringLiteral("list")}, QVariantList{}))),
              "s: explicit empty list placeholder");
        check(ok(steer::piano::applyOp(&root,
                                       opS(P{QStringLiteral("list"), 0}, QStringLiteral("x")))),
              "s: index == size appends");
        check(ok(steer::piano::applyOp(&root,
                                       opS(P{QStringLiteral("list"), 1}, QStringLiteral("y")))),
              "s: index == size appends again");
        check(code(steer::piano::applyOp(&root,
                                         opS(P{QStringLiteral("list"), 5}, QStringLiteral("z")))) ==
                  PianoWireError::IndexOutOfRange,
              "s: index beyond +1 is out of range");
        check(code(steer::piano::applyOp(
                  &root, opS(P{QStringLiteral("list"), 2, 0}, QStringLiteral("z")))) ==
                  PianoWireError::IndexOutOfRange,
              "s: intermediate missing index is out of range");
        check(code(steer::piano::applyOp(
                  &root, opS(P{QStringLiteral("docs"), QStringLiteral("pi.live"), 0}, 1))) ==
                  PianoWireError::BadPath,
              "s: map addressed by index is an error");
        check(code(steer::piano::applyOp(&root, opS(P{}, 1))) == PianoWireError::BadPath,
              "s: empty path is an error");
        check(code(steer::piano::applyOp(
                  &root, QVariantList{QStringLiteral("s"), QStringLiteral("x"), 1})) ==
                  PianoWireError::BadPayload,
              "s: path must be a list");
        check(at(root, P{QStringLiteral("list")}).toList().size() == 2, "s: tree stays consistent");
    }

    // ── d：删除（缺失键 no-op；越界报错）─────────────────────────
    {
        QVariant root = QVariantMap{
            {QStringLiteral("a"), 1},
            {QStringLiteral("m"),
             QVariantMap{{QStringLiteral("deep"), QVariantMap{{QStringLiteral("k"), 2}}}}},
            {QStringLiteral("list"), QVariantList{QStringLiteral("x"), QStringLiteral("y")}}};
        check(ok(steer::piano::applyOp(&root, opD(P{QStringLiteral("a")}))), "d: removes key");
        check(!hasKey(root, P{}, QStringLiteral("a")), "d: key gone");
        check(ok(steer::piano::applyOp(&root, opD(P{QStringLiteral("a")}))),
              "d: missing key is a no-op");
        check(ok(steer::piano::applyOp(&root,
                                       opD(P{QStringLiteral("missing"), QStringLiteral("k")}))),
              "d: missing intermediate is a no-op");
        check(ok(steer::piano::applyOp(&root, opD(P{QStringLiteral("list"), 0}))),
              "d: removes array element");
        check(at(root, P{QStringLiteral("list")}).toList().size() == 1, "d: array shrinks");
        check(code(steer::piano::applyOp(&root, opD(P{QStringLiteral("list"), 3}))) ==
                  PianoWireError::IndexOutOfRange,
              "d: out-of-range index is an error");
        check(code(steer::piano::applyOp(&root, opD(P{}))) == PianoWireError::BadPath,
              "d: empty path is an error");
    }

    // ── a：字符串追加 ────────────────────────────────────────────
    {
        QVariant root = QVariantMap{{QStringLiteral("s"), QStringLiteral("hello")}};
        check(
            ok(steer::piano::applyOp(&root, opA(P{QStringLiteral("s")}, QStringLiteral(" world")))),
            "a: appends to existing string");
        check(at(root, P{QStringLiteral("s")}).toString() == QLatin1String("hello world"),
              "a: result concatenated");
        check(ok(steer::piano::applyOp(&root, opA(P{QStringLiteral("t")}, QStringLiteral("new")))),
              "a: missing target treated as empty");
        check(at(root, P{QStringLiteral("t")}).toString() == QLatin1String("new"),
              "a: missing target becomes the delta");
        check(code(steer::piano::applyOp(&root, opA(P{QStringLiteral("s")}, 3))) ==
                  PianoWireError::BadPayload,
              "a: non-string delta is an error");
        check(code(steer::piano::applyOp(
                  &root, opA(P{QStringLiteral("s"), QStringLiteral("k")}, QStringLiteral("v")))) ==
                  PianoWireError::BadPath,
              "a: scalar intermediate is an error");
    }

    // ── t：双模（chord 截断 / 数值累加）──────────────────────────
    {
        QVariant root = QVariantMap{{QStringLiteral("text"), QStringLiteral("abcdef")},
                                    {QStringLiteral("tokens"), 100.0},
                                    {QStringLiteral("map"), QVariantMap{{QStringLiteral("k"), 1}}}};
        check(ok(steer::piano::applyOp(&root, opT(P{QStringLiteral("text")}, 2))),
              "t: string truncate applies");
        check(at(root, P{QStringLiteral("text")}).toString() == QLatin1String("cdef"),
              "t: prefix dropped (chord semantics)");
        check(ok(steer::piano::applyOp(&root, opT(P{QStringLiteral("tokens")}, 7))),
              "t: numeric accumulate applies");
        check(at(root, P{QStringLiteral("tokens")}).toDouble() == 107.0,
              "t: number added (protocol semantics)");
        check(ok(steer::piano::applyOp(&root, opT(P{QStringLiteral("fresh")}, 5))),
              "t: missing target accumulates from 0");
        check(at(root, P{QStringLiteral("fresh")}).toDouble() == 5.0, "t: missing target set to n");
        check(code(steer::piano::applyOp(&root, opT(P{QStringLiteral("tokens")}, -1))) ==
                  PianoWireError::BadPayload,
              "t: negative n is an error");
        check(code(steer::piano::applyOp(&root, opT(P{QStringLiteral("text")}, 1.5))) ==
                  PianoWireError::BadPayload,
              "t: fractional n is an error");
        check(code(steer::piano::applyOp(&root, opT(P{QStringLiteral("map")}, 1))) ==
                  PianoWireError::BadPath,
              "t: on a map is an error");
    }

    // ── p：数组拼接 ──────────────────────────────────────────────
    {
        QVariant root = QVariantMap{{QStringLiteral("xs"), QVariantList{1, 2, 3, 4}}};
        check(ok(steer::piano::applyOp(
                  &root, opP(P{QStringLiteral("xs")}, 1, 2,
                             QVariantList{QStringLiteral("a"), QStringLiteral("b")}))),
              "p: middle splice applies");
        check(at(root, P{QStringLiteral("xs")}).toList().size() == 4 &&
                  at(root, P{QStringLiteral("xs")}).toList().at(1).toString() == QLatin1String("a"),
              "p: remove+insert replaces the block");
        check(ok(steer::piano::applyOp(
                  &root, opP(P{QStringLiteral("xs")}, 4, 0, QVariantList{QStringLiteral("end")}))),
              "p: index == length appends");
        check(at(root, P{QStringLiteral("xs")}).toList().last().toString() == QLatin1String("end"),
              "p: appended value lands at the end");
        check(ok(steer::piano::applyOp(&root, opP(P{QStringLiteral("xs")}, 2, 99, QVariantList{}))),
              "p: oversized removeCount clamps");
        check(at(root, P{QStringLiteral("xs")}).toList().size() == 2,
              "p: clamp removes to the end");
        check(code(steer::piano::applyOp(&root,
                                         opP(P{QStringLiteral("xs")}, 9, 0, QVariantList{}))) ==
                  PianoWireError::IndexOutOfRange,
              "p: index beyond length is out of range");
        check(code(steer::piano::applyOp(&root, opP(P{QStringLiteral("xs")}, -1, 0,
                                                    QVariantList{}))) == PianoWireError::BadPayload,
              "p: negative index is an error");
        check(code(steer::piano::applyOp(
                  &root, QVariantList{QStringLiteral("p"), P{QStringLiteral("xs")}, 0, 0,
                                      QStringLiteral("v")})) == PianoWireError::BadPayload,
              "p: values must be a list");
        check(code(steer::piano::applyOp(&root, opP(P{QStringLiteral("n")}, 0, 0,
                                                    QVariantList{}))) == PianoWireError::BadPath,
              "p: target must be a list");
    }

    // ── m：数组重排 ──────────────────────────────────────────────
    {
        QVariant root = QVariantMap{{QStringLiteral("xs"), QVariantList{"a", "b", "c"}}};
        check(ok(steer::piano::applyOp(&root, opM(P{QStringLiteral("xs")}, QVariantList{2, 0, 1}))),
              "m: permutation applies");
        const QVariantList reordered = at(root, P{QStringLiteral("xs")}).toList();
        check(reordered.at(0).toString() == QLatin1String("c") &&
                  reordered.at(1).toString() == QLatin1String("a") &&
                  reordered.at(2).toString() == QLatin1String("b"),
              "m: new[i] = old[permutation[i]]");
        check(
            code(steer::piano::applyOp(&root, opM(P{QStringLiteral("xs")}, QVariantList{0, 1}))) ==
                PianoWireError::BadPermutation,
            "m: wrong permutation length is an error");
        check(code(steer::piano::applyOp(&root,
                                         opM(P{QStringLiteral("xs")}, QVariantList{0, 0, 2}))) ==
                  PianoWireError::BadPermutation,
              "m: duplicate permutation entry is an error");
        check(code(steer::piano::applyOp(&root,
                                         opM(P{QStringLiteral("xs")}, QVariantList{0, 1, 5}))) ==
                  PianoWireError::BadPermutation,
              "m: out-of-range permutation entry is an error");
        QVariant rootList = QVariantList{QStringLiteral("x"), QStringLiteral("y")};
        check(ok(steer::piano::applyOp(&rootList, QVariantList{QStringLiteral("m"), QVariantList{},
                                                               QVariantList{1, 0}})),
              "m: root-level array reorders via empty path");
        const QVariantList rootReordered = rootList.toList();
        check(rootReordered.at(0).toString() == QLatin1String("y") &&
                  rootReordered.at(1).toString() == QLatin1String("x"),
              "m: root-level reorder result");
        check(code(steer::piano::applyOp(&root, opM(P{QStringLiteral("n")}, QVariantList{}))) ==
                  PianoWireError::BadPath,
              "m: target must be a list");
    }

    // ── 坏 tag / 元数 / 短路 ─────────────────────────────────────
    {
        QVariant root = QVariantMap{{QStringLiteral("a"), 1}};
        check(code(steer::piano::applyOp(&root, QVariantList{})) == PianoWireError::BadOp,
              "strict: empty op is an error");
        check(code(steer::piano::applyOp(&root, QVariantList{42})) == PianoWireError::BadOp,
              "strict: non-string tag is an error");
        check(code(steer::piano::applyOp(&root, QVariantList{QStringLiteral("x"), 1})) ==
                  PianoWireError::BadTag,
              "strict: unknown tag is an error");
        check(code(steer::piano::applyOp(&root, QVariantList{QStringLiteral("ab"), 1})) ==
                  PianoWireError::BadTag,
              "strict: multi-char tag is an error");
        check(code(steer::piano::applyOp(&root, QVariantList{QStringLiteral("s"), P{}})) ==
                  PianoWireError::BadArity,
              "strict: wrong arity is an error");
        check(code(steer::piano::applyOp(nullptr, opR(QVariant(1)))) == PianoWireError::BadOp,
              "strict: null root is an error");
        QVariant other = QVariantMap{{QStringLiteral("a"), 1}};
        const auto shortCircuit = steer::piano::applyOps(
            &other,
            QVariantList{opS(P{QStringLiteral("b")}, 2), QVariantList{QStringLiteral("x"), 1}});
        check(code(shortCircuit) == PianoWireError::BadTag, "applyOps: stops at the first error");
        check(hasKey(other, P{}, QStringLiteral("b")), "applyOps: prefix of batch stays applied");
    }

    // ── 真实视图流：value → 流式 a → entries 拼接 → 窗口裁剪 → r ──
    {
        const auto base = steer::piano::parseJsonPayload(R"json({
            "conversation": {"id": 9007199254740991, "title": "t"},
            "entries": [
                {"id": 1, "kind": "pi.user", "model": [{"role": "user", "content": "hi"}]},
                {"id": 2, "kind": "pi.assistant", "model": [{"role": "assistant", "content": [], "stopReason": "pending"}]},
                {"id": 3, "kind": "pi.assistant", "model": [{"role": "assistant", "content": [{"type": "text", "text": ""}], "stopReason": "pending"}]}
            ],
            "docs": {"pi.live": {"generation": {"attempt": 1, "message": {"role": "assistant", "content": [{"type": "text", "text": ""}]}}}}
        })json");
        check(base.has_value(), "flow: base value parses");
        QVariant root = base.has_value() ? *base : QVariant();

        const P textPath{QStringLiteral("docs"),       QStringLiteral("pi.live"),
                         QStringLiteral("generation"), QStringLiteral("message"),
                         QStringLiteral("content"),    0,
                         QStringLiteral("text")};
        check(ok(steer::piano::applyOps(&root,
                                        QVariantList{opA(textPath, QStringLiteral("Hel")),
                                                     opA(textPath, QStringLiteral("lo")),
                                                     opA(textPath, QStringLiteral(" world"))})),
              "flow: streaming appends apply");
        check(at(root, textPath).toString() == QLatin1String("Hello world"),
              "flow: streamed text accumulates");
        const P tokensPath{QStringLiteral("docs"), QStringLiteral("pi.usage"),
                           QStringLiteral("tokens")};
        check(
            ok(steer::piano::applyOp(
                &root, opS(P{QStringLiteral("docs"), QStringLiteral("pi.usage")}, QVariantMap{}))),
            "flow: pi.usage doc created");
        check(ok(steer::piano::applyOps(&root,
                                        QVariantList{opT(tokensPath, 12), opT(tokensPath, 30)})),
              "flow: usage accumulates across ops");
        check(at(root, tokensPath).toDouble() == 42.0, "flow: usage total correct");

        const QVariantMap newEntry{
            {QStringLiteral("id"), 4},
            {QStringLiteral("kind"), QStringLiteral("pi.tool-result")},
            {QStringLiteral("model"),
             QVariantList{QVariantMap{
                 {QStringLiteral("role"), QStringLiteral("toolResult")},
                 {QStringLiteral("toolCallId"), QStringLiteral("call-1")},
                 {QStringLiteral("toolName"), QStringLiteral("bash")},
                 {QStringLiteral("content"),
                  QVariantList{QVariantMap{{QStringLiteral("type"), QStringLiteral("text")},
                                           {QStringLiteral("text"), QStringLiteral("ok")}}}},
                 {QStringLiteral("isError"), false}}}}};
        check(ok(steer::piano::applyOp(
                  &root, opP(P{QStringLiteral("entries")}, 3, 0, QVariantList{newEntry}))),
              "flow: entries splice appends a record");
        check(at(root, P{QStringLiteral("entries")}).toList().size() == 4, "flow: entry appended");

        check(ok(steer::piano::applyOp(&root,
                                       opP(P{QStringLiteral("entries")}, 0, 1, QVariantList{}))),
              "flow: window splice drops the oldest entry");
        check(at(root, P{QStringLiteral("entries")}).toList().size() == 3 &&
                  at(root, P{QStringLiteral("entries")})
                          .toList()
                          .first()
                          .toMap()
                          .value(QStringLiteral("id"))
                          .toDouble() == 2.0,
              "flow: oldest entry gone, window advanced");

        const QVariantMap replaced{
            {QStringLiteral("entries"), QVariantList{}},
            {QStringLiteral("docs"), QVariantMap{{QStringLiteral("pi.live"), QVariantMap{}}}}};
        check(ok(steer::piano::applyOp(&root, opR(replaced))), "flow: root replacement applies");
        check(at(root, P{QStringLiteral("entries")}).toList().isEmpty() &&
                  at(root, P{QStringLiteral("docs"), QStringLiteral("pi.live")}).toMap().isEmpty(),
              "flow: replacement value in place");
    }

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
