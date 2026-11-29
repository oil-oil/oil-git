//! Read-only project file discovery and single-file snapshot reading.
//! Never writes to the repository, index, config, or LFS store.
use super::file_preview::{build_side, media_type, read_limit, PreviewSide, HEX_LIMIT};
use super::*;

const PROJECT_FILES_LIMIT: usize = 50_000;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileList {
    pub files: Vec<String>,
    pub truncated: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: String,
    pub size: u64,
    pub text: Option<String>,
    pub truncated: bool,
    pub binary: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<PreviewSide>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lfs: Option<LfsPointer>,
}

fn is_git_metadata_path(path: &str) -> bool {
    path.split(['/', '\\'])
        .any(|segment| segment.eq_ignore_ascii_case(".git"))
        || Path::new(path).components().any(|component| {
            matches!(
                component,
                std::path::Component::Normal(name) if name.to_string_lossy().eq_ignore_ascii_case(".git")
            )
        })
}

fn decode_text_bytes(bytes: &[u8], truncated: bool) -> Option<(String, Option<&'static str>)> {
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let le = bytes[0] == 0xff;
        let encoding = if le { "UTF-16 LE" } else { "UTF-16 BE" };
        let body = &bytes[2..];
        let even_len = if truncated {
            body.len() & !1
        } else {
            if !body.len().is_multiple_of(2) {
                return None;
            }
            body.len()
        };
        let units: Vec<u16> = body[..even_len]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| {
                if le {
                    u16::from_le_bytes([pair[0], pair[1]])
                } else {
                    u16::from_be_bytes([pair[0], pair[1]])
                }
            })
            .collect();
        let text = match String::from_utf16(&units) {
            Ok(text) => text,
            Err(_) if truncated && !units.is_empty() => {
                // Drop a trailing lone high surrogate split across the cap boundary.
                String::from_utf16(&units[..units.len() - 1]).ok()?
            }
            Err(_) => return None,
        };
        if has_binary_control(&text) {
            return None;
        }
        return Some((text, Some(encoding)));
    }
    if bytes.contains(&0) {
        return None;
    }
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) if truncated && error.error_len().is_none() => {
            std::str::from_utf8(&bytes[..error.valid_up_to()]).ok()?
        }
        Err(_) => return None,
    };
    if has_binary_control(text) {
        return None;
    }
    Some((text.trim_start_matches('\u{feff}').into(), None))
}

