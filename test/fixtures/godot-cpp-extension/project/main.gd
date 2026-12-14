extends Node


func _ready() -> void:
	var fixture := GodotCppFixture.new()
	var sum: int = fixture.add(2, 3)
	if sum == 5:
		print("[godot-cpp-fixture] ok")
	else:
		print("[godot-cpp-fixture] add(2, 3) gave %d" % sum)
	get_tree().quit()
