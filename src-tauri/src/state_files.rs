use std::{fmt, fs, io::{self, Read, Write}, path::{Component, Path, PathBuf}};
use serde_json::Value;
use tempfile::NamedTempFile;

pub(crate) type Result<T> = std::result::Result<T, Error>;
const MAX_STATE_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug)]
pub(crate) struct Error {
    pub status: u16,
    pub message: String,
}

impl Error {
    pub fn new(status: u16, message: impl Into<String>) -> Self { Self { status, message: message.into() } }
    pub fn invalid(message: impl Into<String>) -> Self { Self::new(400, message) }
    pub fn missing() -> Self { Self::new(404, "记录不存在") }
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result { formatter.write_str(&self.message) }
}
impl std::error::Error for Error {}
impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        if error.kind() == io::ErrorKind::NotFound { Self::missing() }
        else { Self::new(500, "文件操作失败") }
    }
}
impl From<serde_json::Error> for Error {
    fn from(_: serde_json::Error) -> Self { Self::invalid("JSON 格式无效") }
}

pub(crate) fn text(value: &Value, key: &str) -> String { value[key].as_str().unwrap_or_default().to_owned() }
pub(crate) fn array(value: &Value) -> &[Value] { value.as_array().map(Vec::as_slice).unwrap_or_default() }
pub(crate) fn strings(value: &Value) -> Vec<String> {
    array(value).iter().filter_map(Value::as_str).map(str::to_owned).collect()
}
pub(crate) fn now() -> String { chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true) }

pub(crate) fn id(value: &str) -> Result<&str> {
    if value.is_empty() || value.trim() != value || value.encode_utf16().count() > 180 || !valid_name(value)
    { return Err(Error::invalid("ID 不能用作文件名")); }
    Ok(value)
}

fn valid_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let stem = lower.split('.').next().unwrap_or_default();
    let numbered_device = (stem.starts_with("com") || stem.starts_with("lpt"))
        && matches!(stem.get(3..), Some("0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"));
    !(name.ends_with([' ', '.']) || name.chars().any(|c| c.is_control() || ":/\\<>|?*\"".contains(c))
        || lower == ".env" || lower.starts_with(".env.") || numbered_device
        || matches!(stem, "con" | "prn" | "aux" | "nul" | "conin$" | "conout$"))
}

// State paths cannot follow workspace junctions or symlinks into another directory.
pub(crate) fn inside(root: &Path, rel: &Path) -> Result<PathBuf> {
    let mut current = root.to_path_buf();
    if !root.is_absolute() || rel.as_os_str().is_empty() {
        return Err(Error::invalid("文件路径无效"));
    }
    for part in rel.components() {
        let Component::Normal(name) = part else { return Err(Error::invalid("文件路径超出目录")); };
        if !name.to_str().is_some_and(valid_name) { return Err(Error::invalid("文件名不允许访问")); }
        current.push(name);
        match fs::symlink_metadata(&current) {
            Ok(meta) if is_link(&meta) => return Err(Error::invalid("文件路径不能经过链接")),
            Ok(_) => {},
            Err(err) if err.kind() == io::ErrorKind::NotFound => {},
            Err(err) => return Err(err.into()),
        }
    }
    Ok(current)
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    { meta.file_type().is_symlink() }
}

pub(crate) fn state_path(root: &Path, rel: impl AsRef<Path>) -> Result<PathBuf> {
    inside(root, &Path::new(".state").join(rel))
}

pub(crate) fn read_text(path: &Path, limit: u64) -> Result<String> {
    let meta = fs::symlink_metadata(path)?;
    if is_link(&meta) || !meta.is_file() || !path.file_name().and_then(|x| x.to_str()).is_some_and(valid_name) {
        return Err(Error::invalid("不允许读取该文件"));
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit { return Err(Error::invalid("文件超过大小限制")); }
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    String::from_utf8(bytes.to_vec()).map_err(|_| Error::invalid("文件不是有效的 UTF-8"))
}

pub(crate) fn read_json(path: &Path) -> Result<Value> { Ok(serde_json::from_str(&read_text(path, MAX_STATE_BYTES)?)?) }

pub(crate) fn optional_json(path: &Path, default: Value) -> Result<Value> {
    match read_json(path) {
        Err(error) if error.status == 404 => Ok(default),
        result => result,
    }
}

pub(crate) fn write_text(path: &Path, data: &str, replace: bool) -> Result<()> {
    let parent = path.parent().ok_or_else(|| Error::invalid("文件路径无效"))?;
    fs::create_dir_all(parent)?;
    let mut file = NamedTempFile::new_in(parent)?;
    file.write_all(data.as_bytes())?;
    file.as_file().sync_all()?;
    if replace {
        file.persist(path).map_err(|error| Error::from(error.error))?;
    } else {
        file.persist_noclobber(path).map_err(|error| {
            if error.error.kind() == io::ErrorKind::AlreadyExists { Error::new(409, "文件已存在") }
            else { error.error.into() }
        })?;
    }
    Ok(())
}

pub(crate) fn write_json(path: &Path, value: &Value) -> Result<()> {
    write_text(path, &format!("{}\n", serde_json::to_string_pretty(value)?), true)
}

pub(crate) fn delete_file(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        result => Ok(result?),
    }
}

pub(crate) fn merge(target: &mut Value, patch: &Value) {
    if let (Some(target), Some(patch)) = (target.as_object_mut(), patch.as_object()) {
        target.extend(patch.clone());
    }
}

pub(crate) fn managed_task_dir(root: &Path, subdirectory: &str) -> Result<PathBuf> {
    let resolved = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let is_read_only = |path: &Path| path.components().any(|part| {
        part.as_os_str().to_str().is_some_and(|name| {
            name.eq_ignore_ascii_case("doc-agent") || name.eq_ignore_ascii_case("aiclass-online")
        })
    });
    if is_read_only(root) || is_read_only(&resolved) {
        return Err(Error::new(403, "外部工作区文档为只读"));
    }
    inside(root, Path::new(subdirectory))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn round_trip_and_no_clobber() {
        let dir = tempfile::tempdir().unwrap();
        let file = state_path(dir.path(), "runs/example.json").unwrap();
        write_json(&file, &json!({"schema": 1, "text": "中文"})).unwrap();
        assert_eq!(read_json(&file).unwrap()["text"], "中文");
        assert_eq!(write_text(&file, "x", false).unwrap_err().status, 409);
        for path in ["../secret", ".env.prod", "file:stream", "NUL.json"] {
            assert!(inside(dir.path(), Path::new(path)).is_err());
        }
    }
}
