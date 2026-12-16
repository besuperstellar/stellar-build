//! Reads the headers of an ELF or Mach-O library with the object crate, and reports what they say as JSON.
//!
//! It reports facts only. Which formats stellar-build accepts, what counts as exported and which versions are
//! glibc's are decided in TypeScript (`src/native-library/reader-output.ts`), so another parser can replace this
//! one by reporting the same JSON.

use std::sync::atomic::{AtomicUsize, Ordering};

use object::read::elf::{FileHeader, ProgramHeader, Sym};
use object::read::macho::{FatArch, LoadCommandVariant, MachHeader, MachOFatFile32, MachOFatFile64, Nlist};
use object::{Endian, Endianness, FileKind, elf, macho};
use serde::Serialize;

#[derive(Serialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase")]
enum Output {
    #[serde(rename = "unrecognized")]
    Unrecognized,
    #[serde(rename = "malformed")]
    Malformed { message: String },
    #[serde(rename = "elf")]
    Elf { is64: bool, little_endian: bool, machine: u16, contents: Contents<ElfContents> },
    #[serde(rename = "mach-o")]
    MachO { slices: Vec<Slice> },
}

/// What follows a header, or why it couldn't be read. A header is reported even when what follows it is
/// malformed, so the caller can refuse a format it doesn't read before it reports a parse error.
#[derive(Serialize)]
#[serde(untagged)]
enum Contents<T> {
    Read(T),
    Malformed { malformed: String },
}

impl<T> From<Result<T, Failure>> for Contents<T> {
    fn from(result: Result<T, Failure>) -> Self {
        match result {
            Ok(contents) => Contents::Read(contents),
            Err(Failure(malformed)) => Contents::Malformed { malformed },
        }
    }
}

/// Why a library couldn't be read: the object crate's message, or one of this shim's.
struct Failure(String);

