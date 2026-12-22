// 工作台控制器（MVS QI-004）：项目打开/信任、文件树、标签页、EditorView 宿主、
// 文档版本同步（本地编辑 → doc_edit；DocPatched → applyChanges / 快照重同步）、
// 保存/全部保存、状态栏信息、最近项目。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>
#include <quickmirror/core/changeset.h>
#include <quickmirror/view/editor_view.h>

#include <QHash>
#include <QJsonArray>
#include <QJsonObject>
#include <QJsonValue>
#include <QList>
#include <QObject>
#include <QPointer>
#include <QQuickItem>
#include <QSet>
#include <QString>
#include <QStringList>
#include <QTimer>
#include <QVariantList>
#include <QVariantMap>
#include <QVector>
#include <functional>
#include <optional>

#include "QuickIdeaEditorLayout.h"
#include "completion_controller.h"
#include "document_context.h"
#include "editor_assist_controller.h"
#include "file_tree_model.h"
#include "git_controller.h"
#include "hover_controller.h"
#include "markdown_document.h"
#include "navigation_controller.h"
#include "search_results_model.h"

class QQuickItem;
class QQuickWindow;

namespace steer::host {
class SettingsStore;
}

namespace quickidea {

class IdeWindowSession;
class VcsClient;
class InsightController;

class QuickIdeaController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(quickidea::IdeWindowSession *client READ client CONSTANT)
    Q_PROPERTY(QString serverState READ serverState NOTIFY serverStateChanged)
    Q_PROPERTY(bool serverReady READ serverReady NOTIFY serverStateChanged)
    Q_PROPERTY(QString errorMessage READ errorMessage NOTIFY errorMessageChanged)
    Q_PROPERTY(QString projectName READ projectName NOTIFY projectChanged)
    Q_PROPERTY(QString projectRoot READ projectRoot NOTIFY projectChanged)
    Q_PROPERTY(bool projectOpen READ projectOpen NOTIFY projectChanged)
    Q_PROPERTY(quickidea::FileTreeModel *fileTree READ fileTree CONSTANT)
    Q_PROPERTY(QVariantList openDocuments READ openDocuments NOTIFY openDocumentsChanged)
    Q_PROPERTY(int activeIndex READ activeIndex NOTIFY activeIndexChanged)
    Q_PROPERTY(QString activePath READ activePath NOTIFY activeDocumentChanged)
    Q_PROPERTY(QString activeName READ activeName NOTIFY activeDocumentChanged)
    Q_PROPERTY(QString activeLanguage READ activeLanguage NOTIFY activeDocumentChanged)
    Q_PROPERTY(bool activeDirty READ activeDirty NOTIFY activeDocumentChanged)
    Q_PROPERTY(QString cursorText READ cursorText NOTIFY cursorTextChanged)
    Q_PROPERTY(QVariantList recentProjects READ recentProjects NOTIFY recentProjectsChanged)
    Q_PROPERTY(bool indexing READ indexing NOTIFY indexingChanged)
    Q_PROPERTY(bool indexActive READ indexActive NOTIFY indexStatusChanged)
    Q_PROPERTY(int indexFiles READ indexFiles NOTIFY indexStatusChanged)
    Q_PROPERTY(int indexSymbols READ indexSymbols NOTIFY indexStatusChanged)
    Q_PROPERTY(QVariantList lspServers READ lspServers NOTIFY lspServersChanged)
    Q_PROPERTY(QString lspStatusSummary READ lspStatusSummary NOTIFY lspServersChanged)
    Q_PROPERTY(QString lspStatusTone READ lspStatusTone NOTIFY lspServersChanged)
    Q_PROPERTY(
        bool searchEverywhereVisible READ searchEverywhereVisible NOTIFY searchEverywhereChanged)
    Q_PROPERTY(QString searchEverywhereTab READ searchEverywhereTab NOTIFY searchEverywhereChanged)
    Q_PROPERTY(
        QString searchEverywhereQuery READ searchEverywhereQuery NOTIFY searchEverywhereChanged)
    Q_PROPERTY(
        QString searchEverywhereStatus READ searchEverywhereStatus NOTIFY searchEverywhereChanged)
    Q_PROPERTY(QVariantList searchEverywhereResults READ searchEverywhereResults NOTIFY
                   searchEverywhereChanged)
    Q_PROPERTY(bool renameInPlaceActive READ renameInPlaceActive NOTIFY renameChanged)
    Q_PROPERTY(int renameFrom READ renameFrom NOTIFY renameChanged)
    Q_PROPERTY(int renameTo READ renameTo NOTIFY renameChanged)
    Q_PROPERTY(QString renameHintText READ renameHintText NOTIFY renameChanged)
    Q_PROPERTY(bool renameDialogVisible READ renameDialogVisible NOTIFY renameChanged)
    Q_PROPERTY(QString renameDialogTitle READ renameDialogTitle NOTIFY renameChanged)
    Q_PROPERTY(QString renameDialogInitial READ renameDialogInitial NOTIFY renameChanged)
    Q_PROPERTY(QString renameDialogNote READ renameDialogNote NOTIFY renameChanged)
    Q_PROPERTY(QStringList renameSuggestions READ renameSuggestions NOTIFY renameChanged)
    Q_PROPERTY(QString renameDialogText READ renameDialogText WRITE setRenameDialogText NOTIFY
                   renameChanged)
    Q_PROPERTY(bool renameSearchComments READ renameSearchComments WRITE setRenameSearchComments
                   NOTIFY renameChanged)
    Q_PROPERTY(QString renameScope READ renameScope WRITE setRenameScope NOTIFY renameChanged)
    Q_PROPERTY(bool renamePreviewVisible READ renamePreviewVisible NOTIFY renameChanged)
    Q_PROPERTY(QString renamePreviewTitle READ renamePreviewTitle NOTIFY renameChanged)
    Q_PROPERTY(QString renamePreviewSummary READ renamePreviewSummary NOTIFY renameChanged)
    Q_PROPERTY(
        QString renamePreviewConfirmLabel READ renamePreviewConfirmLabel NOTIFY renameChanged)
    Q_PROPERTY(QVariantList renamePreviewWarnings READ renamePreviewWarnings NOTIFY renameChanged)
    Q_PROPERTY(QVariantList renamePreviewEntries READ renamePreviewEntries NOTIFY renameChanged)
    Q_PROPERTY(
        bool renameFileDialogVisible READ renameFileDialogVisible NOTIFY renameFileDialogChanged)
    Q_PROPERTY(
        QString renameFileDialogPath READ renameFileDialogPath NOTIFY renameFileDialogChanged)
    Q_PROPERTY(QString renameFileDialogCurrentName READ renameFileDialogCurrentName NOTIFY
                   renameFileDialogChanged)
    Q_PROPERTY(bool renameFileDialogIsDir READ renameFileDialogIsDir NOTIFY renameFileDialogChanged)
    Q_PROPERTY(QString renameFileDialogName READ renameFileDialogName WRITE setRenameFileDialogName
                   NOTIFY renameFileDialogChanged)
    Q_PROPERTY(
        QString renameFileDialogError READ renameFileDialogError NOTIFY renameFileDialogChanged)
    Q_PROPERTY(bool renameFileSearchReferences READ renameFileSearchReferences WRITE
                   setRenameFileSearchReferences NOTIFY renameFileDialogChanged)
    Q_PROPERTY(bool renameFileSearchText READ renameFileSearchText WRITE setRenameFileSearchText
                   NOTIFY renameFileDialogChanged)
    Q_PROPERTY(bool renameFileBusy READ renameFileBusy NOTIFY renameFileDialogChanged)
    Q_PROPERTY(quickidea::SearchResultsModel *searchResults READ searchResults CONSTANT)
    Q_PROPERTY(quickidea::InsightController *insight READ insight CONSTANT)
    Q_PROPERTY(quickidea::CompletionController *completion READ completion CONSTANT)
    Q_PROPERTY(quickidea::HoverController *hover READ hover CONSTANT)
    Q_PROPERTY(quickidea::NavigationController *navigation READ navigation CONSTANT)
    Q_PROPERTY(quickidea::EditorAssistController *assist READ assist CONSTANT)
    Q_PROPERTY(quickidea::GitController *git READ git CONSTANT)
    Q_PROPERTY(quickidea::MarkdownDocument *markdown READ markdown CONSTANT)
    Q_PROPERTY(QVariantList shortcuts READ shortcuts NOTIFY shortcutsChanged)
    Q_PROPERTY(bool searching READ searching NOTIFY searchingChanged)
    Q_PROPERTY(QString searchSummary READ searchSummary NOTIFY searchSummaryChanged)
    Q_PROPERTY(bool conflictActive READ conflictActive NOTIFY conflictChanged)
    Q_PROPERTY(QString conflictMessage READ conflictMessage NOTIFY conflictChanged)
    Q_PROPERTY(QString themeName READ themeName WRITE setThemeName NOTIFY settingsChanged)
    Q_PROPERTY(
        int editorFontSize READ editorFontSize WRITE setEditorFontSize NOTIFY settingsChanged)
    Q_PROPERTY(qreal editorLineHeight READ editorLineHeight WRITE setEditorLineHeight NOTIFY
                   settingsChanged)
    Q_PROPERTY(bool gutterVisible READ gutterVisible WRITE setGutterVisible NOTIFY settingsChanged)
    Q_PROPERTY(
        bool gitAutoRefresh READ gitAutoRefresh WRITE setGitAutoRefresh NOTIFY settingsChanged)
    Q_PROPERTY(bool gitStashIncludeUntracked READ gitStashIncludeUntracked WRITE
                   setGitStashIncludeUntracked NOTIFY settingsChanged)
    Q_PROPERTY(bool searchDefaultCaseSensitive READ searchDefaultCaseSensitive WRITE
                   setSearchDefaultCaseSensitive NOTIFY settingsChanged)
    Q_PROPERTY(bool searchDefaultRegex READ searchDefaultRegex WRITE setSearchDefaultRegex NOTIFY
                   settingsChanged)
    Q_PROPERTY(bool searchDefaultWholeWord READ searchDefaultWholeWord WRITE
                   setSearchDefaultWholeWord NOTIFY settingsChanged)

