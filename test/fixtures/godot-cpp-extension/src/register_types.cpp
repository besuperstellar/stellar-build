#include <gdextension_interface.h>

#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/core/defs.hpp>
#include <godot_cpp/godot.hpp>

#include "godot_cpp_fixture.h"

static void initialize_godot_cpp_fixture(godot::ModuleInitializationLevel p_level) {
	if (p_level == godot::MODULE_INITIALIZATION_LEVEL_SCENE) {
		GDREGISTER_CLASS(GodotCppFixture);
	}
}

static void uninitialize_godot_cpp_fixture(godot::ModuleInitializationLevel) {
}

extern "C" {
GDExtensionBool GDE_EXPORT godot_cpp_fixture_init(GDExtensionInterfaceGetProcAddress p_get_proc_address,
		GDExtensionClassLibraryPtr p_library, GDExtensionInitialization *r_initialization) {
	godot::GDExtensionBinding::InitObject init_object(p_get_proc_address, p_library, r_initialization);
	init_object.register_initializer(initialize_godot_cpp_fixture);
	init_object.register_terminator(uninitialize_godot_cpp_fixture);
	init_object.set_minimum_library_initialization_level(godot::MODULE_INITIALIZATION_LEVEL_SCENE);
	return init_object.init();
}
}
