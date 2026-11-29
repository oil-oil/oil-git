import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { Icon } from "./Icon";
import { FileIcon } from "./FileIcon";
import { CopyButton } from "./CopyButton";
import { ReadStatus } from "./ReadStatus";
import { ErrorMessage } from "./ErrorMessage";
import { CodeLines } from "./CodeDiff";
import { LineAttribution } from "./LineAttribution";
import { SingleFilePreview, fileSize } from "./FilePreview";
import type {
  ConflictLine,
  DiffOrigin,
  FileContent,
  FileState,
  GitError,
} from "./types";
import { useI18n } from "./i18n";
import "./project-files.css";

const FILTER_RENDER_LIMIT = 200;

type ProjectTreeDirectory = {
  name: string;
  path: string;
  entries: ProjectTreeEntry[];
  directories: Map<string, ProjectTreeDirectory>;
};

type ProjectTreeEntry =
  | { kind: "file"; path: string; name: string }
  | { kind: "directory"; directory: ProjectTreeDirectory };

function compareNames(a: string, b: string) {
  return (
    a.localeCompare(b, undefined, { sensitivity: "base" }) ||
    (a < b ? -1 : a > b ? 1 : 0)
  );
}

function sortTree(directory: ProjectTreeDirectory) {
  directory.entries.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
    const leftName =
      left.kind === "directory" ? left.directory.name : left.name;
    const rightName =
      right.kind === "directory" ? right.directory.name : right.name;
    return compareNames(leftName, rightName);
  });
  for (const entry of directory.entries) {
    if (entry.kind === "directory") sortTree(entry.directory);
  }
}

function buildProjectTree(paths: string[]): ProjectTreeEntry[] {
  const root: ProjectTreeDirectory = {
    name: "",
    path: "",
    entries: [],
    directories: new Map(),
  };
  for (const path of paths) {
    const parts = path.split("/").filter(Boolean);
    if (!parts.length) continue;
    let current = root;
    for (const name of parts.slice(0, -1)) {
      let directory = current.directories.get(name);
      if (!directory) {
        directory = {
          name,
          path: current.path ? `${current.path}/${name}` : name,
          entries: [],
          directories: new Map(),
        };
        current.directories.set(name, directory);
        current.entries.push({ kind: "directory", directory });
      }
      current = directory;
    }
    current.entries.push({
      kind: "file",
      path,
      name: parts[parts.length - 1],
    });
  }
  sortTree(root);
  return root.entries;
}

function highlightMatch(text: string, needle: string): ReactNode {
  if (!needle) return text;
  const pattern = new RegExp(
    needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "gi",
  );
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > cursor) parts.push(text.slice(cursor, match.index));
    parts.push(<mark key={match.index}>{match[0]}</mark>);
    cursor = match.index + match[0].length;
  }
  if (!parts.length) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function statusBadge(state: FileState): { text: string; className: string } {
  if (state.conflict) return { text: "U", className: "conflict" };
  if (state.untracked) return { text: "U", className: "added" };
  const code = (
    state.xy[1]?.trim() ||
    state.xy[0]?.trim() ||
    "M"
  ).toUpperCase();
  return {
    text: code,
    className: code === "A" ? "added" : "",
  };
}

type ContextMenuState = {
  x: number;
  y: number;
  path: string;
  kind: "file" | "directory";
};

