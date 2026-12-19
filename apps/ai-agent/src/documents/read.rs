//! The text of a document, with where each piece of it is.
//!
//! PDFs and Office files come from anywhere, so they are read in a process of
//! their own (`rast-ai-agent --read-document <extension>`, the document on its
//! standard input): with limited memory and time, without the app's
//! environment. One that breaks its reader ends that process only.

use std::{
    io::{Cursor, Read, Write},
    path::PathBuf,
    process::{ExitCode, Stdio},
    sync::OnceLock,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// The argument that starts the reading process.
pub const ARGUMENT: &str = "--read-document";
/// The text kept of one document, at most (characters).
const MAX_TEXT: usize = 4_000_000;
/// One file inside an Office document, unpacked, at most.
const MAX_ENTRY: u64 = 64 * 1024 * 1024;
const MAX_MEMORY: u64 = 1536 * 1024 * 1024;
const MAX_SECONDS: u64 = 45;
/// The answer of the reading process, at most.
const MAX_ANSWER: u64 = 32 * 1024 * 1024;

/// A piece of a document: a page, a slide, a sheet, what is under a heading.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Section {
    /// Where it is, as a person says it ("page 2"), or [`LINES`] or
    /// [`PARAGRAPHS`]: each passage says its own.
    pub place: String,
    pub text: String,
    /// A table: its first line names the columns.
    pub table: bool,
}

impl Section {
    fn new(place: impl Into<String>, text: String) -> Self {
        Self {
            place: place.into(),
            text,
            table: false,
        }
    }
}

pub const LINES: &str = "line #";
pub const PARAGRAPHS: &str = "paragraph #";

/// Why there is no text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Trouble {
    /// The document's own: it stays so until the file changes.
    Document(String),
    /// Reading did not work just now.
    Here(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Text,
    Html,
    Table,
    /// Read in a process of its own.
    Apart,
}

/// How a file is read, by its extension (none: not a document).
pub fn kind_of(extension: &str) -> Option<Kind> {
    Some(match extension {
        "pdf" | "docx" | "docm" | "xlsx" | "xlsm" | "pptx" | "pptm" | "odt" | "ods" | "odp" => {
            Kind::Apart
        }
        "html" | "htm" | "xhtml" => Kind::Html,
        "csv" | "tsv" => Kind::Table,
        "txt" | "text" | "md" | "markdown" | "mdx" | "rst" | "adoc" | "org" | "tex" | "log"
        | "srt" | "vtt" | "eml" | "json" | "jsonl" | "yaml" | "yml" | "toml" | "ini" | "conf"
        | "cfg" | "xml" | "sql" | "graphql" | "proto" | "rs" | "py" | "js" | "mjs" | "cjs"
        | "jsx" | "ts" | "tsx" | "vue" | "svelte" | "css" | "scss" | "go" | "java" | "kt"
        | "kts" | "swift" | "dart" | "c" | "h" | "cc" | "cpp" | "hpp" | "cs" | "php" | "rb"
        | "lua" | "pl" | "r" | "scala" | "sh" | "bash" | "ps1" | "bat" | "gradle" | "tf" => {
            Kind::Text
        }
        _ => return None,
    })
}

/// A plain text file (no document format around its text).
pub fn is_plain(extension: &str) -> bool {
    kind_of(extension).is_some_and(|kind| kind != Kind::Apart)
}

static READER: OnceLock<PathBuf> = OnceLock::new();

/// The program that reads documents, where it is not the running one (the
/// tests' own program).
pub fn set_reader(program: PathBuf) {
    let _ = READER.set(program);
}

