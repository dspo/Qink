#include "quickidea_qml_mocks.h"

#include "boundary/qt_ownership.h"
#include "markdown_document.h"

namespace steer::test {

MockHoverController::MockHoverController(QObject *parent) : QObject(parent) {}

void MockHoverController::setHoverVisible(bool visible) {
    if (m_hoverVisible == visible) return;
    m_hoverVisible = visible;
    emit hoverChanged();
}

void MockHoverController::setHoverText(const QString &text) {
    if (m_hoverText == text) return;
    m_hoverText = text;
    emit hoverChanged();
}

void MockHoverController::setSignatureVisible(bool visible) {
    if (m_signatureVisible == visible) return;
    m_signatureVisible = visible;
    emit signatureChanged();
}

void MockHoverController::setSignatureHtml(const QString &html) {
    if (m_signatureHtml == html) return;
    m_signatureHtml = html;
    emit signatureChanged();
}

void MockHoverController::setSignatureDocumentation(const QString &text) {
    if (m_signatureDocumentation == text) return;
    m_signatureDocumentation = text;
    emit signatureChanged();
}

MockQuickIdeaController::MockQuickIdeaController(QObject *parent)
    : QObject(parent),
      m_hover(steer::boundary::qt::createQt<MockHoverController>(this)),
      m_markdown(steer::boundary::qt::createQt<quickidea::MarkdownDocument>(this)) {}

void MockQuickIdeaController::loadMarkdown(const QString &text) {
    m_markdown->setSource(text, QString());
}

void registerQuickIdeaQmlMockTypes() {
    qmlRegisterType<MockQuickIdeaController>("Steer", 1, 0, "QuickIdeaController");
    qmlRegisterType<MockHoverController>("Steer", 1, 0, "HoverController");
    qmlRegisterUncreatableType<quickidea::MarkdownDocument>(
        "Steer", 1, 0, "MarkdownDocument", "MarkdownDocument 由 QuickIdeaController 持有");
}

}  // namespace steer::test