    Q_PROPERTY(QuickIdeaEditorLayout *layout READ layout CONSTANT)
    Q_PROPERTY(QQuickItem *activeEditor READ activeEditor NOTIFY activeEditorChanged)
    Q_PROPERTY(QString activePaneId READ activePaneId NOTIFY activeEditorChanged)
    Q_PROPERTY(QString sheetId READ sheetId NOTIFY sheetIdChanged)
    Q_PROPERTY(QString titleHint READ titleHint NOTIFY titleHintChanged)
    Q_PROPERTY(QString repoRoot READ repoRoot NOTIFY projectChanged)
    Q_PROPERTY(QString worktreeName READ worktreeName NOTIFY projectChanged)
    Q_PROPERTY(QVariantList worktrees READ worktrees NOTIFY worktreesChanged)
    Q_PROPERTY(bool worktreesLoading READ worktreesLoading NOTIFY worktreesChanged)
    Q_PROPERTY(QString searchScopeKind READ searchScopeKind NOTIFY searchScopeChanged)
    Q_PROPERTY(QString searchScopePath READ searchScopePath NOTIFY searchScopeChanged)
    Q_PROPERTY(QVariantList searchScopePaths READ searchScopePaths NOTIFY searchScopeChanged)
    Q_PROPERTY(QString searchScopeLabel READ searchScopeLabel NOTIFY searchScopeChanged)
    Q_PROPERTY(int gitStatusRevision READ gitStatusRevision NOTIFY gitStatusChanged)
    Q_PROPERTY(int explorerWidth READ explorerWidth WRITE setExplorerWidth NOTIFY uiStateChanged)
    Q_PROPERTY(bool explorerCollapsed READ explorerCollapsed WRITE setExplorerCollapsed NOTIFY
                   uiStateChanged)
    Q_PROPERTY(QString panelMode READ panelMode WRITE setPanelMode NOTIFY uiStateChanged)
    Q_PROPERTY(int panelWidth READ panelWidth WRITE setPanelWidth NOTIFY uiStateChanged)
    Q_PROPERTY(bool findVisible READ findVisible NOTIFY findChanged)
    Q_PROPERTY(QString findPaneId READ findPaneId NOTIFY findChanged)
    Q_PROPERTY(bool findReplaceMode READ findReplaceMode NOTIFY findChanged)
    Q_PROPERTY(QString findQuery READ findQuery NOTIFY findChanged)
    Q_PROPERTY(QString findReplacement READ findReplacement NOTIFY findChanged)
    Q_PROPERTY(bool findCaseSensitive READ findCaseSensitive NOTIFY findChanged)
    Q_PROPERTY(bool findRegex READ findRegex NOTIFY findChanged)
    Q_PROPERTY(bool findWholeWord READ findWholeWord NOTIFY findChanged)
    Q_PROPERTY(int findMatchCount READ findMatchCount NOTIFY findChanged)
    Q_PROPERTY(int findCurrentMatch READ findCurrentMatch NOTIFY findChanged)
    Q_PROPERTY(int findFocusToken READ findFocusToken NOTIFY findChanged)
    Q_PROPERTY(bool markdownPreviewVisible READ markdownPreviewVisible WRITE
                   setMarkdownPreviewVisible NOTIFY markdownPreviewVisibleChanged)
    Q_PROPERTY(QString saveErrorText READ saveErrorText NOTIFY saveErrorChanged)
    Q_PROPERTY(bool inlayHintsEnabled READ inlayHintsEnabled WRITE setInlayHintsEnabled NOTIFY
                   settingsChanged)

public:
    explicit QuickIdeaController(QObject *parent = nullptr);
    QuickIdeaController(IdeServerHost *host, const QString &windowId, QObject *parent = nullptr);
    ~QuickIdeaController() override;