/// The text of `bytes`, a document with this extension.
pub async fn read(extension: &str, bytes: Vec<u8>) -> Result<Vec<Section>, Trouble> {
    let kind = kind_of(extension)
        .ok_or_else(|| Trouble::Document("this kind of file is not read".into()))?;
    if kind == Kind::Apart {
        return read_apart(extension, bytes).await;
    }
    tokio::task::spawn_blocking(move || {
        let text = decode(&bytes)?;
        Ok(match kind {
            Kind::Html => vec![Section::new(PARAGRAPHS, html_text(&text))],
            kind => vec![Section {
                table: kind == Kind::Table,
                ..Section::new(LINES, clean(&text))
            }],
        })
    })
    .await
    .unwrap_or_else(|_| Err("it could not be read".to_string()))
    .map_err(Trouble::Document)
}

async fn read_apart(extension: &str, bytes: Vec<u8>) -> Result<Vec<Section>, Trouble> {
    let here = |why: &str| Trouble::Here(why.to_string());
    let program = match READER.get() {
        Some(program) => program.clone(),
        None => std::env::current_exe().map_err(|e| here(&e.to_string()))?,
    };
    let mut command = tokio::process::Command::new(program);
    command
        .arg(ARGUMENT)
        .arg(extension)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        command.pre_exec(|| {
            for (what, most) in [
                (libc::RLIMIT_AS, MAX_MEMORY),
                (libc::RLIMIT_CPU, MAX_SECONDS),
                (libc::RLIMIT_CORE, 0),
                (libc::RLIMIT_FSIZE, 0),
            ] {
                let limit = libc::rlimit {
                    rlim_cur: most as libc::rlim_t,
                    rlim_max: most as libc::rlim_t,
                };
                if libc::setrlimit(what, &limit) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            libc::setpriority(libc::PRIO_PROCESS, 0, 10);
            Ok(())
        });
    }
    let mut child = command
        .spawn()
        .map_err(|e| here(&format!("the document reader did not start: {e}")))?;
    let mut input = child.stdin.take().ok_or_else(|| here("no input"))?;
    let output = child.stdout.take().ok_or_else(|| here("no output"))?;
    let work = async {
        let give = async {
            // A reader that stops early closes its end; its answer says why.
            let _ = input.write_all(&bytes).await;
            drop(input);
        };
        let mut answer = Vec::new();
        let mut output = output.take(MAX_ANSWER);
        let (_, took) = tokio::join!(give, output.read_to_end(&mut answer));
        took.map_err(|e| e.to_string())?;
        let status = child.wait().await.map_err(|e| e.to_string())?;
        if !status.success() {
            return Err("it is damaged, or too large to read".to_string());
        }
        serde_json::from_slice::<Result<Vec<Section>, String>>(&answer)
            .map_err(|_| "it is too large to read".to_string())?
    };
    tokio::time::timeout(Duration::from_secs(MAX_SECONDS + 15), work)
        .await
        .unwrap_or_else(|_| Err("reading it takes too long".to_string()))
        .map_err(Trouble::Document)
}

/// The reading process: the document from standard input, its text as JSON.
pub fn main(extension: &str) -> ExitCode {
    // Libraries may print; only the answer goes to the real output.
    // SAFETY: plain descriptor calls at the start of a program of one thread.
    let answer = unsafe {
        let answer = libc::dup(1);
        if answer < 0 || libc::dup2(2, 1) < 0 {
            return ExitCode::FAILURE;
        }
        <std::fs::File as std::os::fd::FromRawFd>::from_raw_fd(answer)
    };
    let mut bytes = Vec::new();
    if std::io::stdin().read_to_end(&mut bytes).is_err() {
        return ExitCode::FAILURE;
    }
    let text = text_of(extension, &bytes);
    let mut answer = std::io::BufWriter::new(answer);
    match serde_json::to_writer(&mut answer, &text).map(|()| answer.flush()) {
        Ok(Ok(())) => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    }
}

