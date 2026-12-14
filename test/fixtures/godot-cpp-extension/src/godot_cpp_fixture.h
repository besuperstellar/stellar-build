#pragma once

#include <godot_cpp/classes/ref_counted.hpp>

class GodotCppFixture : public godot::RefCounted {
	GDCLASS(GodotCppFixture, godot::RefCounted);

protected:
	static void _bind_methods();

public:
	int64_t add(int64_t p_left, int64_t p_right) const;
};
