#include "completion_edit.h"

#include <QJsonArray>
#include <QJsonValue>
#include <algorithm>

#include "text_positions.h"

namespace quickidea {

namespace {

struct SnippetRender {
    QString out;
    int dollarZero = -1;
    int firstStop = -1;
};

int renderSnippetInto(const QString &snippet, int index, SnippetRender *result, bool nested) {
    const int size = static_cast<int>(snippet.size());
    while (index < size) {
        const QChar ch = snippet.at(index);
        const QChar next = index + 1 < size ? snippet.at(index + 1) : QChar();
        if (ch == QLatin1Char('\\') && index + 1 < size) {
            result->out.append(next);
            index += 2;
            continue;
        }
        if (ch == QLatin1Char('}') && nested) {
            ++index;
            return index;
        }
        if (ch == QLatin1Char('$') && next.isDigit()) {
            int number = 0;
            index += 1;
            while (index < size && snippet.at(index).isDigit()) {
                number = number * 10 + snippet.at(index).digitValue();
                ++index;
            }
            if (number == 0) {
                result->dollarZero = static_cast<int>(result->out.size());
            } else if (result->firstStop < 0) {
                result->firstStop = static_cast<int>(result->out.size());
            }
            continue;
        }
        if (ch == QLatin1Char('$') && next == QLatin1Char('{')) {
            index += 2;
            int number = 0;
            bool hasNumber = false;
            while (index < size && snippet.at(index).isDigit()) {
                number = number * 10 + snippet.at(index).digitValue();
                hasNumber = true;
                ++index;
            }
            while (index < size && (snippet.at(index).isLetterOrNumber() ||
                                    snippet.at(index) == QLatin1Char('_'))) {
                ++index;
            }
            if (index < size && snippet.at(index) == QLatin1Char(':')) {
                ++index;
                const int before = static_cast<int>(result->out.size());
                index = renderSnippetInto(snippet, index, result, true);
                if (hasNumber && number == 0) {
                    result->dollarZero = before;
                } else if (result->firstStop < 0) {
                    result->firstStop = static_cast<int>(result->out.size());
                }
            } else if (index < size && snippet.at(index) == QLatin1Char('|')) {
                ++index;
                while (index < size && snippet.at(index) != QLatin1Char('|') &&
                       snippet.at(index) != QLatin1Char(',')) {
                    result->out.append(snippet.at(index));
                    ++index;
                }
                while (index < size && snippet.at(index) != QLatin1Char('|')) {
                    ++index;
                }
                if (index < size) {
                    ++index;
                }
                if (index < size && snippet.at(index) == QLatin1Char('}')) {
                    ++index;
                }
                if (hasNumber && number == 0) {
                    result->dollarZero = static_cast<int>(result->out.size());
                } else if (result->firstStop < 0) {
                    result->firstStop = static_cast<int>(result->out.size());
                }
            } else {
                if (index < size && snippet.at(index) == QLatin1Char('}')) {
                    ++index;
                }
                if (hasNumber && number == 0) {
                    result->dollarZero = static_cast<int>(result->out.size());
                } else if (result->firstStop < 0) {
                    result->firstStop = static_cast<int>(result->out.size());
                }
            }
            continue;
        }
        result->out.append(ch);
        ++index;
    }
    return index;
}

[[nodiscard]] int positionFromJson(const QString &text, const QJsonObject &position) {
    return offsetForTextPosition(text, position.value(QStringLiteral("line")).toInt(),
                                 position.value(QStringLiteral("col")).toInt());
}

[[nodiscard]] bool rangeFromJson(const QString &text, const QJsonValue &value, int *from, int *to) {
    if (!value.isObject()) {
        return false;
    }
    const QJsonObject range = value.toObject();
    if (!range.value(QStringLiteral("start")).isObject() ||
        !range.value(QStringLiteral("end")).isObject()) {
        return false;
    }
    *from = positionFromJson(text, range.value(QStringLiteral("start")).toObject());
    *to = positionFromJson(text, range.value(QStringLiteral("end")).toObject());
    if (*to < *from) {
        std::swap(*from, *to);
    }
    return true;
}

}  // namespace

RenderedSnippet renderSnippet(const QString &snippet) {
    SnippetRender result;
    renderSnippetInto(snippet, 0, &result, false);
    RenderedSnippet rendered;
    rendered.text = result.out;
    if (result.dollarZero >= 0) {
        rendered.cursorOffset =
            std::clamp(result.dollarZero, 0, static_cast<int>(rendered.text.size()));
    } else if (result.firstStop >= 0) {
        rendered.cursorOffset =
            std::clamp(result.firstStop, 0, static_cast<int>(rendered.text.size()));
    } else {
        rendered.cursorOffset = static_cast<int>(rendered.text.size());
    }
    return rendered;
}

std::optional<CompletionApplication> buildCompletionApplication(const QString &text, int cursor,
                                                                const QJsonObject &item) {
    const int textSize = static_cast<int>(text.size());
    const int clampedCursor = std::clamp(cursor, 0, textSize);

    int primaryFrom = wordStartOffset(text, clampedCursor);
    int primaryTo = wordEndOffset(text, clampedCursor);
    if (!rangeFromJson(text, item.value(QStringLiteral("replaceRange")), &primaryFrom,
                       &primaryTo)) {
        primaryFrom = wordStartOffset(text, clampedCursor);
        primaryTo = wordEndOffset(text, clampedCursor);
    }

    QString insertText = item.value(QStringLiteral("insertText")).toString();
    if (insertText.isEmpty()) {
        insertText = item.value(QStringLiteral("label")).toString();
    }
    if (insertText.isEmpty()) {
        return std::nullopt;
    }
    int cursorInInsert = static_cast<int>(insertText.size());
    if (item.value(QStringLiteral("isSnippet")).toBool()) {
        const RenderedSnippet rendered = renderSnippet(insertText);
        insertText = rendered.text;
        cursorInInsert = rendered.cursorOffset;
    }

    QVector<TextEditChange> changes;
    changes.append(CompletionChange{primaryFrom, primaryTo, insertText});
    const QJsonArray additional = item.value(QStringLiteral("additionalEdits")).toArray();
    for (const auto &value : additional) {
        const QJsonObject edit = value.toObject();
        int from = 0;
        int to = 0;
        if (!rangeFromJson(text, edit.value(QStringLiteral("range")), &from, &to)) {
            continue;
        }
        const QString newText = edit.contains(QStringLiteral("new_text"))
                                    ? edit.value(QStringLiteral("new_text")).toString()
                                    : edit.value(QStringLiteral("newText")).toString();
        changes.append(CompletionChange{from, to, newText});
    }
    QVector<TextEditChange> filtered = normalizeTextEditChanges(std::move(changes));

    int finalCursor = primaryFrom + cursorInInsert;
    int newLength = textSize;
    for (const CompletionChange &change : filtered) {
        newLength += static_cast<int>(change.insert.size()) - (change.to - change.from);
        if (change.from == primaryFrom && change.to == primaryTo && change.insert == insertText) {
            continue;
        }
        if (change.to <= primaryFrom) {
            finalCursor += static_cast<int>(change.insert.size()) - (change.to - change.from);
        }
    }
    finalCursor = std::clamp(finalCursor, 0, newLength);
    CompletionApplication application;
    application.changes = std::move(filtered);
    application.cursor = finalCursor;
    return application;
}

}  // namespace quickidea
