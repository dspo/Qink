cmake_minimum_required(VERSION 3.24)

project(Steer VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(Qt6 6.8 REQUIRED COMPONENTS Quick QuickControls2 WebEngineQuick)

qt_standard_project_setup(REQUIRES 6.8)

set_source_files_properties(Steer/Theme.qml Steer/ShellStore.qml Steer/SheetRegistry.qml PROPERTIES
    QT_QML_SINGLETON_TYPE TRUE
)

qt_add_executable(Steer
    src/main.cpp
    src/selftest.cpp
)

qt_add_qml_module(Steer
    URI Steer
    VERSION 1.0
    SOURCES
        src/backend/Workspaces.h
        src/backend/Workspaces.cpp
    QML_FILES
        Steer/Main.qml
        Steer/Theme.qml
        Steer/ShellStore.qml
        Steer/SheetRegistry.qml
        Steer/Glyph.qml
        Steer/IconButton.qml
        Steer/ActionButton.qml
        Steer/CountBadge.qml
        Steer/StyledMenu.qml
        Steer/SidebarSearchRow.qml
        Steer/SidebarProjectHeader.qml
        Steer/SidebarContainerRow.qml
        Steer/TitleBar.qml
        Steer/Sidebar.qml
        Steer/ContentCard.qml
        Steer/CanvasDragOverlay.qml
        Steer/CanvasView.qml
        Steer/SplitHandles.qml
        Steer/TabGroup.qml
        Steer/SheetHost.qml
        Steer/WebSheet.qml
        Steer/ProjectDialog.qml
        Steer/PlaceholderSheet.qml
        Steer/SelfTest.qml
)

set_target_properties(Steer PROPERTIES
    MACOSX_BUNDLE TRUE
    WIN32_EXECUTABLE TRUE
    MACOSX_BUNDLE_BUNDLE_VERSION ${PROJECT_VERSION}
    MACOSX_BUNDLE_SHORT_VERSION_STRING ${PROJECT_VERSION_MAJOR}.${PROJECT_VERSION_MINOR}
)

target_include_directories(Steer PRIVATE src/backend)

target_link_libraries(Steer PRIVATE
    Qt6::Quick
    Qt6::QuickControls2
    Qt6::WebEngineQuick
)
