// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import App from "./App";
import { LanguageProvider } from "./i18n";
import { layoutGraph } from "./graph";
import { ChangesSidebar } from "./WorkingChanges";
import { FileSnapshotViewer, ProjectFilesSidebar } from "./ProjectFiles";
import { request } from "./api";
import type { Commit, FileContent, FileState, Project } from "./types";

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./useRepository", () => ({ useRepository: () => repo }));
vi.mock("./api", async () => ({
  ...(await vi.importActual("./api")),
  request: vi.fn(),
}));

const sha1 = "a".repeat(40);
const sha2 = "b".repeat(40);

const project: Project = {
  repoId: "repo-1",
  snapshot: {
    path: "/fixture",
    name: "fixture",
    branch: "main",
    head: sha1,
    refs: [],
    files: [
      {
        path: "src/changed.ts",
        oldPath: null,
        xy: " M",
        conflict: false,
        untracked: false,
        staged: false,
        unstaged: true,
      },
    ],
    historyRevision: "rev-1",
    changesRevision: "chg-1",
    upstream: null,
    ahead: 0,
    behind: 0,
    operation: null,
    worktrees: [],
    stashes: [],
  },
};

let repo: Record<string, any>;
let calls: {
  command: string;
  args: Record<string, unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}[];

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    configurable: true,
    writable: true,
    value: function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object") this.scrollTop = options.top ?? 0;
    },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  repo = {
    project,
    recents: [],
    gitStatus: { loading: false, version: "git" },
    error: null,
    opening: false,
    refreshing: false,
    syncing: false,
    reference: "all",
    pathFilter: null,
    viewRequest: null,
    history: {
      commits: [
        {
          hash: sha1,
          parents: [sha2],
          subject: "最新提交",
          author: "Alice",
          date: "2026-01-02",
        },
        {
          hash: sha2,
          parents: [],
          subject: "初始提交",
          author: "Alice",
          date: "2026-01-01",
        },
      ],
      snapshot: project.snapshot,
      reference: "all",
      requestedReference: "all",
      path: null,
      requestedPath: null,
      requestId: 1,
      hasMore: false,
      loading: false,
      error: null,
    },
    choose: vi.fn(),
    openPath: vi.fn(),
    refresh: vi.fn(),
    checkGit: vi.fn(),
    retryError: vi.fn(),
    filter: vi.fn(),
    filterPath: vi.fn((path: string | null) => {
      repo.pathFilter = path;
      repo.history = {
        ...repo.history,
        path,
        requestedPath: path,
      };
      return 2;
    }),
    more: vi.fn(),
    retryHistory: vi.fn(),
  };
  vi.mocked(request).mockImplementation(
    ((command: string, args?: Record<string, unknown>) =>
      new Promise<unknown>((resolve, reject) =>
        calls.push({ command, args: args ?? {}, resolve, reject }),
      )) as typeof request,
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("项目文件树与单文件历史", () => {
  it("侧栏切换保留筛选、展开状态与滚动位置，并能预览未修改文件与查看单文件历史", async () => {
    const view = render(<App />);

    // Initial render stays in Changes mode and does not eagerly fetch project files.
    expect(calls.filter((c) => c.command === "get_project_files")).toHaveLength(
      0,
    );

    const changesTree = screen.getByLabelText("源代码管理文件列表");
    changesTree.scrollTop = 42;
    fireEvent.scroll(changesTree);

    // Switch sidebar to Files tab -> triggers get_project_files.
    fireEvent.click(screen.getByRole("tab", { name: /项目文件/ }));
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("get_project_files");

    await act(async () => {
      calls[0].resolve({
        files: [
          "README.md",
          "src/changed.ts",
          "src/unmodified.ts",
          "apps/mobile/src/index.ts",
        ],
        truncated: false,
      });
    });

    // Directories are collapsed by default; root file is visible immediately.
    const filesTree = screen.getByLabelText("项目文件树");
    expect(
      within(filesTree).getByRole("button", { name: "README.md" }),
    ).toBeTruthy();
    expect(
      within(filesTree).queryByRole("button", { name: "src/unmodified.ts" }),
    ).toBeNull();

    // Expand `src` folder and inspect status badge on changed file.
    fireEvent.click(within(filesTree).getByRole("button", { name: "src" }));
    const unmodifiedBtn = within(filesTree).getByRole("button", {
      name: "src/unmodified.ts",
    });
    const changedBtn = within(filesTree).getByRole("button", {
      name: "src/changed.ts",
    });
    expect(unmodifiedBtn).toBeTruthy();
    expect(changedBtn.querySelector(".source-status")?.textContent).toBe("M");

    // Compacted chain `apps/mobile/src` renders as one directory entry.
    expect(
      within(filesTree).getByRole("button", { name: "apps/mobile/src" }),
    ).toBeTruthy();

    // Filter project files and switch away/back -> query & expanded state preserved.
    const filterInput = screen.getByLabelText("按路径筛选项目文件");
    fireEvent.change(filterInput, { target: { value: "unmod" } });
    expect(
      within(filesTree).getByRole("button", { name: "src/unmodified.ts" }),
    ).toBeTruthy();
    expect(
      within(filesTree).queryByRole("button", { name: "README.md" }),
    ).toBeNull();

    filesTree.scrollTop = 88;
    fireEvent.scroll(filesTree);

    fireEvent.click(screen.getByRole("tab", { name: /^更改/ }));
    expect(changesTree.scrollTop).toBe(42);
    fireEvent.click(screen.getByRole("tab", { name: /项目文件/ }));
    expect((filterInput as HTMLInputElement).value).toBe("unmod");
    expect(filesTree.scrollTop).toBe(88);

    // Clear filter and click unmodified file -> switches right view to Source snapshot.
    fireEvent.click(
      filesTree.querySelector('button[aria-label="清除筛选"]') as HTMLElement,
    );
    fireEvent.click(screen.getByRole("button", { name: "src/unmodified.ts" }));
    expect(
      screen.getByRole("tab", { name: "源码" }).getAttribute("aria-selected"),
    ).toBe("true");
    const contentCall = calls.find((c) => c.command === "get_file_content")!;
    expect(contentCall.args).toEqual({
      repoId: "repo-1",
      path: "src/unmodified.ts",
    });

    await act(async () => {
      contentCall.resolve({
        path: "src/unmodified.ts",
        size: 28,
        text: "export const ok = true;\n",
        truncated: false,
        binary: false,
        note: null,
      } satisfies FileContent);
    });
    expect(screen.getByText("export const ok = true;")).toBeTruthy();

    // Trigger View File History from sidebar hover button.
    fireEvent.click(
      screen.getByRole("button", { name: "查看文件历史：src/unmodified.ts" }),
    );
    expect(repo.filterPath).toHaveBeenCalledWith("src/unmodified.ts");
    expect(
      screen.getByRole("tab", { name: "分支" }).getAttribute("aria-selected"),
    ).toBe("true");

    // Re-render with updated repo.pathFilter -> pill appears, copy button is visible, clicking commit sends preferredPath.
    view.rerender(<App />);
    const pathBar = screen.getByLabelText("当前路径历史筛选");
    expect(pathBar).toBeTruthy();
    expect(pathBar.textContent).toContain("src/unmodified.ts");
    const pathCopy = within(pathBar).getByRole("button", { name: "复制路径" });
    expect(pathCopy.classList.contains("copy-quiet")).toBe(false);

    fireEvent.click(screen.getByText("最新提交"));
    const commitCall = calls.find((c) => c.command === "get_commit_view")!;
    expect(commitCall.args.preferredPath).toBe("src/unmodified.ts");

    // Clear path filter pill -> calls filterPath(null).
    fireEvent.click(screen.getByRole("button", { name: "清除路径筛选" }));
    expect(repo.filterPath).toHaveBeenLastCalledWith(null);
  });

  it("右键菜单支持查看目录历史与复制路径", async () => {
    const onViewHistory = vi.fn();
    render(
      <ProjectFilesSidebar
        files={["src/a.ts", "src/b.ts"]}
        truncated={false}
        loaded
        loading={false}
        error={null}
        onRetry={() => {}}
        changesByPath={new Map<string, FileState>()}
        selectedPath={null}
        onSelectFile={() => {}}
        onViewHistory={onViewHistory}
      />,
    );

    const folderRow = screen
      .getByRole("button", { name: "src" })
      .closest(".project-tree-row")!;
    fireEvent.contextMenu(folderRow, { clientX: 50, clientY: 60 });
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "查看目录历史" }));
    expect(onViewHistory).toHaveBeenCalledWith("src");

    fireEvent.contextMenu(folderRow, { clientX: 50, clientY: 60 });
    fireEvent.click(screen.getByRole("menuitem", { name: "复制目录路径" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("src"));
  });

  it("快照视图复用图片、LFS 与二进制十六进制预览，并支持双语切换", () => {
    localStorage.setItem("oil-git.language", "en");
    const onViewHistory = vi.fn();
    const { rerender } = render(
      <LanguageProvider>
        <FileSnapshotViewer
          path="assets/logo.png"
          content={{
            path: "assets/logo.png",
            size: 64,
            text: null,
            truncated: false,
            binary: true,
            note: null,
            preview: {
              size: 64,
              kind: "image",
              mime: "image/png",
              dataUrl: "data:image/png;base64,AA==",
              width: 120,
              height: 80,
              hex: "89504e47",
              hexTruncated: false,
              note: null,
            },
          }}
          error={null}
          loading={false}
          requestKey="img"
          retry={() => {}}
          hasWorkingChanges={false}
          onViewHistory={onViewHistory}
        />
      </LanguageProvider>,
    );

    expect(screen.getByText(/Read-only snapshot/)).toBeTruthy();
    expect(screen.getByRole("img", { name: "Current file" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(onViewHistory).toHaveBeenCalledWith("assets/logo.png");

    // Binary hex fallback preview.
    rerender(
      <LanguageProvider>
        <FileSnapshotViewer
          path="data/archive.bin"
          content={{
            path: "data/archive.bin",
            size: 5120,
            text: null,
            truncated: false,
            binary: true,
            note: null,
            preview: {
              size: 5120,
              kind: "binary",
              mime: "application/octet-stream",
              dataUrl: null,
              width: null,
              height: null,
              hex: "00112233",
              hexTruncated: true,
              note: null,
            },
          }}
          error={null}
          loading={false}
          requestKey="bin"
          retry={() => {}}
          hasWorkingChanges={false}
          onViewHistory={onViewHistory}
        />
      </LanguageProvider>,
    );
    expect(screen.getByRole("region", { name: "Byte preview" })).toBeTruthy();
    expect(screen.getByText("00000000")).toBeTruthy();

    // LFS pointer preview without downloading.
    rerender(
      <LanguageProvider>
        <FileSnapshotViewer
          path="media/video.mp4"
          content={{
            path: "media/video.mp4",
            size: 132,
            text: "version https://git-lfs.github.com/spec/v1\n",
            truncated: false,
            binary: false,
            note: null,
            lfs: { oid: "f".repeat(64), size: 1024 },
          }}
          error={null}
          loading={false}
          requestKey="lfs"
          retry={() => {}}
          hasWorkingChanges={false}
          onViewHistory={onViewHistory}
        />
      </LanguageProvider>,
    );
    expect(
      screen.getByRole("region", { name: "Git LFS pointer" }),
    ).toBeTruthy();
    expect(screen.getByText("f".repeat(64))).toBeTruthy();
  });

  it("路径筛选历史不包含 HEAD 时不浪费轨道，分页边界父提交保持虚线延续", () => {
    const commits: Commit[] = [
      {
        hash: "c3",
        parents: ["c1"],
        subject: "update file",
        author: "Alice",
        date: "2026-01-03",
      },
      {
        hash: "c1",
        parents: ["unloaded"],
        subject: "earlier change",
        author: "Alice",
        date: "2026-01-01",
      },
    ];
    const graph = layoutGraph(commits, "unrelated-head");
    expect(graph.positions.get("c3")?.lane).toBe(0);
    expect(graph.positions.get("c1")?.lane).toBe(0);
    expect(graph.edges.filter((e) => !e.pending)).toHaveLength(1);
    expect(graph.edges.filter((e) => e.pending)).toHaveLength(1);
    expect(graph.edges.find((e) => e.pending)?.toHash).toBe("unloaded");
  });

  it("快速切换项目文件时丢弃旧文件的迟到内容响应", async () => {
    render(<App />);
    fireEvent.click(screen.getByRole("tab", { name: /项目文件/ }));
    await act(async () => {
      calls[0].resolve({
        files: ["first.txt", "second.txt"],
        truncated: false,
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "first.txt" }));
    fireEvent.click(screen.getByRole("button", { name: "second.txt" }));
    const contentCalls = calls.filter((c) => c.command === "get_file_content");
    expect(contentCalls).toHaveLength(2);
    expect(contentCalls[0].args.path).toBe("first.txt");
    expect(contentCalls[1].args.path).toBe("second.txt");

    await act(async () => {
      contentCalls[1].resolve({
        path: "second.txt",
        size: 12,
        text: "second body\n",
        truncated: false,
        binary: false,
        note: null,
      } satisfies FileContent);
      contentCalls[0].resolve({
        path: "first.txt",
        size: 11,
        text: "stale first\n",
        truncated: false,
        binary: false,
        note: null,
      } satisfies FileContent);
    });

    expect(screen.getByText("second body")).toBeTruthy();
    expect(screen.queryByText("stale first")).toBeNull();
  });

  it("仓库 A -> 仓库 B（未完成或失败）-> 切回仓库 A 时重新加载文件树，不会空白卡死", async () => {
    const view = render(<App />);
    fireEvent.click(screen.getByRole("tab", { name: /项目文件/ }));
    expect(calls).toHaveLength(1);
    expect(calls[0].args.repoId).toBe("repo-1");
    await act(async () => {
      calls[0].resolve({
        files: ["alpha.ts"],
        truncated: false,
      });
    });
    expect(screen.getByRole("button", { name: "alpha.ts" })).toBeTruthy();

    // Switch to Repo B whose get_project_files fails (or stays in-flight).
    const repoB: Project = {
      repoId: "repo-2",
      snapshot: { ...project.snapshot, path: "/repo-b", name: "repo-b" },
    };
    repo = { ...repo, project: repoB };
    view.rerender(<App />);
    const callB = calls.filter(
      (c) => c.command === "get_project_files" && c.args.repoId === "repo-2",
    );
    expect(callB).toHaveLength(1);
    await act(async () => {
      callB[0].reject({ kind: "io", message: "读取失败" });
    });

    // Switch back to Repo A -> must refetch and render Repo A files again.
    repo = { ...repo, project };
    view.rerender(<App />);
    const callsA = calls.filter(
      (c) => c.command === "get_project_files" && c.args.repoId === "repo-1",
    );
    expect(callsA).toHaveLength(2);
    await act(async () => {
      callsA[1].resolve({
        files: ["alpha.ts"],
        truncated: false,
      });
    });
    expect(screen.getByRole("button", { name: "alpha.ts" })).toBeTruthy();
  });

  it("侧栏隐藏后自动关闭右键菜单并释放全局 Escape 监听", () => {
    const filesView = render(
      <ProjectFilesSidebar
        files={["src/a.ts"]}
        truncated={false}
        loaded
        loading={false}
        error={null}
        onRetry={() => {}}
        changesByPath={new Map<string, FileState>()}
        selectedPath={null}
        onSelectFile={() => {}}
        onViewHistory={() => {}}
        active
      />,
    );
    const folderRow = screen
      .getByRole("button", { name: "src" })
      .closest(".project-tree-row")!;
    fireEvent.contextMenu(folderRow, { clientX: 40, clientY: 50 });
    expect(screen.getByRole("menu")).toBeTruthy();

    filesView.rerender(
      <ProjectFilesSidebar
        files={["src/a.ts"]}
        truncated={false}
        loaded
        loading={false}
        error={null}
        onRetry={() => {}}
        changesByPath={new Map<string, FileState>()}
        selectedPath={null}
        onSelectFile={() => {}}
        onViewHistory={() => {}}
        active={false}
      />,
    );
    expect(screen.queryByRole("menu")).toBeNull();
    const escProject = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    window.dispatchEvent(escProject);
    expect(escProject.defaultPrevented).toBe(false);
    filesView.unmount();

    // Same guarantee for ChangesSidebar when hidden.
    const changedFile: FileState = {
      path: "src/changed.ts",
      oldPath: null,
      xy: " M",
      conflict: false,
      untracked: false,
      staged: false,
      unstaged: true,
    };
    const changesView = render(
      <ChangesSidebar
        files={[changedFile]}
        file={null}
        onFile={() => {}}
        onViewHistory={() => {}}
        active
      />,
    );
    const changeRow = screen
      .getByRole("button", { name: "src/changed.ts · 未暂存" })
      .closest(".project-tree-row")!;
    fireEvent.contextMenu(changeRow, { clientX: 40, clientY: 50 });
    expect(screen.getByRole("menu")).toBeTruthy();

    changesView.rerender(
      <ChangesSidebar
        files={[changedFile]}
        file={null}
        onFile={() => {}}
        onViewHistory={() => {}}
        active={false}
      />,
    );
    expect(screen.queryByRole("menu")).toBeNull();
    const escChanges = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    window.dispatchEvent(escChanges);
    expect(escChanges.defaultPrevented).toBe(false);
  });
});