export function ProjectFilesSidebar({
  files,
  truncated,
  loaded,
  loading,
  error,
  requestKey,
  onRetry,
  changesByPath,
  selectedPath,
  onSelectFile,
  onViewHistory,
  active = true,
}: {
  files: string[];
  truncated: boolean;
  loaded: boolean;
  loading: boolean;
  error: GitError | null;
  requestKey?: string;
  onRetry: () => void;
  changesByPath: Map<string, FileState>;
  selectedPath: string | null;
  onSelectFile: (path: string) => void;
  onViewHistory: (path: string) => void;
  active?: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const rememberedTop = useRef(0);

  useLayoutEffect(() => {
    if (active && container.current)
      container.current.scrollTop = rememberedTop.current;
  }, [active]);

  useEffect(() => {
    if (!active) setMenu(null);
  }, [active]);

  useEffect(() => {
    if (!menu || !active) return;
    const close = () => setMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenu(null);
      }
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", close);
    };
  }, [menu, active]);

  const fullTree = useMemo(() => buildProjectTree(files), [files]);
  const needle = query.toLowerCase();
  const filtering = needle.length > 0;

  const filtered = useMemo(() => {
    if (!filtering) {
      return { tree: fullTree, matched: files.length, limited: false };
    }
    const matches = files.filter((path) => path.toLowerCase().includes(needle));
    const limited = matches.length > FILTER_RENDER_LIMIT;
    const shown = limited ? matches.slice(0, FILTER_RENDER_LIMIT) : matches;
    return {
      tree: buildProjectTree(shown),
      matched: matches.length,
      limited,
    };
  }, [files, filtering, fullTree, needle]);

  const expandedSet = useMemo(() => new Set(expanded), [expanded]);

  const clearFilter = () => {
    setQuery("");
    input.current?.focus();
  };

  const openMenu = (
    event: MouseEvent,
    path: string,
    kind: "file" | "directory",
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const x = Math.min(event.clientX, window.innerWidth - 190);
    const y = Math.min(event.clientY, window.innerHeight - 90);
    setMenu({ x: Math.max(8, x), y: Math.max(8, y), path, kind });
  };

  const toggleFolder = (folderKey: string) => {
    setExpanded((old) =>
      old.includes(folderKey)
        ? old.filter((value) => value !== folderKey)
        : [...old, folderKey],
    );
  };

  const renderEntries = (entries: ProjectTreeEntry[], depth = 0): ReactNode =>
    entries.map((entry) => {
      if (entry.kind === "file") {
        const change = changesByPath.get(entry.path);
        const badge = change ? statusBadge(change) : null;
        return (
          <div
            className="project-tree-row"
            data-selected={selectedPath === entry.path ? "true" : undefined}
            key={entry.path}
            onContextMenu={(event) => openMenu(event, entry.path, "file")}
          >
            <button
              type="button"
              className={
                "source-file project-file-button " +
                (selectedPath === entry.path ? "selected" : "")
              }
              style={
                { "--change-tree-indent": `${depth * 12}px` } as CSSProperties
              }
              aria-label={entry.path}
              title={entry.path}
              onClick={() => onSelectFile(entry.path)}
            >
              <FileIcon path={entry.path} />
              <span className="source-file-name">
                {highlightMatch(entry.name, needle)}
              </span>
              {badge && (
                <span className={`source-status ${badge.className}`}>
                  {badge.text}
                </span>
              )}
            </button>
            <button
              type="button"
              className="tree-row-action icon-button"
              aria-label={t("查看文件历史：{path}", { path: entry.path })}
              title={t("查看文件历史")}
              onClick={(event) => {
                event.stopPropagation();
                onViewHistory(entry.path);
              }}
            >
              <Icon name="history" size={13} />
            </button>
          </div>
        );
      }

      let terminal = entry.directory;
      const labelParts = [terminal.name];
      while (
        terminal.entries.length === 1 &&
        terminal.entries[0].kind === "directory"
      ) {
        terminal = terminal.entries[0].directory;
        labelParts.push(terminal.name);
      }
      const folderPath = terminal.path;
      const folderKey = entry.directory.path;
      const isExpanded = filtering || expandedSet.has(folderKey);
      const Heading = filtering ? "div" : "button";
      return (
        <div className="project-directory" key={folderKey}>
          <div
            className="project-tree-row project-directory-row"
            onContextMenu={(event) => openMenu(event, folderPath, "directory")}
          >
            <Heading
              type={filtering ? undefined : "button"}
              className="change-directory-heading project-directory-heading"
              style={
                { "--change-tree-indent": `${depth * 12}px` } as CSSProperties
              }
              aria-label={folderPath}
              aria-expanded={filtering ? undefined : isExpanded}
              title={folderPath}
              onClick={filtering ? undefined : () => toggleFolder(folderKey)}
            >
              <Icon name="right" size={12} />
              <Icon name="folder" size={13} />
              <span>{highlightMatch(labelParts.join("/"), needle)}</span>
            </Heading>
            <button
              type="button"
              className="tree-row-action icon-button"
              aria-label={t("查看目录历史：{path}", { path: folderPath })}
              title={t("查看目录历史")}
              onClick={(event) => {
                event.stopPropagation();
                onViewHistory(folderPath);
              }}
            >
              <Icon name="history" size={13} />
            </button>
          </div>
          {isExpanded && (
            <div className="project-directory-children">
              {renderEntries(terminal.entries, depth + 1)}
            </div>
          )}
        </div>
      );
    });

  return (
    <div
      ref={container}
      className="changes-tree project-files-tree"
      aria-label={t("项目文件树")}
      onScroll={(event) => {
        if (active) rememberedTop.current = event.currentTarget.scrollTop;
        if (menu) setMenu(null);
      }}
    >
      {(files.length > 0 || filtering) && (
        <div className="changes-filter">
          <Icon name="filter" size={13} />
          <input
            ref={input}
            type="search"
            value={query}
            spellCheck={false}
            placeholder={t("按路径筛选项目文件")}
            aria-label={t("按路径筛选项目文件")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              clearFilter();
            }}
          />
          {filtering && (
            <button
              type="button"
              className="icon-button"
              aria-label={t("清除筛选")}
              title={t("清除筛选")}
              onClick={clearFilter}
            >
              <Icon name="close" size={13} />
            </button>
          )}
        </div>
      )}
      {error && (
        <div className="project-files-error" role="status">
          <ErrorMessage error={error} />
          <button type="button" onClick={onRetry}>
            {t("重试")}
          </button>
        </div>
      )}
      <ReadStatus
        busy={loading && !error}
        requestKey={requestKey ?? `project-files:${files.length}`}
        label={t("正在读取项目文件…")}
      />
      {truncated && (
        <p className="changes-filter-note">
          {t("项目文件较多，仅展示前 {count} 个文件。", {
            count: files.length,
          })}
        </p>
      )}
      {filtering && filtered.limited && (
        <p className="changes-filter-note">
          {t("匹配到 {count} 个文件，仅展示前 {limit} 个。", {
            count: filtered.matched,
            limit: FILTER_RENDER_LIMIT,
          })}
        </p>
      )}
      {loaded && !loading && !error && !files.length && (
        <div className="source-clean">
          <Icon name="folder" size={24} />
          <p>{t("项目中没有可浏览的文件")}</p>
        </div>
      )}
      {files.length > 0 && filtering && filtered.matched === 0 && (
        <div className="source-clean" role="status">
          <Icon name="filter" size={24} />
          <p>{t("没有匹配的文件")}</p>
        </div>
      )}
      {filtered.tree.length > 0 && (
        <div className="project-tree-list">{renderEntries(filtered.tree)}</div>
      )}
      {active && menu && (
        <div
          className="tree-context-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = menu.path;
              setMenu(null);
              onViewHistory(target);
            }}
          >
            <Icon name="history" size={14} />
            <span>
              {menu.kind === "directory"
                ? t("查看目录历史")
                : t("查看文件历史")}
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = menu.path;
              setMenu(null);
              void writeText(target).catch(() => {});
            }}
          >
            <Icon name="copy" size={14} />
            <span>
              {menu.kind === "directory"
                ? t("复制目录路径")
                : t("复制文件路径")}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