pub(super) fn text_of(extension: &str, bytes: &[u8]) -> Result<Vec<Section>, String> {
    let mut sections = match extension {
        "pdf" => pdf(bytes)?,
        "docx" | "docm" => word(&mut Office::open(bytes)?)?,
        "xlsx" | "xlsm" => sheets(&mut Office::open(bytes)?)?,
        "pptx" | "pptm" => slides(&mut Office::open(bytes)?)?,
        "odt" | "ods" | "odp" => open_document(&Office::open(bytes)?.text("content.xml")?),
        _ => return Err("this kind of file is not read".into()),
    };
    let mut left = MAX_TEXT;
    for section in &mut sections {
        section.text = clean(&section.text)
            .trim_start_matches('\n')
            .chars()
            .take(left)
            .collect();
        left -= section.text.chars().count().min(left);
    }
    sections.retain(|section| !section.text.is_empty());
    Ok(sections)
}

fn pdf(bytes: &[u8]) -> Result<Vec<Section>, String> {
    let pages = pdf_extract::extract_text_from_mem_by_pages(bytes).map_err(|e| {
        let why = e.to_string();
        if why.to_lowercase().contains("crypt") || why.to_lowercase().contains("password") {
            "it is protected with a password".to_string()
        } else {
            "it is damaged, or not a PDF".to_string()
        }
    })?;
    Ok(pages
        .into_iter()
        .enumerate()
        .map(|(n, text)| Section::new(format!("page {}", n + 1), text))
        .collect())
}

// -------------------------------------------------------------- Office

struct Office<'a>(zip::ZipArchive<Cursor<&'a [u8]>>);

impl<'a> Office<'a> {
    fn open(bytes: &'a [u8]) -> Result<Self, String> {
        zip::ZipArchive::new(Cursor::new(bytes))
            .map(Self)
            .map_err(|_| "it is damaged, or protected with a password".to_string())
    }

    fn text(&mut self, name: &str) -> Result<String, String> {
        let entry = self
            .0
            .by_name(name)
            .map_err(|_| format!("it has no {name}"))?;
        let mut bytes = Vec::new();
        entry
            .take(MAX_ENTRY + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "it is damaged".to_string())?;
        if bytes.len() as u64 > MAX_ENTRY {
            return Err("it is too large to read".into());
        }
        decode(&bytes)
    }
}

/// Word: what is under each heading; a table's row is a line.
fn word(file: &mut Office) -> Result<Vec<Section>, String> {
    let mut out = vec![Section::new(PARAGRAPHS, String::new())];
    for part in [
        "word/document.xml",
        "word/footnotes.xml",
        "word/endnotes.xml",
    ] {
        let source = match file.text(part) {
            Ok(source) => source,
            Err(error) if part == "word/document.xml" => return Err(error),
            Err(_) => continue,
        };
        if part != "word/document.xml" {
            out.push(Section::new("notes", String::new()));
        }
        let (mut in_text, mut skip, mut cells) = (false, 0, 0);
        let (mut line, mut heading) = (String::new(), false);
        markup(&source, |piece| match piece {
            // The same text again, for older programs.
            Markup::Open {
                name: "Fallback",
                empty: false,
                ..
            } => skip += 1,
            Markup::Close("Fallback") => skip -= 1,
            _ if skip > 0 => {}
            Markup::Open {
                name: "t", empty, ..
            } => in_text = !empty,
            Markup::Close("t") => in_text = false,
            Markup::Text(text) if in_text => line.push_str(&unescape(text)),
            Markup::Open { name: "tab", .. } => line.push('\t'),
            Markup::Open {
                name: "br" | "cr", ..
            } => line.push('\n'),
            Markup::Open {
                name: "pStyle",
                attributes,
                ..
            } => {
                let style = attribute(attributes, "val").unwrap_or_default();
                heading = style.starts_with("Heading") || style == "Title";
            }
            Markup::Open {
                name: "tc",
                empty: false,
                ..
            } => cells += 1,
            Markup::Close("tc") => {
                cells -= 1;
                line.push_str(" | ");
            }
            Markup::Close("p") if cells > 0 => line.push(' '),
            Markup::Close("p" | "tr") => {
                let text = std::mem::take(&mut line);
                let text = text.trim_end_matches([' ', '|']);
                if std::mem::take(&mut heading) && !text.trim().is_empty() {
                    out.push(Section::new(under(text), String::new()));
                }
                if let Some(section) = out.last_mut() {
                    section.text.push_str(text);
                    section.text.push('\n');
                }
            }
            _ => {}
        });
    }
    Ok(out)
}

