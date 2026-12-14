# Android fixtures

Made on macOS arm64 with the Android SDK's build-tools 36.0.0 and Temurin JDK 17.0.21.

| File | Made with |
| --- | --- |
| `AndroidManifest.xml` | by hand: a manifest as an `.aar` holds it |
| `xmltree.txt` | `aapt2 link -o probe.apk --manifest AndroidManifest.xml -I platforms/android-36/android.jar`, then `aapt2 dump xmltree probe.apk --file AndroidManifest.xml` |
| `classes.dex` | `javac --release 11 -d out source/com/example/*.java`, then `d8 --min-api 24 --output dex1 --classpath out out/com/example/Probe.class` |
| `classes2.dex` | `d8 --min-api 24 --output dex2 out/com/example/Second.class 'out/com/example/Second$Inner.class'` |
| `repository2-3.xml` | a part of Google's `https://dl.google.com/android/repository/repository2-3.xml`: shortened licenses, `platforms;android-36`, `ndk;27.1.12297006`, `platform-tools` on the dev channel and on the stable channel, and `emulator` |
| `package-xml/*.xml` | `package_xml` of a Python setup script, run on `repository2-3.xml`, for `platforms;android-36`, `ndk;27.1.12297006`, `platform-tools` and `emulator` |

What each fixture holds:

- `classes.dex` defines `com/example/Probe`, which references `com/example/Referenced` without defining it and
  holds the string `Lcom/example/LooksLikeType;`.
- `classes2.dex` defines `com/example/Second` and `com/example/Second$Inner`.
- The manifest declares the permissions `CAMERA` and `RECORD_AUDIO`, the Godot plugin `Probe` with the class
  `com.example.Probe`, the optional system library `librknnrt.so`, and a launcher on an exported
  `<activity-alias>` beside an activity that isn't exported.