    [[nodiscard]] QuickIdeaEditorLayout *layout() const { return m_layout; }
    [[nodiscard]] QQuickItem *activeEditor() const;
    [[nodiscard]] QString activePaneId() const;
    [[nodiscard]] QString sheetId() const { return m_sheetId; }
    [[nodiscard]] QString titleHint() const { return m_titleHint; }
    [[nodiscard]] QString repoRoot() const { return m_repoRoot; }
    [[nodiscard]] QString worktreeName() const { return m_worktreeName; }
    [[nodiscard]] QVariantList worktrees() const { return m_worktrees; }
    [[nodiscard]] bool worktreesLoading() const { return m_worktreesLoading; }
    [[nodiscard]] QString searchScopeKind() const { return m_searchScopeKind; }
    [[nodiscard]] QString searchScopePath() const { return m_searchScopePath; }
    [[nodiscard]] QVariantList searchScopePaths() const { return m_searchScopePaths; }
    [[nodiscard]] QString searchScopeLabel() const { return m_searchScopeLabel; }
    [[nodiscard]] int explorerWidth() const { return m_explorerWidth; }
    void setExplorerWidth(int width);
    [[nodiscard]] bool explorerCollapsed() const { return m_explorerCollapsed; }
    void setExplorerCollapsed(bool collapsed);
    [[nodiscard]] QString panelMode() const { return m_panelMode; }
    void setPanelMode(const QString &mode);
    [[nodiscard]] int panelWidth() const { return m_panelWidth; }
    void setPanelWidth(int width);
    [[nodiscard]] bool findVisible() const { return m_findVisible; }
    [[nodiscard]] QString findPaneId() const { return m_findPaneId; }
    [[nodiscard]] bool findReplaceMode() const { return m_findReplaceMode; }
    [[nodiscard]] QString findQuery() const { return m_findQuery; }
    [[nodiscard]] QString findReplacement() const { return m_findReplacement; }
    [[nodiscard]] bool findCaseSensitive() const { return m_findCaseSensitive; }
    [[nodiscard]] bool findRegex() const { return m_findRegex; }
    [[nodiscard]] bool findWholeWord() const { return m_findWholeWord; }
    [[nodiscard]] int findMatchCount() const { return m_findMatchCount; }
    [[nodiscard]] int findCurrentMatch() const { return m_findCurrentMatch; }
    [[nodiscard]] int findFocusToken() const { return m_findFocusToken; }
    [[nodiscard]] bool markdownPreviewVisible() const { return m_markdownPreviewVisible; }
    void setMarkdownPreviewVisible(bool visible);
    [[nodiscard]] QString saveErrorText() const { return m_saveErrorText; }
    [[nodiscard]] bool inlayHintsEnabled() const;
    void setInlayHintsEnabled(bool enabled);

