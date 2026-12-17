// M1 内核：Text 持久化 rope（按行组织的持久化平衡树）。
//
// 算法移植自 CodeMirror 6 @codemirror/state 的 Text/TextLeaf/TextNode/TextIterator
// （MIT，作者 Marijn Haverbeke）。出处与许可见 src/core/NOTICE。
//
// 坐标口径为 UTF-16 code unit（对齐 QString / CM6）。行之间隐式一个换行，
// 不存储 '\n' 字符；每个节点缓存 length（含行间换行）与 lines（>= 1）。
// 空文档 = 1 行 ""，length 0，lines 1。
//
// 不可变值类型：replace/slice/append 返回新 Text，旧 Text 不变；内部
// std::shared_ptr<const Node> 结构共享，无变化时复用原 root。越界一律 clip 不崩。
#pragma once

#include <QString>
#include <QStringList>
#include <QVector>

#include <memory>

namespace quickmirror {

// 一行的描述。to 不含尾部换行；number 1-based。
struct Line
{
    int from = 0;
    int to = 0;
    int number = 0;
    QString text;
};

// 迭代方向（CM6 iter(dir) 的 dir）。
enum class Direction
{
    Forward = 1,
    Backward = -1,
};

class TextIterator;

class Text
{
public:
    Text();
    Text(const Text& other);
    Text(Text&& other) noexcept;
    Text& operator=(const Text& other);
    Text& operator=(Text&& other) noexcept;
    ~Text();

    // 空文档（1 行 ""）。
    [[nodiscard]] static Text empty();
    // 由行数组构造（行内不应含换行符；空数组按空文档处理）。
    [[nodiscard]] static Text of(const QStringList& lines);
    // 按 \r\n | \r | \n 规范化拆行后构造。
    [[nodiscard]] static Text fromString(const QString& text);

    [[nodiscard]] int length() const;
    [[nodiscard]] int lines() const;
    // 树深度（叶子为 1）：用于验证平衡，不退化。
    [[nodiscard]] int depth() const;

    // 按位置取行（pos 夹取到 [0, length]；'\n' 归属前一行，pos==length 归末行）。
    [[nodiscard]] Line lineAt(int pos) const;
    // 按 1-based 行号取行（n 夹取到 [1, lines]）。
    [[nodiscard]] Line line(int n) const;

    // 用 insert 替换 [from, to)，返回新 Text（越界 clip）。
    [[nodiscard]] Text replace(int from, int to, const Text& insert) const;
    // 取 [from, to) 子文本（越界 clip；整段时复用原 root）。
    [[nodiscard]] Text slice(int from, int to) const;
    // 取 [from, to) 的字符串，行之间用 lineSep 连接（越界 clip）。
    [[nodiscard]] QString sliceString(int from, int to,
                                      const QString& lineSep = QStringLiteral("\n")) const;
    [[nodiscard]] Text append(const Text& other) const;
    // 相等比较：先比 length/lines，再跳过共享前后缀子树，最后逐段比。
    [[nodiscard]] bool eq(const Text& other) const;
    [[nodiscard]] QString toString() const;
    [[nodiscard]] QStringList toLines() const;

    // 迭代器：行字符串与换行（"\n"）交替，照 CM6 TextIterator 语义。
    [[nodiscard]] TextIterator iter(Direction dir = Direction::Forward) const;
    // 迭代 [from, to)；from > to 时反向。
    [[nodiscard]] TextIterator iterRange(int from, int to) const;
    // 迭代行（不含换行，空行产出 ""）。from/to 为 1-based 行号，to 为开区间；
    // to < 0 表示直到末行（lines + 1）。
    [[nodiscard]] TextIterator iterLines(int from = 1, int to = -1) const;

private:
    struct Node;
    struct Leaf;
    struct Branch;
    friend class TextIterator;

    explicit Text(std::shared_ptr<const Node> root);

    static const std::shared_ptr<const Node>& emptyRoot();
    static std::shared_ptr<const Node> generalReplace(const std::shared_ptr<const Node>& self,
                                                      int from, int to, const Text& insert);
    static std::shared_ptr<const Node> replaceImpl(const std::shared_ptr<const Node>& self,
                                                   int from, int to, const Text& insert);

    std::shared_ptr<const Node> m_root;
};

// 有状态游标。next() 推进；value()/lineBreak()/done() 读取当前段。
// 三种模式（Raw / Range / Lines）组合，照 CM6 RawTextCursor / PartialTextCursor /
// LineCursor 语义。skip 语义同 CM6：正数向前跳过若干 UTF-16 单元，负数反向。
class TextIterator
{
public:
    TextIterator();

    void next(int skip = 0);
    [[nodiscard]] bool done() const { return m_done; }
    [[nodiscard]] bool lineBreak() const { return m_lineBreak; }
    [[nodiscard]] QString value() const { return m_value; }

private:
    friend class Text;

    struct Frame
    {
        const Text::Node* node = nullptr;
        int offset = 0; // CM6 offsetValue 编码：index<<1 | breakFlag
    };

    void rawNextInner(int skip, int dir);
    void rawNext(int skip);
    void rangeNext(int skip);
    void linesNext(int skip);

    std::shared_ptr<const Text::Node> m_root; // 钉住整棵树，保证裸指针有效
    QVector<Frame> m_frames;
    int m_dir = 1;

    // raw 游标面
    bool m_rawDone = false;
    bool m_rawBreak = false;
    QString m_rawValue;

    // range 模式
    bool m_hasRange = false;
    int m_pos = 0;
    int m_from = 0;
    int m_to = 0;

    // lines 模式（始终包在 range 之上）
    bool m_isLines = false;
    bool m_afterBreak = true;

    // 公开面
    bool m_done = true;
    bool m_lineBreak = false;
    QString m_value;
};

} // namespace quickmirror