# A GDExtension with one class, GodotCppFixture, built with upstream godot-cpp's CMake:
#   cmake -S . -B <build> -DGODOT_CPP_SOURCE=<godot-cpp> <the flags of stellar-build godot api --cmake-arguments>
#   cmake --build <build>
# Both steps run with PYTHONDONTWRITEBYTECODE=1 in the environment, so godot-cpp's Python, which runs in
# GODOT_CPP_SOURCE, writes no __pycache__ there. The library goes into project/bin/.
cmake_minimum_required(VERSION 3.22)

set(GODOT_CPP_SOURCE "" CACHE PATH "godot-cpp's source folder, from stellar-build pinned-path")
if(NOT GODOT_CPP_SOURCE OR NOT GODOTCPP_CUSTOM_API_FILE OR NOT GODOTCPP_GDEXTENSION_DIR)
    message(FATAL_ERROR
        "godot_cpp_fixture: pass -DGODOT_CPP_SOURCE and the flags of stellar-build godot api --cmake-arguments")
endif()

project(godot_cpp_fixture LANGUAGES CXX)

add_subdirectory("${GODOT_CPP_SOURCE}" godot-cpp)

add_library(godot_cpp_fixture SHARED src/godot_cpp_fixture.cpp src/register_types.cpp)
target_link_libraries(godot_cpp_fixture PRIVATE godot-cpp)
set_target_properties(godot_cpp_fixture PROPERTIES
    CXX_STANDARD 17
    CXX_STANDARD_REQUIRED ON
    CXX_EXTENSIONS OFF
    CXX_VISIBILITY_PRESET hidden
    PREFIX "lib"
    LIBRARY_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/project/bin"
)
# godot-cpp links libstdc++ and libgcc statically on Linux. Until godot-cpp #2066, which is in no release yet,
# nothing kept their symbols out of the library's exports, so the extension leaves them out itself.
if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_link_options(godot_cpp_fixture PRIVATE -Wl,--exclude-libs=libstdc++.a:libgcc.a:libgcc_eh.a)
endif()