    Q_INVOKABLE void initialize(const QString &sheetId, const QString &initialRoot,
                                const QString &initialWorktree, const QVariantMap &seed);
    Q_INVOKABLE void attachSettings();
    Q_INVOKABLE void applySettings(const QVariantMap &values);
    Q_INVOKABLE bool updateSetting(const QString &key, const QVariant &value);
    Q_INVOKABLE void retryServer();
    Q_INVOKABLE void shutdown();
    Q_INVOKABLE void attachPaneEditor(const QString &paneId, QQuickItem *editor);
    Q_INVOKABLE void activatePane(const QString &paneId);
    Q_INVOKABLE void closeTabInPane(const QString &paneId, const QString &docId);
    Q_INVOKABLE void closeActiveTab();
    Q_INVOKABLE void closeOtherTabs(const QString &paneId, const QString &keepDocId);
    Q_INVOKABLE void closeTabsToRight(const QString &paneId, const QString &docId);
    Q_INVOKABLE void closeAllTabsInPane(const QString &paneId);
    Q_INVOKABLE void splitActivePane(const QString &zone);
    Q_INVOKABLE void flushAll();
    Q_INVOKABLE void retrySave();
    Q_INVOKABLE QVariantMap sheetParams() const;
    Q_INVOKABLE QVariantMap documentInfo(const QString &path) const;
    Q_INVOKABLE QString iconTypeFor(const QString &name, bool isDir) const;
    [[nodiscard]] int gitStatusRevision() const { return m_gitStatusRevision; }
    Q_INVOKABLE QString gitStatusFor(const QString &path) const;
    Q_INVOKABLE QString relativePathFor(const QString &path) const;
    Q_INVOKABLE void revealInFileManager(const QString &path) const;
    Q_INVOKABLE bool fileTreeExpanded(int row) const;
    Q_INVOKABLE void refreshWorktrees();
    Q_INVOKABLE void switchWorktree(const QString &path);
    Q_INVOKABLE void openWorktreeInNewSheet(const QString &path);
    Q_INVOKABLE void searchProject();
    Q_INVOKABLE void searchInFile(const QString &path);
    Q_INVOKABLE void searchInDirectory(const QString &path);
    Q_INVOKABLE void searchInFiles(const QStringList &paths);
    Q_INVOKABLE void clearSearchScope();
    Q_INVOKABLE void replaceAllInSearchResults(const QString &replacement);
    Q_INVOKABLE void openFind(bool replace);
    Q_INVOKABLE void closeFind();
    Q_INVOKABLE void setFindQuery(const QString &text);
    Q_INVOKABLE void setFindReplacement(const QString &text);
    Q_INVOKABLE void setFindCaseSensitive(bool enabled);
    Q_INVOKABLE void setFindRegex(bool enabled);
    Q_INVOKABLE void setFindWholeWord(bool enabled);
    Q_INVOKABLE void findNext();
    Q_INVOKABLE void findPrevious();
    Q_INVOKABLE void replaceCurrent();
    Q_INVOKABLE void replaceAllInFind();

    [[nodiscard]] IdeWindowSession *client() const { return m_client; }
    [[nodiscard]] QString serverState() const;
    [[nodiscard]] bool serverReady() const;
    [[nodiscard]] QString errorMessage() const { return m_errorMessage; }
    [[nodiscard]] QString projectName() const { return m_projectName; }
    [[nodiscard]] QString projectRoot() const { return m_projectRoot; }
    [[nodiscard]] bool projectOpen() const { return m_projectOpen; }
    [[nodiscard]] FileTreeModel *fileTree() const { return m_fileTree; }
    [[nodiscard]] QVariantList openDocuments() const;
    [[nodiscard]] int activeIndex() const { return m_activeIndex; }
    [[nodiscard]] QString activePath() const;
    [[nodiscard]] QString activeName() const;
    [[nodiscard]] QString activeLanguage() const;
    [[nodiscard]] bool activeDirty() const;
    [[nodiscard]] QString cursorText() const { return m_cursorText; }
    [[nodiscard]] QVariantList recentProjects() const;
    [[nodiscard]] bool indexing() const { return m_indexing; }
    [[nodiscard]] bool indexActive() const { return m_indexing; }
    [[nodiscard]] int indexFiles() const { return m_indexFiles; }
    [[nodiscard]] int indexSymbols() const { return m_indexSymbols; }
    [[nodiscard]] QVariantList lspServers() const { return m_lspServers; }
    [[nodiscard]] QString lspStatusSummary() const { return m_lspStatusSummary; }
    [[nodiscard]] QString lspStatusTone() const { return m_lspStatusTone; }
    [[nodiscard]] bool searchEverywhereVisible() const { return m_searchEverywhereVisible; }
    [[nodiscard]] QString searchEverywhereTab() const { return m_searchEverywhereTab; }
    [[nodiscard]] QString searchEverywhereQuery() const { return m_searchEverywhereQuery; }
    [[nodiscard]] QString searchEverywhereStatus() const { return m_searchEverywhereStatus; }
    [[nodiscard]] QVariantList searchEverywhereResults() const { return m_searchEverywhereResults; }
    [[nodiscard]] bool renameInPlaceActive() const { return m_renameInPlaceActive; }
    [[nodiscard]] int renameFrom() const { return m_renameFrom; }
    [[nodiscard]] int renameTo() const { return m_renameTo; }
    [[nodiscard]] QString renameHintText() const { return m_renameHintText; }
    [[nodiscard]] bool renameDialogVisible() const { return m_renameDialogVisible; }
    [[nodiscard]] QString renameDialogTitle() const { return m_renameDialogTitle; }
    [[nodiscard]] QString renameDialogInitial() const { return m_renameDialogInitial; }
    [[nodiscard]] QString renameDialogNote() const { return m_renameDialogNote; }
    [[nodiscard]] QStringList renameSuggestions() const { return m_renameSuggestions; }
    void setRenameSuggestions(const QStringList &suggestions);
    [[nodiscard]] QString renameDialogText() const { return m_renameDialogText; }
    void setRenameDialogText(const QString &text);
    [[nodiscard]] bool renameSearchComments() const { return m_renameSearchComments; }
    void setRenameSearchComments(bool enabled);
    [[nodiscard]] QString renameScope() const { return m_renameScope; }
    void setRenameScope(const QString &scope);
    [[nodiscard]] bool renamePreviewVisible() const { return m_renamePreviewVisible; }
    [[nodiscard]] QString renamePreviewTitle() const { return m_renamePreviewTitle; }
    [[nodiscard]] QString renamePreviewSummary() const { return m_renamePreviewSummary; }
    [[nodiscard]] QString renamePreviewConfirmLabel() const { return m_renamePreviewConfirmLabel; }
    [[nodiscard]] QVariantList renamePreviewWarnings() const { return m_renamePreviewWarnings; }
    [[nodiscard]] QVariantList renamePreviewEntries() const { return m_renamePreviewEntries; }
    [[nodiscard]] bool renameFileDialogVisible() const { return m_renameFileDialogVisible; }
    [[nodiscard]] QString renameFileDialogPath() const { return m_renameFileDialogPath; }
    [[nodiscard]] QString renameFileDialogCurrentName() const { return m_renameFileDialogOldName; }
    [[nodiscard]] bool renameFileDialogIsDir() const { return m_renameFileDialogIsDir; }
    [[nodiscard]] QString renameFileDialogName() const { return m_renameFileDialogName; }
    void setRenameFileDialogName(const QString &name);
    [[nodiscard]] QString renameFileDialogError() const { return m_renameFileDialogError; }
    [[nodiscard]] bool renameFileSearchReferences() const { return m_renameFileSearchReferences; }
    void setRenameFileSearchReferences(bool enabled);
    [[nodiscard]] bool renameFileSearchText() const { return m_renameFileSearchText; }
    void setRenameFileSearchText(bool enabled);
    [[nodiscard]] bool renameFileBusy() const { return m_renameFileBusy; }
    [[nodiscard]] SearchResultsModel *searchResults() const { return m_searchResults; }
    [[nodiscard]] InsightController *insight() const { return m_insight; }
    [[nodiscard]] CompletionController *completion() const { return m_completion; }
    [[nodiscard]] HoverController *hover() const { return m_hover; }
    [[nodiscard]] NavigationController *navigation() const { return m_navigation; }
    [[nodiscard]] EditorAssistController *assist() const { return m_assist; }
    [[nodiscard]] GitController *git() const { return m_git; }
    [[nodiscard]] MarkdownDocument *markdown() const { return m_markdown; }
    [[nodiscard]] QVariantList shortcuts() const;
    [[nodiscard]] QString shortcutText(const QString &command) const;
    Q_INVOKABLE bool setShortcut(const QString &command, const QString &sequence);
    [[nodiscard]] bool searching() const { return m_searching; }
    [[nodiscard]] QString searchSummary() const { return m_searchSummary; }
    [[nodiscard]] bool conflictActive() const { return m_conflictActive; }
    [[nodiscard]] QString conflictMessage() const { return m_conflictMessage; }
    [[nodiscard]] QString themeName() const { return m_themeName; }
    void setThemeName(const QString &name);
    [[nodiscard]] int editorFontSize() const { return m_editorFontSize; }
    void setEditorFontSize(int size);
    [[nodiscard]] qreal editorLineHeight() const { return m_editorLineHeight; }
    void setEditorLineHeight(qreal factor);
    [[nodiscard]] bool gutterVisible() const { return m_gutterVisible; }
    void setGutterVisible(bool visible);
    [[nodiscard]] bool gitAutoRefresh() const { return m_gitAutoRefresh; }
    void setGitAutoRefresh(bool enabled);
    [[nodiscard]] bool gitStashIncludeUntracked() const { return m_gitStashIncludeUntracked; }
    void setGitStashIncludeUntracked(bool enabled);
    [[nodiscard]] bool searchDefaultCaseSensitive() const { return m_searchDefaultCaseSensitive; }
    void setSearchDefaultCaseSensitive(bool enabled);
    [[nodiscard]] bool searchDefaultRegex() const { return m_searchDefaultRegex; }
    void setSearchDefaultRegex(bool enabled);
    [[nodiscard]] bool searchDefaultWholeWord() const { return m_searchDefaultWholeWord; }
    void setSearchDefaultWholeWord(bool enabled);