impl From<object::Error> for Failure {
    fn from(error: object::Error) -> Self {
        Failure(error.to_string())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ElfContents {
    load_alignments: Vec<u64>,
    dynamic_symbols: Vec<DynamicSymbol>,
    versions_needed: Vec<String>,
}

#[derive(Serialize)]
struct DynamicSymbol {
    name: String,
    binding: u8,
    visibility: u8,
    defined: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Slice {
    cpu_type: u32,
    is64: bool,
    contents: Contents<SliceContents>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SliceContents {
    build_versions: Vec<BuildVersion>,
    version_min_macos: Option<String>,
    exports: Option<Vec<String>>,
    symbols: Vec<TableSymbol>,
}

#[derive(Serialize)]
struct BuildVersion {
    platform: u32,
    minos: String,
}

#[derive(Serialize)]
struct TableSymbol {
    name: String,
    r#type: u8,
    section: u8,
}

static RESULT_LENGTH: AtomicUsize = AtomicUsize::new(0);

/// Returns `length` bytes of memory for the caller to copy a library into.
#[unsafe(no_mangle)]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(length);
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer
}

/// Reads the library at `pointer`, and returns a pointer to its JSON, whose length `result_length` gives.
///
/// # Safety
///
/// `pointer` must come from `allocate(length)`, with `length` bytes written to it.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn read_library(pointer: *const u8, length: usize) -> *const u8 {
    let bytes = unsafe { std::slice::from_raw_parts(pointer, length) };
    let json = serde_json::to_vec(&read(bytes)).expect("the output serializes");
    RESULT_LENGTH.store(json.len(), Ordering::Relaxed);
    json.leak().as_ptr()
}

/// Returns the length of the JSON the last `read_library` call returned.
#[unsafe(no_mangle)]
pub extern "C" fn result_length() -> usize {
    RESULT_LENGTH.load(Ordering::Relaxed)
}

fn read(bytes: &[u8]) -> Output {
    read_kind(bytes).unwrap_or_else(|Failure(message)| Output::Malformed { message })
}

fn read_kind(bytes: &[u8]) -> Result<Output, Failure> {
    match FileKind::parse(bytes)? {
        FileKind::Elf32 => read_elf::<elf::FileHeader32<Endianness>>(bytes),
        FileKind::Elf64 => read_elf::<elf::FileHeader64<Endianness>>(bytes),
        FileKind::MachO32 | FileKind::MachO64 => Ok(Output::MachO { slices: vec![read_slice(bytes)?] }),
        FileKind::MachOFat32 => read_universal(bytes, MachOFatFile32::parse(bytes)?.arches()),
        FileKind::MachOFat64 => read_universal(bytes, MachOFatFile64::parse(bytes)?.arches()),
        _ => Ok(Output::Unrecognized),
    }
}

fn read_elf<Header: FileHeader<Endian = Endianness>>(bytes: &[u8]) -> Result<Output, Failure> {
    let header = Header::parse(bytes)?;
    let endian = header.endian()?;
    Ok(Output::Elf {
        is64: header.is_type_64(),
        little_endian: endian.is_little_endian(),
        machine: header.e_machine(endian).0,
        contents: read_elf_contents(header, endian, bytes).into(),
    })
}

fn read_elf_contents<Header: FileHeader<Endian = Endianness>>(
    header: &Header,
    endian: Endianness,
    bytes: &[u8],
) -> Result<ElfContents, Failure> {
    let load_alignments = header
        .program_headers(endian, bytes)?
        .iter()
        .filter(|program| program.p_type(endian) == elf::PT_LOAD)
        .map(|program| program.p_align(endian).into())
        .collect();
    let sections = header.sections(endian, bytes)?;
    let symbols = sections.symbols(endian, bytes, elf::SHT_DYNSYM)?;
    let dynamic_symbols = symbols
        .iter()
        .map(|symbol| {
            Ok(DynamicSymbol {
                name: text(symbols.symbol_name(endian, symbol)?),
                binding: symbol.st_bind().0,
                visibility: symbol.st_visibility().0,
                defined: symbol.st_shndx(endian) != elf::SHN_UNDEF,
            })
        })
        .collect::<Result<_, Failure>>()?;
    let mut versions_needed = Vec::new();
    if let Some((mut needs, link)) = sections.gnu_verneed(endian, bytes)? {
        let strings = sections.strings(endian, bytes, link)?;
        while let Some((_, mut auxiliaries)) = needs.next()? {
            while let Some(auxiliary) = auxiliaries.next()? {
                versions_needed.push(text(auxiliary.name(endian, strings)?));
            }
        }
    }
    Ok(ElfContents { load_alignments, dynamic_symbols, versions_needed })
}

fn read_universal<Arch: FatArch>(bytes: &[u8], arches: &[Arch]) -> Result<Output, Failure> {
    let slices = arches.iter().map(|arch| read_slice(arch.data(bytes)?)).collect::<Result<_, _>>()?;
    Ok(Output::MachO { slices })
}

fn read_slice(bytes: &[u8]) -> Result<Slice, Failure> {
    match FileKind::parse(bytes)? {
        FileKind::MachO64 => read_thin::<macho::MachHeader64<Endianness>>(bytes),
        FileKind::MachO32 => read_thin::<macho::MachHeader32<Endianness>>(bytes),
        _ => Err(Failure("an architecture of the universal file isn't a Mach-O file".to_string())),
    }
}

fn read_thin<Header: MachHeader<Endian = Endianness>>(bytes: &[u8]) -> Result<Slice, Failure> {
    let header = Header::parse(bytes, 0)?;
    let endian = header.endian()?;
    Ok(Slice {
        cpu_type: header.cputype(endian).0,
        is64: header.is_type_64(),
        contents: read_slice_contents(header, endian, bytes).into(),
    })
}

fn read_slice_contents<Header: MachHeader<Endian = Endianness>>(
    header: &Header,
    endian: Endianness,
    bytes: &[u8],
) -> Result<SliceContents, Failure> {
    let mut contents =
        SliceContents { build_versions: Vec::new(), version_min_macos: None, exports: None, symbols: Vec::new() };
    let mut commands = header.load_commands(endian, bytes, 0)?;
    while let Some(command) = commands.next()? {
        let trie = match command.variant()? {
            LoadCommandVariant::BuildVersion(build, _) => {
                contents.build_versions.push(BuildVersion {
                    platform: build.platform.get(endian).0,
                    minos: packed_version(build.minos.get(endian).0),
                });
                None
            }
            LoadCommandVariant::VersionMin(minimum) if command.cmd() == macho::LC_VERSION_MIN_MACOSX => {
                contents.version_min_macos = Some(packed_version(minimum.version.get(endian).0));
                None
            }
            LoadCommandVariant::DyldInfo(info) => Some(info.exports_trie(endian, bytes)?),
            LoadCommandVariant::LinkeditData(data) if command.cmd() == macho::LC_DYLD_EXPORTS_TRIE => {
                Some(data.exports_trie(endian, bytes)?)
            }
            LoadCommandVariant::Symtab(symtab) => {
                let table = symtab.symbols::<Header, _>(endian, bytes)?;
                for symbol in table.iter() {
                    contents.symbols.push(TableSymbol {
                        name: text(symbol.name(endian, table.strings())?),
                        r#type: symbol.n_type().0,
                        section: symbol.n_sect(),
                    });
                }
                None
            }
            _ => None,
        };
        // Any trie makes the exports a list, even an empty one, so TypeScript reads no LC_SYMTAB fallback.
        if let Some(trie) = trie {
            let exports = contents.exports.get_or_insert_with(Vec::new);
            for export in trie {
                exports.push(text(export?.name()));
            }
        }
    }
    Ok(contents)
}

/// Returns a version packed as `xxxx.yy.zz` in nibbles, as `otool` prints it: `12.0`, `10.13.4`.
fn packed_version(packed: u32) -> String {
    let (major, minor, patch) = (packed >> 16, (packed >> 8) & 0xff, packed & 0xff);
    if patch == 0 { format!("{major}.{minor}") } else { format!("{major}.{minor}.{patch}") }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}
