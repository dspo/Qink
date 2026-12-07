# scintilla 5.7.0 vendored 静态库（胶水自写，上游只有 qmake .pro，见 README.md）
# 编译定义对齐官方 ScintillaEditBase.pro：SCINTILLA_QT=1 MAKING_LIBRARY=1
# （静态库、非 WIN32：EXPORT_IMPORT_API 展开为空，无 dllexport 语义）
qt_add_library(steer_scintilla STATIC
    qt/ScintillaEditBase/PlatQt.cpp
    qt/ScintillaEditBase/ScintillaQt.cpp
    qt/ScintillaEditBase/ScintillaEditBase.cpp
    src/AutoComplete.cxx
    src/CallTip.cxx
    src/CaseConvert.cxx
    src/CaseFolder.cxx
    src/CellBuffer.cxx
    src/ChangeHistory.cxx
    src/CharClassify.cxx
    src/CharacterCategoryMap.cxx
    src/CharacterType.cxx
    src/ContractionState.cxx
    src/DBCS.cxx
    src/Decoration.cxx
    src/Document.cxx
    src/EditModel.cxx
    src/EditView.cxx
    src/Editor.cxx
    src/Geometry.cxx
    src/Indicator.cxx
    src/KeyMap.cxx
    src/LineMarker.cxx
    src/MarginView.cxx
    src/PerLine.cxx
    src/PositionCache.cxx
    src/RESearch.cxx
    src/RunStyles.cxx
    src/ScintillaBase.cxx
    src/Selection.cxx
    src/Style.cxx
    src/UndoHistory.cxx
    src/UniConversion.cxx
    src/UniqueString.cxx
    src/ViewStyle.cxx
    src/XPM.cxx
)
add_library(Steer::scintilla ALIAS steer_scintilla)

target_compile_definitions(steer_scintilla
    PUBLIC SCINTILLA_QT=1
    PRIVATE MAKING_LIBRARY=1
)
# WIN32 静态库消费方口径（五轮评审 minor5）：MAKING_LIBRARY 仅库 TU 私有，
# 消费方 TU 不得走 dllimport 指向静态符号（LNK4217 噪声）；头文件 #ifndef
# 卫兵支持外部置空 EXPORT_IMPORT_API
target_compile_definitions(steer_scintilla INTERFACE EXPORT_IMPORT_API=)

# AUTOMOC 处理 ScintillaEditBase.h 的 Q_OBJECT（qmake HEADERS 同路径）
set_target_properties(steer_scintilla PROPERTIES
    AUTOMOC ON
    POSITION_INDEPENDENT_CODE ON
)

target_include_directories(steer_scintilla
    PUBLIC
        ${CMAKE_CURRENT_SOURCE_DIR}/include
        ${CMAKE_CURRENT_SOURCE_DIR}/src
        ${CMAKE_CURRENT_SOURCE_DIR}/qt/ScintillaEditBase
)

# QTextCodec（ScintillaQt DBCS case-folding 路径）在 Core5Compat
target_link_libraries(steer_scintilla
    PUBLIC
        Qt6::Core
        Qt6::Gui
        Qt6::Widgets
        Qt6::Core5Compat
)