    // path 可以是项目目录，也可以是文件（先开其父目录再打开文件）。
    Q_INVOKABLE void openProject(const QString &path);
    Q_INVOKABLE void openFile(const QString &path);
    Q_INVOKABLE void activateTab(int index);
    Q_INVOKABLE void closeTab(int index);
    Q_INVOKABLE void saveActive();
    Q_INVOKABLE void saveAll();
    Q_INVOKABLE void attachEditor(QQuickItem *editor);
    Q_INVOKABLE void acceptCompletion(int row);
    Q_INVOKABLE void acceptInlineCompletion();
    Q_INVOKABLE void clearError();
    Q_INVOKABLE void refreshFileTree();
    Q_INVOKABLE void refreshIndexStatus();
    Q_INVOKABLE void refreshLspServers();
    Q_INVOKABLE void restartLanguageServer(int serverId);
    Q_INVOKABLE void openSearchEverywhere(const QString &tab);
    Q_INVOKABLE void closeSearchEverywhere();
    Q_INVOKABLE void setSearchEverywhereQuery(const QString &query);
    Q_INVOKABLE void openSearchEverywhereResult(int row);
    Q_INVOKABLE void refreshSyntaxHighlights();
    Q_INVOKABLE void requestRename();
    Q_INVOKABLE void commitRenameInPlace();
    Q_INVOKABLE void cancelRenameInPlace();
    Q_INVOKABLE void openRenameDialogFromInPlace();
    Q_INVOKABLE void submitRenameDialog(const QString &name);
    Q_INVOKABLE void cancelRenameDialog();
    Q_INVOKABLE bool cycleRenameSuggestion(int delta);
    Q_INVOKABLE void applyRenameSuggestion(const QString &name);
    Q_INVOKABLE void confirmRenamePreview();
    Q_INVOKABLE void cancelRenamePreview();
    // 文件重命名重构（project.rename）：纯文本/无服务器时 Shift+F6 及项目树入口。
    Q_INVOKABLE void requestFileRename(const QString &path);
    Q_INVOKABLE void submitFileRenameDialog(const QString &name);
    Q_INVOKABLE void cancelFileRenameDialog();
    // ---- 全局搜索（QI-006）----
    // include/exclude 为逗号分隔的 glob 列表；空串表示不限制。
    Q_INVOKABLE void startSearch(const QString &pattern, bool caseSensitive, bool regex,
                                 bool wholeWord, const QString &include, const QString &exclude);
    Q_INVOKABLE void cancelSearch();
    Q_INVOKABLE void openSearchResult(const QString &path, int line, int colStart, int colEnd,
                                      int textOffset);
    Q_INVOKABLE void openSearchResultRow(int row);
    // 在当前活动文件中按上次搜索条件全部替换（EditorView 内一次事务 → changesCommitted）。
    Q_INVOKABLE int replaceAllInActiveFile(const QString &replacement);
    // 按上次搜索条件对项目内所有命中文件全部替换：已打开文档走本地事务 + doc_edit
    // 队列；未打开文件走后端 doc_open/doc_edit/doc_save。
    Q_INVOKABLE void replaceAllInProject(const QString &replacement);
    // ---- 外部变更与冲突（QI-008）----
    Q_INVOKABLE void syncFromDisk();
    Q_INVOKABLE void resolveConflictKeepLocal();
    Q_INVOKABLE void resolveConflictReload();
    // ---- 文件操作（QI-005）----
    Q_INVOKABLE void createFile(const QString &path);
    Q_INVOKABLE void createDir(const QString &path);
    Q_INVOKABLE void renamePath(const QString &from, const QString &to);
    Q_INVOKABLE void deletePath(const QString &path);
    Q_INVOKABLE void copyPath(const QString &from, const QString &to);

signals:
    void serverStateChanged();
    void errorMessageChanged();
    void projectChanged();
    void openDocumentsChanged();
    void activeIndexChanged();
    void activeDocumentChanged();
    void cursorTextChanged();
    void recentProjectsChanged();
    void indexingChanged();
    void indexStatusChanged();
    void lspServersChanged();
    void searchEverywhereChanged();
    void renameChanged();
    void renameFileDialogChanged();
    void searchingChanged();
    void searchSummaryChanged();
    void conflictChanged();
    void markdownPreviewVisibleChanged();
    void settingsChanged();
    void shortcutsChanged();
    void statusMessage(const QString &message);
    void errorOccurred(const QString &message);
    void activeEditorChanged();
    void sheetIdChanged();
    void titleHintChanged();
    void gitStatusChanged();
    void worktreesChanged();
    void searchScopeChanged();
    void uiStateChanged();
    void findChanged();
    void saveErrorChanged();
    void sheetStateChanged();
    void flushed(bool ok);
    void openWorktreeSheetRequested(const QString &path, const QString &branch);
    void externalLinkRequested(const QString &target);

private:
    struct RecoveryDoc {
        QString path;
        QString text;
        bool useRecoveryFile = false;
        bool hasUnsaved = false;
        bool hasText = false;
    };

