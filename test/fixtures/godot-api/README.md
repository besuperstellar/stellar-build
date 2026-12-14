# Godot API fixtures

| File | Made with |
| --- | --- |
| `gdextension_interface.schema.json` | Godot's `core/extension/gdextension_interface.schema.json` at the tag `4.7.2-stable`, from `https://raw.githubusercontent.com/godotengine/godot/4.7.2-stable/core/extension/gdextension_interface.schema.json`, unchanged. Godot is MIT-licensed, Copyright (c) 2014-present Godot Engine contributors, Copyright (c) 2007-2014 Juan Linietsky, Ariel Manzur. |
| `extension_api.json` | trimmed from `godot --headless --dump-extension-api`, run by Godot 4.7.2's macOS editor (`Godot_v4.7.2-stable_macos.universal.zip`). The full dump's SHA-256 is `d0e4c08c03b165156dabe6bfb6a906baf0069189f62035341230a246c86d6986` |
| `gdextension_interface.json` | trimmed from `godot --headless --dump-gdextension-interface-json`, run by the same editor. The full dump's SHA-256 is `7d8c0a039d9743eb8ebf88681ae0c641d8d3aa5ffca11081745a84da803e09a1` |

Each dump was trimmed by a script that kept, in every array of objects, elements chosen one at a time until together
they held every field the full dump has at that place, then trimmed those elements the same way. Arrays of strings
were kept whole. The trimmed dumps hold every field path of the full dumps, and these elements besides:

- in `extension_api.json`, every `global_constants` entry, including `INT64_MIN` and `INT64_MAX`, every build
  configuration in `builtin_class_sizes` and `builtin_class_member_offsets`, the builtin class `Vector2`, and the
  classes `Object` and `RefCounted`;
- in `gdextension_interface.json`, the whole `_copyright`.

The script wrote each trimmed dump with `JSON.stringify`, with integers beyond `Number.MAX_SAFE_INTEGER` written
from their source text, in Godot's layout: tabs for `extension_api.json`, four spaces for
`gdextension_interface.json`, and a final newline. Written the same way, the full dumps come out byte for byte as
Godot wrote them.
