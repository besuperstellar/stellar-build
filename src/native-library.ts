export type { ElfLibrary } from './native-library/elf.ts'
export type { MachOArchitecture, MachOLibrary } from './native-library/mach-o.ts'
export {
  highestGlibc,
  hostGlibcVersion,
  type NativeLibrary,
  readNativeLibrary,
} from './native-library/native-library.ts'