    struct SyncWaiter {
        std::function<void()> deliver;
        std::function<void()> fail;
    };

    struct DocSession {
        QString path;
        QString key;
        QString name;
        QString language;
        // 懒物化文本：热路径不逐键拷贝 view->text()，需要时经 materializeDocText
        // 从绑定 EditorView 取回（保存/重同步/冲突/关闭 fallback/恢复等低频点）。
        QString text;
        bool textDirty = false;
        // 文档内容版本：每次内容变化递增，替代整篇文本比较供各 controller 判变。
        quint64 revision = 0;
        int docId = -1;
        int version = 0;
        bool dirty = false;
        bool readOnly = false;
        bool needsSave = false;
        bool saving = false;
        QString saveError;
        bool saveBlocked = false;
        bool blockedByUnavailable = false;
        QVector<std::function<void(bool)>> saveWaiters;
        int cursor = 0;
        int selectionStart = 0;
        int selectionEnd = 0;
        QVector<QJsonObject> pendingEdits;
        bool editInFlight = false;
        bool pendingSave = false;
        bool resyncing = false;
    };

    struct PendingJump {
        QString path;
        int line = 0;
        int colStart = 0;
        int colEnd = 0;
        int textOffset = 0;
        bool valid = false;
    };

    void onClientStateChanged();
    void setupSession(IdeServerHost *host, const QString &windowId);
    void syncLayoutBindings();
    void bindViewToDoc(quickmirror::view::EditorView *view, const QString &docKey);
    void detachView(quickmirror::view::EditorView *view);
    [[nodiscard]] quickmirror::view::EditorView *viewForDoc(const QString &docKey) const;
    [[nodiscard]] QVector<quickmirror::view::EditorView *> viewsForDoc(const QString &docKey) const;
    [[nodiscard]] quickmirror::view::SharedEditorState *sharedStateForDoc(const QString &docKey);
    [[nodiscard]] int docIndexByKey(const QString &docKey) const;
    [[nodiscard]] QString keyForPath(const QString &path) const;
    [[nodiscard]] DocumentContext activeDocumentContext(int cursor);
    [[nodiscard]] std::shared_ptr<const DocumentQueries> activeDocumentQueries();
    [[nodiscard]] QString materializeDocText(int index);
    void materializeAllDocTexts();
    void scheduleSyntaxRefreshForActive();
    void enqueueDocumentEditFor(quickmirror::view::EditorView *view,
                                const quickmirror::ChangeSet &changes);
    void autoSaveTick();
    void flushDocument(int index, std::function<void(bool)> callback);
    void finishFlushAll(bool ok);
    void runAfterFlush(std::function<void(bool)> action);
    void restoreRecoveryDocs();
    void applyRecoveredDocText(const QString &path, const QString &text);
    void finishDocWaiters(int index, bool ok);
    void finalizeClosedDoc(int index);
    void removeDocFromLayout(int index);
    void persistRecentProjects();
    void loadLayoutForRestore(const QVariantMap &seed);
    void openRestoredDocs();
    void finishOpenProjectInternal(const QString &path, const QString &requestedFile);
    void updateTitleHint();
    void applyAllViewSettings();
    void refreshAllEditorContext();
    void handleActiveViewChanged();
    bool handleEditorKeyForView(quickmirror::view::EditorView *view, QKeyEvent *event);
    void setSaveError(const QString &text);
    void clearFindState();
    void runFind(bool forward);
    void syncFindState();
    void switchWorktreeNow(const QString &path);
    void clearSearchScopeInternal();
    void onClientEvent(const QString &window, const QJsonObject &event);
    void onEditorChangesCommitted(const quickmirror::ChangeSet &changes);
    void handleDocPatched(const QJsonObject &event);
    void handleDocDirty(const QJsonObject &event);
    void handleSearchChannel(int requestId, const QJsonValue &data);
    void startConflictFetch(int index);
    void clearConflict();
    void finishSearch();
    void setSearchSummary(const QString &summary);
    void maybeJumpToPending();

