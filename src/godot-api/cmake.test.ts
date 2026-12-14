import { describe, expect, it } from 'vitest'
import { godotCppCmakeArguments } from './cmake.ts'

describe('godotCppCmakeArguments', () => {
  it("gives godot-cpp's two flags for a folder", () => {
    expect(godotCppCmakeArguments('/cache/godot-api/abc')).toEqual([
      '-DGODOTCPP_CUSTOM_API_FILE=/cache/godot-api/abc/extension_api.json',
      '-DGODOTCPP_GDEXTENSION_DIR=/cache/godot-api/abc',
    ])
  })

  it('refuses a relative folder', () => {
    expect(() => godotCppCmakeArguments('godot-api/abc')).toThrow(
      "godot-api/abc isn't an absolute path",
    )
  })
})
