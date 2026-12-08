cmake_minimum_required(VERSION 3.21)
project(rendererspike LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
find_package(Qt6 6.12 REQUIRED COMPONENTS Quick Qml WebEngineQuick)
qt_standard_project_setup(REQUIRES 6.8)
qt_add_executable(rendererspike main.cpp probe.h)
qt_add_qml_module(rendererspike
    URI RendererSpike
    QML_FILES
        Main.qml
)
target_link_libraries(rendererspike PRIVATE Qt6::Quick Qt6::Qml Qt6::WebEngineQuick)

set_target_properties(rendererspike PROPERTIES RUNTIME_OUTPUT_DIRECTORY ${CMAKE_CURRENT_BINARY_DIR}/bin)