    bool handleEditorKey(QKeyEvent *event);
    [[nodiscard]] bool matchesShortcut(QKeyEvent *event, const QString &command) const;
    void syncCompletionContext();
    void enqueueDocumentEdit(const quickmirror::ChangeSet &changes);
    void refreshInlayDecorations();
    void rebuildLspSummary();
    void runSearchEverywhereQuery();
    void applySyntaxHighlights(quint64 generation, int docId, const QJsonObject &result);
    void clearSyntaxHighlights();
    void runWhenSynced(std::function<void()> callback, std::function<void()> fail = {});
    void flushSyncWaiters();
    void failSyncWaiters();
    void writeShutdownFallback(const QString &path, const QString &text, bool recoveryFile);
    void reportShutdownFailure(const QString &message);
    void updateMarkdownPreview();
    void requestRenamePrepare(quint64 generation);
    void beginInPlaceRename(int primaryFrom, int primaryTo, const QString &oldName);
    void showRenameDialog(const QString &oldName, const QString &initial, const QString &note);
    void finishRename(const QString &oldName, const QString &newName);
    void completeRenameEdit(const QJsonObject &edit, const QString &note, const QString &oldName,
                            const QString &newName, quint64 generation);
    void applyRenameEdit(const QJsonObject &edit);
    void clearRenameOccurrenceMarks();
    void setRenameDialogVisible(bool visible);
    void startSyntaxRename(quint64 generation, int line, int col, bool noServer,
                           const QString &unavailableReason);
    void finishSyntaxRename(const QString &newName);
    void applySyntaxRenameChanges(const QString &newName);
    void resetSyntaxRenamePlan();
    void openFileRenameDialog(const QString &path);
    void showSyntaxRenameDialogIfReady(const QString &name, int line, int col);
    [[nodiscard]] QString validateRenameFileName(const QString &name) const;
    void startFileRenameSearch();
    void completeFileRenameSearch();
    void applyFileRenameMove(const QJsonObject &edit);
    void resetFileRenameState();
    quint64 nextRefactorRequestId();
    void applyTextEdits(const QString &path, const QJsonArray &edits);
    void applyInlineAccept(const QString &text, int from, int to);
    void applyConflictResolution(const QString &path, const QString &text);
    void beginOpenProject(const QString &path, const QString &filePath);
    void finishOpenProject(const QString &path, const QString &filePath);
    void applyOpenedProject(const QString &path, const QString &filePath, const QJsonObject &info,
                            quint64 generation);
    void resetWorkspace();
    void rebuildGitStatusCache();
    void refreshDiagnosticDecorations();
    void refreshLinkDecoration();
    void openFileInternal(const QString &path);
    void applyActiveDocument();
    void updateCursorText();
    [[nodiscard]] int indexOfDoc(int docId) const;
    [[nodiscard]] std::optional<int> indexOfPath(const QString &path) const;
    void pumpEdits(int index);
    void resyncDocument(int index);
    void requestSave(int index);
    void setDocSaveFailure(DocSession &doc, const QString &message, const QString &errorKind,
                           bool blockOnNonUnavailable);
    void clearDocSaveFailure(DocSession &doc);
    void reportError(const QString &message);
    void loadRecentProjects();
    void addRecentProject(const QString &path);
    void loadEditorSettings();
    struct ClosedDocSnapshot {
        QString key;
        QString path;
        int cursor = 0;
    };

    struct ClosedDocsSnapshot {
        QVariantMap layout;
        QVector<ClosedDocSnapshot> docs;
    };

    void closeDocsMatchingPath(
        const QString &path, bool prefix,
        std::function<void(bool ok, bool activeRemoved, const ClosedDocsSnapshot &snapshot)> done =
            {});
    void restoreClosedDocs(const ClosedDocsSnapshot &snapshot);

    IdeServerHost *m_host = nullptr;
    IdeWindowSession *m_client = nullptr;
    QuickIdeaEditorLayout *m_layout = nullptr;
    steer::host::SettingsStore *m_settingsStore = nullptr;
    FileTreeModel *m_fileTree = nullptr;
    SearchResultsModel *m_searchResults = nullptr;
    InsightController *m_insight = nullptr;
    CompletionController *m_completion = nullptr;
    HoverController *m_hover = nullptr;
    // 已安装 HoverController 窗口级事件过滤器的窗口（每窗口只装一次；析构时卸载）。
    QList<QPointer<QQuickWindow>> m_hoverWindowFilters;
    NavigationController *m_navigation = nullptr;
    EditorAssistController *m_assist = nullptr;
    VcsClient *m_vcs = nullptr;
    GitController *m_git = nullptr;
    MarkdownDocument *m_markdown = nullptr;
    QPointer<quickmirror::view::EditorView> m_editor;