export function FileSnapshotViewer({
  path,
  content,
  error,
  loading,
  requestKey,
  retry,
  hasWorkingChanges,
  onOpenDiff,
  onViewHistory,
  origin,
  active = true,
}: {
  path: string;
  content: FileContent | null;
  error: GitError | null;
  loading: boolean;
  requestKey: string;
  retry: () => void;
  hasWorkingChanges: boolean;
  onOpenDiff?: () => void;
  onViewHistory: (path: string) => void;
  origin?: DiffOrigin;
  active?: boolean;
}) {
  const { t, language } = useI18n();
  const [line, setLine] = useState<{
    side: "before" | "after";
    line: number;
  } | null>(null);
  const [rawOpen, setRawOpen] = useState(false);

  useEffect(() => {
    setLine(null);
    setRawOpen(false);
  }, [path, content?.text, content?.size]);

  const lines: ConflictLine[] = useMemo(() => {
    if (!content?.text) return [];
    const split = content.text.split(/\r?\n/);
    if (split.length > 1 && split[split.length - 1] === "") split.pop();
    return split.map((text, index) => ({ line: index + 1, text }));
  }, [content?.text]);

  const selectLine =
    origin && (!content?.encoding || content.encoding === "UTF-8")
      ? (side: "before" | "after", number: number) =>
          setLine({ side, line: number })
      : undefined;

  const captionParts = [
    t("只读快照"),
    content ? fileSize(content.size) : null,
    content?.encoding ?? null,
  ].filter(Boolean);

  return (
    <div className="changes-editor file-snapshot-editor">
      <header className="editor-heading">
        <div>
          <div className="file-heading-line">
            <FileIcon path={path} />
            <strong title={path}>{path.split("/").pop()}</strong>
            <CopyButton text={path} label={t("复制文件路径")} />
          </div>
          <span title={path}>
            {captionParts.join(" · ")}
            {path.includes("/") ? ` · ${path}` : ""}
          </span>
        </div>
        <div className="editor-heading-actions">
          {hasWorkingChanges && onOpenDiff && (
            <button
              type="button"
              className="editor-action-button"
              onClick={onOpenDiff}
            >
              <Icon name="changes" size={14} />
              <span>{t("查看差异")}</span>
            </button>
          )}
          <button
            type="button"
            className="editor-action-button"
            onClick={() => onViewHistory(path)}
          >
            <Icon name="history" size={14} />
            <span>{t("查看历史")}</span>
          </button>
        </div>
      </header>
      {error && (
        <div className="history-error" role="status">
          <ErrorMessage error={error} />
          {content && t(" 当前保留上次读取的内容。")}
          <button type="button" onClick={retry}>
            {t("重试")}
          </button>
        </div>
      )}
      <div className="working-diff file-snapshot-body">
        <ReadStatus
          busy={loading && !error}
          requestKey={requestKey}
          label={content ? t("正在更新文件内容…") : t("正在读取文件内容…")}
        />
        {content && (
          <div
            className={
              "diff-result " +
              (!content.lfs && !content.preview && content.text
                ? "virtual-diff"
                : "")
            }
          >
            {content.lfs ? (
              <section className="lfs-diff" aria-label={t("Git LFS 指针")}>
                <header>
                  <h3>Git LFS</h3>
                  <p>
                    {t(
                      "Git 保存的是文件指针。此处显示对象信息，不下载文件内容。",
                    )}
                  </p>
                </header>
                <div className="lfs-sides single-lfs-side">
                  <section className="lfs-side" aria-label={t("当前文件")}>
                    <h4>{t("当前文件")}</h4>
                    <dl>
                      <dt>{t("大小")}</dt>
                      <dd>
                        {new Intl.NumberFormat(
                          language === "en" ? "en-US" : "zh-CN",
                        ).format(content.lfs.size)}{" "}
                        {t("字节")}
                      </dd>
                      <dt>SHA-256</dt>
                      <dd>
                        <code>{content.lfs.oid}</code>
                      </dd>
                    </dl>
                  </section>
                </div>
                {content.text && (
                  <details
                    className="raw-diff"
                    open={rawOpen}
                    onToggle={(event) => setRawOpen(event.currentTarget.open)}
                  >
                    <summary>{t("原始指针内容")}</summary>
                    <CodeLines
                      lines={lines}
                      label={t("原始指针内容")}
                      active={active && rawOpen}
                    />
                  </details>
                )}
              </section>
            ) : content.preview ? (
              <SingleFilePreview
                side={content.preview}
                label={t("当前文件")}
                rawText={content.text}
                active={active}
              />
            ) : content.text !== null ? (
              <>
                {content.note && (
                  <div className="inline-note" role="status">
                    {content.noteKey ? (
                      <ErrorMessage
                        error={{
                          kind: content.noteKey,
                          messageKey: content.noteKey,
                          message: content.note,
                        }}
                      />
                    ) : (
                      <span>{t(content.note)}</span>
                    )}
                  </div>
                )}
                {origin && line && (
                  <LineAttribution
                    origin={origin}
                    selection={line}
                    onClose={() => setLine(null)}
                    active={active}
                  />
                )}
                {lines.length > 0 ? (
                  <CodeLines
                    lines={lines}
                    label={t("文件内容")}
                    onLineSelect={selectLine}
                    active={active}
                  />
                ) : (
                  <p className="inline-note">{t("文件为空。")}</p>
                )}
              </>
            ) : (
              <p className="inline-note">
                {content.note ? t(content.note) : t("无法预览此文件内容。")}
              </p>
            )}
            {content.truncated && (
              <p className="inline-note">{t("文件较大，仅展示前 240 KB。")}</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