fn has_binary_control(text: &str) -> bool {
    text.chars()
        .any(|c| c == '\0' || (c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\x0c')))
}

impl Git {
    pub fn project_files(&self, repo: &Path) -> Result<ProjectFileList> {
        self.reject_partial_clone(repo)?;
        let out = self.run(
            repo,
            &[
                "-c",
                "core.quotepath=false",
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
            ],
            READ_LIMIT,
            false,
        )?;
        let mut truncated = out.truncated;
        let raw = if out.truncated {
            match out.bytes.iter().rposition(|byte| *byte == 0) {
                Some(last_nul) => &out.bytes[..last_nul],
                None => &[],
            }
        } else {
            out.bytes.as_slice()
        };
        let mut files: Vec<String> = raw
            .split(|byte| *byte == 0)
            .filter(|entry| !entry.is_empty())
            .map(|entry| String::from_utf8_lossy(entry).replace('\\', "/"))
            .filter(|path| !is_git_metadata_path(path) && validate_relative(path).is_ok())
            .collect();
        files.sort();
        files.dedup();
        if files.len() > PROJECT_FILES_LIMIT {
            files.truncate(PROJECT_FILES_LIMIT);
            truncated = true;
        }
        Ok(ProjectFileList { files, truncated })
    }

    pub fn file_content(&self, repo: &Path, path: &str) -> Result<FileContent> {
        self.reject_partial_clone(repo)?;
        if is_git_metadata_path(path) {
            return Err(Error::new("invalid", "文件路径无效。"));
        }
        let target = safe_file(repo, path)?;
        let mut file = match fs::File::open(&target) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(Error::new("missing", "文件不存在或已被删除。"));
            }
            Err(error) => return Err(error.into()),
        };
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(Error::new(
                "invalid",
                "这个对象不是普通文件，无法预览内容。",
            ));
        }
        let size = metadata.len();
        let mut bytes = Vec::new();
        (&mut file).take(HEX_LIMIT as u64).read_to_end(&mut bytes)?;

        // Detect un-smudged Git LFS pointers on disk without invoking external filters.
        if size < 1024 && bytes.len() as u64 == size {
            let after = file.metadata()?;
            if size != after.len() || metadata.modified().ok() != after.modified().ok() {
                return Err(Error::new("changed", "文件在读取期间发生变化，请重试。"));
            }
            if crate::lfs::has_unsupported_extension(&bytes) {
                return Ok(FileContent {
                    path: path.into(),
                    size,
                    text: Some(String::from_utf8_lossy(&bytes).into_owned()),
                    truncated: false,
                    binary: false,
                    encoding: None,
                    note: Some("暂不支持含 Git LFS 扩展字段的指针文件。".into()),
                    note_key: Some("unsupportedLfsExtension".into()),
                    preview: None,
                    lfs: None,
                });
            }
            if let Some(pointer) = crate::lfs::parse_pointer(&bytes) {
                return Ok(FileContent {
                    path: path.into(),
                    size,
                    text: Some(String::from_utf8_lossy(&bytes).into_owned()),
                    truncated: false,
                    binary: false,
                    encoding: None,
                    note: None,
                    note_key: None,
                    preview: None,
                    lfs: Some(LfsPointer::from(pointer)),
                });
            }
        }

        if let Some((_, mime)) = media_type(path, &bytes) {
            let limit = read_limit(path, &bytes, size);
            if limit > bytes.len() {
                (&mut file)
                    .take((limit - bytes.len()) as u64)
                    .read_to_end(&mut bytes)?;
            }
            let after = file.metadata()?;
            if size != after.len() || metadata.modified().ok() != after.modified().ok() {
                return Err(Error::new("changed", "文件在读取期间发生变化，请重试。"));
            }
            let (svg_text, svg_truncated) = if mime == "image/svg+xml" {
                let text_truncated = bytes.len() > DIFF_LIMIT || size > DIFF_LIMIT as u64;
                let text_slice = &bytes[..bytes.len().min(DIFF_LIMIT)];
                let text = decode_text_bytes(text_slice, text_truncated).map(|(text, _)| text);
                (text, text_truncated)
            } else {
                (None, false)
            };
            let preview = build_side(path, size, bytes);
            return Ok(FileContent {
                path: path.into(),
                size,
                text: svg_text,
                truncated: svg_truncated,
                binary: true,
                encoding: None,
                note: None,
                note_key: None,
                preview: Some(preview),
                lfs: None,
            });
        }

        let target_read = DIFF_LIMIT + 1;
        if target_read > bytes.len() {
            (&mut file)
                .take((target_read - bytes.len()) as u64)
                .read_to_end(&mut bytes)?;
        }
        let after = file.metadata()?;
        if size != after.len() || metadata.modified().ok() != after.modified().ok() {
            return Err(Error::new("changed", "文件在读取期间发生变化，请重试。"));
        }

        let truncated = bytes.len() > DIFF_LIMIT || size > DIFF_LIMIT as u64;
        bytes.truncate(DIFF_LIMIT);

        if let Some((text, encoding)) = decode_text_bytes(&bytes, truncated) {
            return Ok(FileContent {
                path: path.into(),
                size,
                text: Some(text),
                truncated,
                binary: false,
                encoding: encoding.map(str::to_owned),
                note: None,
                note_key: None,
                preview: None,
                lfs: None,
            });
        }

        let preview = build_side(path, size, bytes);
        Ok(FileContent {
            path: path.into(),
            size,
            text: None,
            truncated: false,
            binary: true,
            encoding: None,
            note: None,
            note_key: None,
            preview: Some(preview),
            lfs: None,
        })
    }
}
