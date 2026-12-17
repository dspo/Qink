# 项目 C++ 严格警告的统一施加入口（docs/cpp-qml-engineering-spec.md §1.1）。
#
# 仅对项目目标施加，第三方 FetchContent/vcpkg 目标与 libs/quickmirror（自持警告集）不套。
# 目录级用法（根 CMakeLists 在第三方 add_subdirectory 之后调用）：
#   steer_enable_strict_warnings_directory()
# 目标级用法（thinking 子工程 / 单目标）：
#   steer_enable_strict_warnings(<target>...)
include_guard(GLOBAL)

function(_steer_strict_warning_genex out_var)
    if(MSVC)
        set(${out_var}
            "$<$<OR:$<COMPILE_LANGUAGE:CXX>,$<COMPILE_LANGUAGE:OBJCXX>>:/W4;/permissive-;/WX>"
            PARENT_SCOPE)
    else()
        set(${out_var}
            "$<$<OR:$<COMPILE_LANGUAGE:CXX>,$<COMPILE_LANGUAGE:OBJCXX>>:-Wall;-Wextra;-Wpedantic;-Wshadow;-Wnon-virtual-dtor;-Wold-style-cast;-Wcast-align;-Woverloaded-virtual;-Wconversion;-Wsign-conversion;-Werror>"
            PARENT_SCOPE)
    endif()
endfunction()

function(steer_enable_strict_warnings)
    _steer_strict_warning_genex(_steer_warnings)
    foreach(_target IN LISTS ARGN)
        target_compile_options(${_target} PRIVATE "${_steer_warnings}")
    endforeach()
endfunction()

function(steer_enable_strict_warnings_directory)
    _steer_strict_warning_genex(_steer_warnings)
    add_compile_options("${_steer_warnings}")
endfunction()
