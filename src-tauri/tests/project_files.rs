use base64::{engine::general_purpose::STANDARD, Engine};
use oil_git_lib::git::{Git, LineOriginRequest, DIFF_LIMIT};
use std::{fs, path::PathBuf};
use tempfile::TempDir;

struct Repo {
    _temp: TempDir,
    path: PathBuf,
    git: Git,
}

impl Repo {
    fn new() -> Self {
        let temp = TempDir::new().unwrap();
        let path = dunce::canonicalize(temp.path()).unwrap();
        let git = Git::discover().unwrap().0;
        let repo = Self {
            _temp: temp,
            path,
            git,
        };
        repo.cmd(&["init", "-b", "main"]);
        repo.cmd(&["config", "user.name", "Alice"]);
        repo.cmd(&["config", "user.email", "alice@example.invalid"]);
        repo
    }

    fn cmd(&self, args: &[&str]) -> String {
        self.git.text(&self.path, args, false).unwrap()
    }

    fn write(&self, relative: &str, bytes: &[u8]) {
        let target = self.path.join(relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(target, bytes).unwrap();
    }

    fn commit(&self, message: &str) -> String {
        self.cmd(&["add", "."]);
        self.cmd(&["commit", "-m", message]);
        self.cmd(&["rev-parse", "HEAD"])
    }
}

fn png() -> Vec<u8> {
    STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV1cAAAAASUVORK5CYII=")
        .unwrap()
}

#[test]
fn project_files_discovers_tracked_and_untracked_and_excludes_ignored_and_git_dir() {
    let repo = Repo::new();
    repo.write(".gitignore", b"ignored.log\nbuild/\n");
    repo.write("README.md", b"# Oil Git\n");
    repo.write("src/app.ts", b"export const v = 1;\n");
    repo.write("src/中文 文件.txt", b"hello\n");
    repo.commit("initial");

    repo.write("untracked/note.md", b"draft\n");
    repo.write("ignored.log", b"secret\n");
    repo.write("build/output.js", b"bundle\n");

    let index_before = fs::read(repo.path.join(".git/index")).unwrap();
    let config_before = fs::read(repo.path.join(".git/config")).unwrap();

    let list = repo.git.project_files(&repo.path).unwrap();
    assert!(!list.truncated);
    assert_eq!(
        list.files,
        vec![
            ".gitignore",
            "README.md",
            "src/app.ts",
            "src/中文 文件.txt",
            "untracked/note.md",
        ]
    );
    assert!(!list
        .files
        .iter()
        .any(|p| p == ".git" || p.starts_with(".git/")));
    assert!(!list.files.iter().any(|p| p.contains("ignored.log")));
    assert!(!list.files.iter().any(|p| p.starts_with("build/")));

    assert_eq!(
        fs::read(repo.path.join(".git/index")).unwrap(),
        index_before
    );
    assert_eq!(
        fs::read(repo.path.join(".git/config")).unwrap(),
        config_before
    );
}

#[test]
fn project_files_deduplicates_conflicted_multi_stage_entries() {
    let repo = Repo::new();
    repo.write("shared.txt", b"base\n");
    repo.commit("base");
    repo.cmd(&["checkout", "-b", "feature"]);
    repo.write("shared.txt", b"feature\n");
    repo.commit("feature");
    repo.cmd(&["checkout", "main"]);
    repo.write("shared.txt", b"main\n");
    repo.commit("main");
    let _ = repo.git.text(&repo.path, &["merge", "feature"], true);

    let list = repo.git.project_files(&repo.path).unwrap();
    assert_eq!(
        list.files
            .iter()
            .filter(|p| p.as_str() == "shared.txt")
            .count(),
        1
    );
}

#[test]
fn file_content_reads_text_utf16_media_binary_lfs_and_truncates_safely() {
    let repo = Repo::new();
    repo.write("docs/guide.md", "第一行\n第二行\n".as_bytes());
    let mut utf16 = vec![0xff, 0xfe];
    for unit in "UTF16 文本\n".encode_utf16() {
        utf16.extend(unit.to_le_bytes());
    }
    repo.write("utf16.txt", &utf16);
    repo.write("logo.png", &png());
    repo.write(
        "icon.svg",
        b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"8\" height=\"8\"></svg>",
    );
    repo.write("blob.bin", &[0x00, 0x01, 0x02, 0xff, 0xfe]);
    let pointer = format!(
        "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize 12345\n",
        "a".repeat(64)
    );
    repo.write("asset.lfs", pointer.as_bytes());
    let large = "汉".repeat(DIFF_LIMIT / 3 + 200);
    repo.write("large.txt", large.as_bytes());
    repo.commit("add fixtures");

    let text = repo.git.file_content(&repo.path, "docs/guide.md").unwrap();
    assert!(!text.binary);
    assert!(!text.truncated);
    assert_eq!(text.text.as_deref(), Some("第一行\n第二行\n"));
    assert!(text.preview.is_none());

    let encoded = repo.git.file_content(&repo.path, "utf16.txt").unwrap();
    assert!(!encoded.binary);
    assert_eq!(encoded.encoding.as_deref(), Some("UTF-16 LE"));
    assert_eq!(encoded.text.as_deref(), Some("UTF16 文本\n"));

    let image = repo.git.file_content(&repo.path, "logo.png").unwrap();
    assert!(image.binary);
    let preview = image.preview.unwrap();
    assert_eq!(preview.kind, "image");
    assert_eq!(preview.mime, "image/png");
    assert_eq!(preview.width, Some(1));
    assert!(preview.data_url.is_some());

    let svg = repo.git.file_content(&repo.path, "icon.svg").unwrap();
    assert_eq!(svg.preview.as_ref().unwrap().mime, "image/svg+xml");
    assert!(svg.text.as_deref().unwrap().contains("<svg"));

    let binary = repo.git.file_content(&repo.path, "blob.bin").unwrap();
    assert!(binary.binary);
    assert!(binary.text.is_none());
    let bin_preview = binary.preview.unwrap();
    assert_eq!(bin_preview.kind, "binary");
    assert_eq!(bin_preview.hex, "000102fffe");

    let lfs = repo.git.file_content(&repo.path, "asset.lfs").unwrap();
    let lfs_info = lfs.lfs.unwrap();
    assert_eq!(lfs_info.size, 12345);
    assert_eq!(lfs_info.oid, "a".repeat(64));

    let truncated = repo.git.file_content(&repo.path, "large.txt").unwrap();
    assert!(!truncated.binary);
    assert!(truncated.truncated);
    assert_eq!(truncated.size, large.len() as u64);
    assert!(truncated.text.as_ref().unwrap().len() <= DIFF_LIMIT);
    assert!(truncated.text.as_ref().unwrap().starts_with("汉汉汉"));
}

#[test]
fn file_content_rejects_unsafe_paths_missing_files_directories_and_symlinks() {
    let repo = Repo::new();
    repo.write("src/ok.txt", b"ok\n");
    repo.commit("init");

    for bad in [
        "",
        "../outside.txt",
        "/etc/passwd",
        ".git/config",
        "./.git/config",
        ".GIT/config",
        ".git\\config",
        "sub/.git/config",
        "a\0b",
    ] {
        let err = match repo.git.file_content(&repo.path, bad) {
            Ok(_) => panic!("expected error for path {bad:?}"),
            Err(err) => err,
        };
        assert_eq!(err.kind, "invalid", "unexpected kind for {bad:?}");
    }

    let missing = match repo.git.file_content(&repo.path, "src/missing.txt") {
        Ok(_) => panic!("expected missing error"),
        Err(err) => err,
    };
    assert_eq!(missing.kind, "missing");

    let dir = match repo.git.file_content(&repo.path, "src") {
        Ok(_) => panic!("expected invalid error for directory"),
        Err(err) => err,
    };
    assert_eq!(dir.kind, "invalid");

    #[cfg(unix)]
    {
        let outside = TempDir::new().unwrap();
        let secret = outside.path().join("secret.txt");
        fs::write(&secret, b"top-secret").unwrap();
        std::os::unix::fs::symlink(&secret, repo.path.join("escape.txt")).unwrap();
        let err = match repo.git.file_content(&repo.path, "escape.txt") {
            Ok(_) => panic!("expected symlink rejection"),
            Err(err) => err,
        };
        assert_eq!(err.kind, "symlink");
    }
}

#[test]
fn path_scoped_history_rewrites_parents_supports_directories_and_paginates() {
    let repo = Repo::new();
    repo.write("src/a.ts", b"v1\n");
    repo.write("docs/readme.md", b"doc1\n");
    let c1 = repo.commit("c1: init a and doc");

    repo.write("docs/readme.md", b"doc2\n");
    let _c2 = repo.commit("c2: doc only");

    repo.write("src/a.ts", b"v2\n");
    let c3 = repo.commit("c3: update a");

    repo.write("src/b.ts", b"b1\n");
    let c4 = repo.commit("c4: add b");

    let snapshot = repo.git.snapshot(&repo.path).unwrap();

    // Single file history skips c2 and c4, and links c3 directly to c1 via --parents.
    let file_hist = repo
        .git
        .history_for_path(
            &repo.path,
            "all",
            0,
            &snapshot.history_revision,
            Some("src/a.ts"),
        )
        .unwrap();
    assert!(!file_hist.has_more);
    let hashes: Vec<_> = file_hist.commits.iter().map(|c| c.hash.as_str()).collect();
    assert_eq!(hashes, vec![c3.as_str(), c1.as_str()]);
    assert_eq!(file_hist.commits[0].parents, vec![c1.clone()]);
    assert!(file_hist.commits[1].parents.is_empty());

    // Directory history (with or without trailing slash) covers c4, c3, c1 (skipping c2).
    let dir_hist = repo
        .git
        .history_for_path(
            &repo.path,
            "all",
            0,
            &snapshot.history_revision,
            Some("src/"),
        )
        .unwrap();
    let dir_hashes: Vec<_> = dir_hist.commits.iter().map(|c| c.hash.as_str()).collect();
    assert_eq!(dir_hashes, vec![c4.as_str(), c3.as_str(), c1.as_str()]);
    assert_eq!(dir_hist.commits[0].parents, vec![c3.clone()]);
    assert_eq!(dir_hist.commits[1].parents, vec![c1.clone()]);

    // Untracked path returns empty commit list cleanly.
    let untracked = repo
        .git
        .history_for_path(
            &repo.path,
            "all",
            0,
            &snapshot.history_revision,
            Some("never-committed.txt"),
        )
        .unwrap();
    assert!(untracked.commits.is_empty());
    assert!(!untracked.has_more);

    // Unsafe paths are rejected.
    let bad = match repo.git.history_for_path(
        &repo.path,
        "all",
        0,
        &snapshot.history_revision,
        Some("../escape"),
    ) {
        Ok(_) => panic!("expected invalid path error"),
        Err(err) => err,
    };
    assert_eq!(bad.kind, "invalid");

    // Preferred path auto-selects matching file (or directory child) in commit_view.
    let view_exact = repo
        .git
        .commit_view_with_preference(
            &repo.path,
            &c1,
            None,
            Some("src/a.ts"),
            Some(&snapshot.history_revision),
        )
        .unwrap();
    assert_eq!(view_exact.file_path.as_deref(), Some("src/a.ts"));

    let view_dir = repo
        .git
        .commit_view_with_preference(
            &repo.path,
            &c1,
            None,
            Some("src"),
            Some(&snapshot.history_revision),
        )
        .unwrap();
    assert_eq!(view_dir.file_path.as_deref(), Some("src/a.ts"));

    let view_fallback = repo
        .git
        .commit_view_with_preference(
            &repo.path,
            &c4,
            None,
            Some("docs/readme.md"),
            Some(&snapshot.history_revision),
        )
        .unwrap();
    assert_eq!(view_fallback.file_path.as_deref(), Some("src/b.ts"));

    // Line attribution works on unmodified tracked files in "file" mode.
    let origin = repo
        .git
        .line_origin(
            &repo.path,
            &LineOriginRequest {
                mode: "file".into(),
                path: "src/a.ts".into(),
                side: "after".into(),
                line: 1,
                commit: None,
                history_revision: None,
                changes_revision: Some(snapshot.changes_revision),
            },
        )
        .unwrap();
    assert_eq!(origin.hash.as_deref(), Some(c3.as_str()));
    assert_eq!(origin.author, "Alice");
}

#[test]
fn path_scoped_history_paginates_without_dropping_boundary_parent() {
    let repo = Repo::new();
    for i in 0..105 {
        repo.write("tracked.txt", format!("line {i}\n").as_bytes());
        repo.commit(&format!("commit {i}"));
    }
    let snapshot = repo.git.snapshot(&repo.path).unwrap();
    let page1 = repo
        .git
        .history_for_path(
            &repo.path,
            "HEAD",
            0,
            &snapshot.history_revision,
            Some("tracked.txt"),
        )
        .unwrap();
    assert_eq!(page1.commits.len(), 100);
    assert!(page1.has_more);
    // Boundary commit must still reference its parent so graph renders a pending edge, not a root.
    assert_eq!(page1.commits.last().unwrap().parents.len(), 1);

    let page2 = repo
        .git
        .history_for_path(
            &repo.path,
            "HEAD",
            100,
            &snapshot.history_revision,
            Some("tracked.txt"),
        )
        .unwrap();
    assert_eq!(page2.commits.len(), 5);
    assert!(!page2.has_more);
    assert_eq!(
        page1.commits.last().unwrap().parents[0],
        page2.commits[0].hash
    );
    assert!(page2.commits.last().unwrap().parents.is_empty());
}

#[test]
fn special_filenames_with_leading_dash_and_glob_chars_work_across_all_read_apis() {
    let repo = Repo::new();
    repo.write("-flag.txt", b"dash line 1\n");
    repo.write("[a].txt", b"glob line 1\n");
    let c1 = repo.commit("add special filenames");
    repo.write("other.txt", b"other\n");
    let _c2 = repo.commit("other change");

    let list = repo.git.project_files(&repo.path).unwrap();
    assert!(list.files.contains(&"-flag.txt".to_string()));
    assert!(list.files.contains(&"[a].txt".to_string()));

    let dash_content = repo.git.file_content(&repo.path, "-flag.txt").unwrap();
    assert_eq!(dash_content.text.as_deref(), Some("dash line 1\n"));
    let glob_content = repo.git.file_content(&repo.path, "[a].txt").unwrap();
    assert_eq!(glob_content.text.as_deref(), Some("glob line 1\n"));

    let snapshot = repo.git.snapshot(&repo.path).unwrap();
    let dash_hist = repo
        .git
        .history_for_path(
            &repo.path,
            "HEAD",
            0,
            &snapshot.history_revision,
            Some("-flag.txt"),
        )
        .unwrap();
    assert_eq!(dash_hist.commits.len(), 1);
    assert_eq!(dash_hist.commits[0].hash, c1);

    let glob_hist = repo
        .git
        .history_for_path(
            &repo.path,
            "HEAD",
            0,
            &snapshot.history_revision,
            Some("[a].txt"),
        )
        .unwrap();
    assert_eq!(glob_hist.commits.len(), 1);
    assert_eq!(glob_hist.commits[0].hash, c1);

    for name in ["-flag.txt", "[a].txt"] {
        let origin = repo
            .git
            .line_origin(
                &repo.path,
                &LineOriginRequest {
                    mode: "file".into(),
                    path: name.into(),
                    side: "after".into(),
                    line: 1,
                    commit: None,
                    history_revision: None,
                    changes_revision: Some(snapshot.changes_revision.clone()),
                },
            )
            .unwrap();
        assert_eq!(origin.hash.as_deref(), Some(c1.as_str()));
        assert_eq!(origin.author, "Alice");
    }
}
