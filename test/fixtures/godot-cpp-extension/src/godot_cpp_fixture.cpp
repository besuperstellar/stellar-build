#include "godot_cpp_fixture.h"

#include <godot_cpp/core/class_db.hpp>

void GodotCppFixture::_bind_methods() {
	godot::ClassDB::bind_method(godot::D_METHOD("add", "left", "right"), &GodotCppFixture::add);
}

int64_t GodotCppFixture::add(int64_t p_left, int64_t p_right) const {
	return p_left + p_right;
}