/// Where the text under a heading is.
fn under(heading: &str) -> String {
    let words = heading.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = words.chars().take(80).collect();
    format!("\"{short}\"")
}

/// Excel: each sheet as a table, a row a line.
fn sheets(file: &mut Office) -> Result<Vec<Section>, String> {
    let mut strings: Vec<String> = Vec::new();
    if let Ok(source) = file.text("xl/sharedStrings.xml") {
        let (mut in_text, mut phonetic) = (false, false);
        markup(&source, |piece| match piece {
            Markup::Open { name: "si", .. } => strings.push(String::new()),
            Markup::Open {
                name: "rPh", empty, ..
            } => phonetic = !empty,
            Markup::Close("rPh") => phonetic = false,
            Markup::Open {
                name: "t", empty, ..
            } => in_text = !empty,
            Markup::Close("t") => in_text = false,
            Markup::Text(text) if in_text && !phonetic => {
                if let Some(last) = strings.last_mut() {
                    last.push_str(&unescape(text));
                }
            }
            _ => {}
        });
    }
    let mut targets = std::collections::HashMap::new();
    markup(&file.text("xl/_rels/workbook.xml.rels")?, |piece| {
        if let Markup::Open {
            name: "Relationship",
            attributes,
            ..
        } = piece
        {
            if let (Some(id), Some(target)) =
                (attribute(attributes, "Id"), attribute(attributes, "Target"))
            {
                let target = match target.strip_prefix('/') {
                    Some(whole) => whole.to_string(),
                    None => format!("xl/{target}"),
                };
                targets.insert(id, target);
            }
        }
    });
    let mut names = Vec::new();
    markup(&file.text("xl/workbook.xml")?, |piece| {
        if let Markup::Open {
            name: "sheet",
            attributes,
            ..
        } = piece
        {
            names.push((
                attribute(attributes, "name").unwrap_or_default(),
                attribute(attributes, "id").unwrap_or_default(),
            ));
        }
    });
    let mut out = Vec::new();
    for (name, id) in names {
        let Some(source) = targets.get(&id).and_then(|path| file.text(path).ok()) else {
            continue;
        };
        let mut text = String::new();
        let (mut row, mut cell, mut kind) = (Vec::<String>::new(), String::new(), String::new());
        let mut in_value = false;
        markup(&source, |piece| match piece {
            Markup::Open {
                name: "c",
                attributes,
                ..
            } => {
                kind = attribute(attributes, "t").unwrap_or_default();
                cell.clear();
            }
            Markup::Open {
                name: "v" | "t",
                empty,
                ..
            } => in_value = !empty,
            Markup::Close("v" | "t") => in_value = false,
            Markup::Text(value) if in_value => cell.push_str(&unescape(value)),
            Markup::Close("c") => {
                let value = std::mem::take(&mut cell);
                row.push(match kind.as_str() {
                    "s" => value
                        .trim()
                        .parse::<usize>()
                        .ok()
                        .and_then(|n| strings.get(n).cloned())
                        .unwrap_or_default(),
                    "b" => if value.trim() == "1" { "TRUE" } else { "FALSE" }.to_string(),
                    _ => value,
                });
            }
            Markup::Close("row") => {
                table_row(&mut text, &mut row);
            }
            _ => {}
        });
        out.push(Section {
            table: true,
            ..Section::new(format!("sheet \"{name}\""), text)
        });
    }
    Ok(out)
}