    QString m_errorMessage;
    QString m_projectRoot;
    QString m_projectName;
    bool m_projectOpen = false;
    bool m_sidecarFailed = false;
    bool m_indexing = false;
    int m_indexFiles = 0;
    int m_indexSymbols = 0;
    QVariantList m_lspServers;
    QString m_lspStatusSummary;
    QString m_lspStatusTone = QStringLiteral("idle");
    bool m_searchEverywhereVisible = false;
    QString m_searchEverywhereTab = QStringLiteral("all");
    QString m_searchEverywhereQuery;
    QString m_searchEverywhereStatus;
    QVariantList m_searchEverywhereResults;
    QTimer m_searchTimer;
    quint64 m_searchGeneration = 0;
    QTimer m_syntaxTimer;
    quint64 m_syntaxGeneration = 0;
    qint64 m_lastShiftPressMs = 0;
    bool m_renameInPlaceActive = false;
    bool m_renameDialogVisible = false;
    bool m_renamePreviewVisible = false;
    bool m_renameSuppressEditorSync = false;
    bool m_renameSearchComments = true;
    QString m_renameScope = QStringLiteral("file");
    int m_renameFrom = 0;
    int m_renameTo = 0;
    int m_renameLine = 0;
    int m_renameCol = 0;
    int m_renameDocId = -1;
    QString m_renamePath;
    QString m_renameOldName;
    QString m_renameHintText;
    QString m_renameDialogTitle;
    QString m_renameDialogInitial;
    QString m_renameDialogNote;
    QStringList m_renameSuggestions;
    QString m_renameDialogText;
    QString m_renamePreviewTitle;
    QString m_renamePreviewSummary;
    QString m_renamePreviewConfirmLabel;
    QVariantList m_renamePreviewWarnings;
    QVariantList m_renamePreviewEntries;
    QJsonObject m_renamePreviewEdit;
    bool m_renameSyntaxPlan = false;
    bool m_renamePreviewApplySyntax = false;
    bool m_renamePreviewApplyFile = false;
    bool m_syntaxCertain = true;
    QString m_syntaxOldName;
    QString m_syntaxNewName;
    QString m_renameLanguage;
    QVector<std::pair<int, int>> m_syntaxSpans;
    QVector<bool> m_syntaxShorthand;
    int m_syntaxScopeFrom = 0;
    int m_syntaxScopeTo = 0;
    int m_syntaxConflictCount = 0;
    quint64 m_renameGeneration = 0;
    qint64 m_pendingRenameRequest = 0;
    // 文件重命名重构状态
    bool m_renameFileDialogVisible = false;
    QString m_renameFileDialogPath;
    QString m_renameFileDialogOldName;
    bool m_renameFileDialogIsDir = false;
    QString m_renameFileDialogName;
    QString m_renameFileDialogError;
    bool m_renameFileSearchReferences = true;
    bool m_renameFileSearchText = true;
    bool m_renameFileBusy = false;
    quint64 m_fileRenameGeneration = 0;
    int m_renameFilePendingEdits = 0;
    QJsonObject m_renameFileLspEdit;
    QJsonObject m_renameFileTextEdit;
    QStringList m_renameFileErrors;
    QJsonArray m_renameFileMoves;
    QJsonObject m_renameFileMergedEdit;
    quint64 m_refactorRequestId = 0;
    QVector<qint64> m_renameFileRequestIds;
    QVector<SyncWaiter> m_syncWaiters;
    quint64 m_openGeneration = 0;
    QString m_cursorText = QStringLiteral("Ln 1, Col 1");

    QVector<DocSession> m_docs;
    int m_activeIndex = -1;
    QStringList m_recentPaths;
    bool m_searching = false;
    QString m_searchSummary;
    QString m_lastSearchPattern;
    bool m_lastSearchCaseSensitive = false;
    bool m_lastSearchRegex = false;
    bool m_lastSearchWholeWord = false;
    int m_searchRequestCounter = 0;
    int m_activeSearchRequest = 0;
    int m_activeSearchChannel = -1;
    QStringList m_searchFilePaths;
    PendingJump m_pendingJump;
    bool m_conflictActive = false;
    QString m_conflictMessage;
    int m_conflictDocId = -1;
    QString m_conflictServerText;
    int m_conflictServerVersion = 0;
    bool m_conflictServerDirty = false;
    QString m_conflictServerLanguage;
    QString m_themeName = QStringLiteral("light");
    int m_editorFontSize = 14;
    qreal m_editorLineHeight = 1.5;
    bool m_gutterVisible = true;
    bool m_gitAutoRefresh = true;
    bool m_gitStashIncludeUntracked = true;
    bool m_searchDefaultCaseSensitive = false;
    bool m_searchDefaultRegex = false;
    bool m_searchDefaultWholeWord = false;
    QHash<QString, QString> m_shortcuts;
    QHash<QString, QString> m_gitFileStatus;
    QHash<QString, QString> m_gitDirStatus;
    int m_gitStatusRevision = 0;
    QHash<QString, QPointer<quickmirror::view::EditorView>> m_paneEditors;
    QHash<QString, quickmirror::view::SharedEditorState *> m_docShared;
    QHash<quickmirror::view::EditorView *, QString> m_viewDoc;
    QHash<quickmirror::view::EditorView *, QString> m_viewPane;
    QSet<quickmirror::view::EditorView *> m_connectedViews;
    QPointer<quickmirror::view::EditorView> m_queriesView;
    std::shared_ptr<const DocumentQueries> m_activeQueries;
    struct CursorContextState {
        bool initialized = false;
        bool valid = false;
        int index = -1;
        int docId = -1;
        quint64 revision = 0;
        const quickmirror::view::EditorView *view = nullptr;
        int cursor = 0;
        int selectionStart = 0;
        int selectionEnd = 0;
        QString path;
    };
    CursorContextState m_cursorContextState;
    QTimer m_autoSaveTimer;
    QVector<std::function<void(bool)>> m_flushAllWaiters;
    bool m_flushAllPending = false;
    int m_flushAllRemaining = 0;
    bool m_flushAllOk = true;
    quint64 m_flushAllToken = 0;
    int m_restorePendingCount = 0;
    QString m_pendingProjectPath;
    QString m_pendingOpenFile;
    QVector<RecoveryDoc> m_recoveryDocs;
    QString m_recoveryRoot;
    QString m_initialRoot;
    QString m_initialWorktree;
    QString m_sheetId;
    QString m_titleHint;
    QString m_repoRoot;
    QString m_worktreeName;
    QVariantList m_worktrees;
    bool m_worktreesLoading = false;
    QVariantMap m_restoreSeed;
    bool m_restorePending = false;
    QStringList m_restoreTabs;
    bool m_initialized = false;
    QString m_searchScopeKind = QStringLiteral("project");
    QString m_searchScopePath;
    QVariantList m_searchScopePaths;
    QString m_searchScopeLabel;
    int m_explorerWidth = 236;
    bool m_explorerCollapsed = false;
    QString m_panelMode;
    int m_panelWidth = 300;
    bool m_syncingLayout = false;
    bool m_layoutDirty = false;
    bool m_findVisible = false;
    QString m_findPaneId;
    bool m_findReplaceMode = false;
    QString m_findQuery;
    QString m_findReplacement;
    bool m_findCaseSensitive = false;
    bool m_findRegex = false;
    bool m_findWholeWord = false;
    int m_findMatchCount = 0;
    int m_findCurrentMatch = -1;
    int m_findFocusToken = 0;
    bool m_markdownPreviewVisible = false;
    QTimer m_markdownTimer;
    QString m_markdownPath;
    QString m_saveErrorText;
    bool m_inlayHintsEnabled = true;
    bool m_shuttingDown = false;
    quint64 m_layoutBindGeneration = 0;
};

}  // namespace quickidea