fn table_row(text: &mut String, row: &mut Vec<String>) {
    let line = std::mem::take(row)
        .iter()
        .map(|value| value.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>()
        .join(" | ");
    let line = line.trim_end_matches([' ', '|']);
    if !line.is_empty() {
        text.push_str(line);
        text.push('\n');
    }
}

/// PowerPoint: each slide.
fn slides(file: &mut Office) -> Result<Vec<Section>, String> {
    let mut numbers: Vec<u32> = file
        .0
        .file_names()
        .filter_map(|name| {
            name.ok()?
                .strip_prefix("ppt/slides/slide")?
                .strip_suffix(".xml")?
                .parse()
                .ok()
        })
        .collect();
    numbers.sort_unstable();
    let mut out = Vec::new();
    let mut length = 0;
    for number in numbers {
        if length > MAX_TEXT {
            break;
        }
        let source = file.text(&format!("ppt/slides/slide{number}.xml"))?;
        let (mut text, mut in_text) = (String::new(), false);
        markup(&source, |piece| match piece {
            Markup::Open {
                name: "t", empty, ..
            } => in_text = !empty,
            Markup::Close("t") => in_text = false,
            Markup::Text(piece) if in_text => text.push_str(&unescape(piece)),
            Markup::Close("p") | Markup::Open { name: "br", .. } => text.push('\n'),
            Markup::Close("tc") => text.push_str("| "),
            _ => {}
        });
        length += text.len();
        out.push(Section::new(format!("slide {number}"), text));
    }
    Ok(out)
}

/// OpenDocument: a text's headings, a spreadsheet's sheets or a
/// presentation's slides.
fn open_document(source: &str) -> Vec<Section> {
    let mut out = vec![Section::new(PARAGRAPHS, String::new())];
    let (mut line, mut row) = (String::new(), Vec::<String>::new());
    let (mut paragraphs, mut cells, mut slide) = (0, 0, 0);
    let (mut sheet, mut spreadsheet) = (false, false);
    markup(source, |piece| match piece {
        Markup::Open {
            name: "spreadsheet",
            ..
        } => spreadsheet = true,
        Markup::Open {
            name: "page",
            empty: false,
            ..
        } => {
            slide += 1;
            out.push(Section::new(format!("slide {slide}"), String::new()));
        }
        Markup::Open {
            name: "table",
            attributes,
            empty: false,
        } if spreadsheet => {
            sheet = true;
            let name = attribute(attributes, "name").unwrap_or_default();
            out.push(Section {
                table: true,
                ..Section::new(format!("sheet \"{name}\""), String::new())
            });
        }
        Markup::Open {
            name: "p" | "h",
            empty: false,
            ..
        } => paragraphs += 1,
        Markup::Open {
            name: "tab" | "s", ..
        } if paragraphs > 0 => line.push(' '),
        Markup::Open {
            name: "line-break", ..
        } => line.push('\n'),
        Markup::Text(text) if paragraphs > 0 => line.push_str(&unescape(text)),
        Markup::Open {
            name: "table-cell",
            empty,
            ..
        } => {
            if empty {
                row.push(String::new());
            } else {
                cells += 1;
            }
        }
        Markup::Close("table-cell") => {
            cells -= 1;
            row.push(std::mem::take(&mut line));
        }
        Markup::Close("table-row") => {
            if let Some(section) = out.last_mut() {
                table_row(&mut section.text, &mut row);
            }
        }
        Markup::Close(name @ ("p" | "h")) => {
            paragraphs -= 1;
            if cells > 0 {
                line.push(' ');
                return;
            }
            let text = std::mem::take(&mut line);
            if name == "h" && slide == 0 && !sheet && !text.trim().is_empty() {
                out.push(Section::new(under(&text), String::new()));
            }
            if let Some(section) = out.last_mut() {
                section.text.push_str(&text);
                section.text.push('\n');
            }
        }
        _ => {}
    });
    out
}

// -------------------------------------------------------------- markup

#[derive(Debug, PartialEq)]
enum Markup<'a> {
    /// `name` without its prefix (`w:p` is `p`).
    Open {
        name: &'a str,
        attributes: &'a str,
        empty: bool,
    },
    Close(&'a str),
    /// As written: [`unescape`] it.
    Text(&'a str),
}

fn local(name: &str) -> &str {
    name.rsplit_once(':').map_or(name, |(_, name)| name)
}

/// Go through XML (or HTML) piece by piece. What is not well-formed is
/// taken as text or left out; it always ends.
fn markup<'a>(source: &'a str, mut on: impl FnMut(Markup<'a>)) {
    let mut rest = source;
    while !rest.is_empty() {
        let Some(at) = rest.find('<') else {
            on(Markup::Text(rest));
            return;
        };
        if at > 0 {
            on(Markup::Text(&rest[..at]));
            rest = &rest[at..];
        }
        let skip = |end: &str| rest.find(end).map_or("", |n| &rest[n + end.len()..]);
        if rest.starts_with("<!--") {
            rest = skip("-->");
            continue;
        }
        if let Some(data) = rest.strip_prefix("<![CDATA[") {
            on(Markup::Text(
                &data[..data.find("]]>").unwrap_or(data.len())],
            ));
            rest = skip("]]>");
            continue;
        }
        if rest.starts_with("<!") || rest.starts_with("<?") {
            rest = skip(">");
            continue;
        }
        let tag = &rest[1..];
        if !tag.starts_with(|c: char| c.is_alphabetic() || c == '/' || c == '_') {
            on(Markup::Text("<"));
            rest = tag;
            continue;
        }
        // Its end: a ">" outside quotes.
        let mut quote = None;
        let end = tag.char_indices().find_map(|(n, c)| {
            match quote {
                Some(open) if c == open => quote = None,
                Some(_) => {}
                None if c == '>' => return Some(n),
                None if c == '"' || c == '\'' => quote = Some(c),
                None => {}
            }
            None
        });
        let Some(end) = end.or_else(|| tag.find('>')) else {
            return;
        };
        let inner = &tag[..end];
        rest = &tag[end + 1..];
        if let Some(name) = inner.strip_prefix('/') {
            on(Markup::Close(local(name.trim())));
            continue;
        }
        let empty = inner.ends_with('/');
        let inner = inner.trim_end_matches('/');
        let (name, attributes) = inner
            .split_once(|c: char| c.is_whitespace())
            .unwrap_or((inner, ""));
        on(Markup::Open {
            name: local(name),
            attributes,
            empty,
        });
    }
}

/// An attribute's value, by its name without the prefix.
fn attribute(attributes: &str, wanted: &str) -> Option<String> {
    let mut rest = attributes;
    while let Some((name, after)) = rest.split_once('=') {
        let after = after.trim_start();
        let quote = after.chars().next().filter(|c| matches!(c, '"' | '\''))?;
        let (value, next) = after[1..].split_once(quote)?;
        if local(name.trim()) == wanted {
            return Some(unescape(value));
        }
        rest = next;
    }
    None
}

fn unescape(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let end = rest.char_indices().take(12).find(|(_, c)| *c == ';');
        let found = end.and_then(|(end, _)| {
            let name = &rest[1..end];
            let c = match name {
                "amp" => '&',
                "lt" => '<',
                "gt" => '>',
                "quot" => '"',
                "apos" => '\'',
                "nbsp" => ' ',
                "ndash" => '–',
                "mdash" => '—',
                "hellip" => '…',
                "lsquo" => '‘',
                "rsquo" => '’',
                "ldquo" => '“',
                "rdquo" => '”',
                "euro" => '€',
                "copy" => '©',
                _ => {
                    let number = name.strip_prefix('#')?;
                    let code = match number.strip_prefix(['x', 'X']) {
                        Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                        None => number.parse().ok()?,
                    };
                    char::from_u32(code)?
                }
            };
            Some((c, end + 1))
        });
        match found {
            Some((c, length)) => {
                out.push(c);
                rest = &rest[length..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// A web page without its scripts and styles: what is in them is no markup.
fn without_scripts(source: &str) -> String {
    let lower = source.to_ascii_lowercase();
    let mut out = String::with_capacity(source.len());
    let mut at = 0;
    while let Some((start, name)) = ["script", "style"]
        .iter()
        .filter_map(|name| Some((at + lower[at..].find(&format!("<{name}"))?, name)))
        .min()
    {
        out.push_str(&source[at..start]);
        let end = format!("</{name}");
        let Some(close) = lower[start..].find(&end) else {
            return out;
        };
        at = start + close + end.len();
        at += lower[at..].find('>').map_or(lower.len() - at, |n| n + 1);
    }
    out.push_str(&source[at..]);
    out
}

/// A web page's text: scripts and styles left out, blocks on their own lines.
pub(super) fn html_text(source: &str) -> String {
    let (mut out, mut hidden) = (String::new(), None::<String>);
    let source = without_scripts(source);
    markup(&source, |piece| match piece {
        Markup::Open { name, empty, .. } => {
            let name = name.to_ascii_lowercase();
            if hidden.is_none()
                && !empty
                && matches!(name.as_str(), "svg" | "noscript" | "template")
            {
                hidden = Some(name);
            } else if matches!(
                name.as_str(),
                "br" | "p"
                    | "div"
                    | "li"
                    | "tr"
                    | "h1"
                    | "h2"
                    | "h3"
                    | "h4"
                    | "h5"
                    | "h6"
                    | "pre"
                    | "section"
                    | "article"
                    | "table"
                    | "ul"
                    | "ol"
                    | "blockquote"
                    | "title"
            ) {
                out.push('\n');
            } else if matches!(name.as_str(), "td" | "th") {
                out.push_str(" | ");
            }
        }
        Markup::Close(name) => {
            let name = name.to_ascii_lowercase();
            if hidden.as_deref() == Some(name.as_str()) {
                hidden = None;
            } else if matches!(
                name.as_str(),
                "p" | "div" | "li" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "title" | "table"
            ) {
                out.push('\n');
            }
        }
        Markup::Text(text) if hidden.is_none() => {
            let text = unescape(text);
            if text.starts_with(char::is_whitespace) {
                out.push(' ');
            }
            out.push_str(&text.split_whitespace().collect::<Vec<_>>().join(" "));
            if text.ends_with(char::is_whitespace) {
                out.push(' ');
            }
        }
        Markup::Text(_) => {}
    });
    clean(&out).trim_start_matches('\n').to_string()
}

/// A text file's characters: UTF-8, UTF-16 with its mark, or Latin-1.
fn decode(bytes: &[u8]) -> Result<String, String> {
    let wide = |bytes: &[u8], read: fn([u8; 2]) -> u16| {
        let units: Vec<u16> = bytes.as_chunks::<2>().0.iter().map(|b| read(*b)).collect();
        String::from_utf16_lossy(&units)
    };
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return Ok(String::from_utf8_lossy(rest).into_owned());
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return Ok(wide(rest, u16::from_le_bytes));
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return Ok(wide(rest, u16::from_be_bytes));
    }
    if bytes.contains(&0) {
        return Err("it is not a text file".into());
    }
    Ok(match std::str::from_utf8(bytes) {
        Ok(text) => text.to_string(),
        Err(_) => bytes.iter().map(|b| char::from(*b)).collect(),
    })
}

/// Without control characters, spaces at the ends of lines, and more than
/// one empty line in a row inside the text.
fn clean(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for line in text.replace("\r\n", "\n").split(['\n', '\r', '\u{c}']) {
        let line: String = line
            .chars()
            .filter(|c| !c.is_control() || *c == '\t')
            .collect();
        out.push_str(line.trim_end());
        out.push('\n');
    }
    out.truncate(out.trim_end().len());
    out
}
