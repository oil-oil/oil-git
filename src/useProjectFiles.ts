import { useCallback, useEffect, useRef, useState } from "react";
import { errorOf, request } from "./api";
import type { FileContent, GitError, Project, ProjectFileList } from "./types";

type FileListState = {
  repoId: string;
  revision: string;
  files: string[];
  truncated: boolean;
  loaded: boolean;
  loading: boolean;
  error: GitError | null;
};

const emptyList: FileListState = {
  repoId: "",
  revision: "",
  files: [],
  truncated: false,
  loaded: false,
  loading: false,
  error: null,
};

type ContentState = {
  key: string;
  data: FileContent | null;
  error: GitError | null;
  loading: boolean;
  revision: string;
};

const emptyContent: ContentState = {
  key: "",
  data: null,
  error: null,
  loading: false,
  revision: "",
};

export function useProjectFiles(
  project: Project | null,
  listActive: boolean,
  previewActive: boolean,
) {
  const [list, setList] = useState<FileListState>(emptyList);
  const [listRetry, setListRetry] = useState(0);
  const [selection, setSelection] = useState<{
    repoId: string;
    path: string;
  } | null>(null);
  const [content, setContent] = useState<ContentState>(emptyContent);
  const [contentRetry, setContentRetry] = useState(0);
  const contentCache = useRef(new Map<string, FileContent>());
  const fetchedListKey = useRef("");
  const listRevision = project
    ? `${project.snapshot.changesRevision}\0${project.snapshot.historyRevision}`
    : "";
  const listRequestKey = project
    ? `${project.repoId}\0${listRevision}\0${listRetry}`
    : "";

  const currentList =
    project && list.repoId === project.repoId ? list : emptyList;

  useEffect(() => {
    if (!project || !listActive) return;
    if (fetchedListKey.current === listRequestKey) {
      return;
    }
    let live = true;
    const repoId = project.repoId;
    fetchedListKey.current = "";
    setList((old) => ({
      repoId,
      revision: old.repoId === repoId ? old.revision : "",
      files: old.repoId === repoId ? old.files : [],
      truncated: old.repoId === repoId ? old.truncated : false,
      loaded: old.repoId === repoId ? old.loaded : false,
      loading: true,
      error: null,
    }));
    request<ProjectFileList>("get_project_files", { repoId })
      .then((result) => {
        if (!live) return;
        fetchedListKey.current = listRequestKey;
        setList({
          repoId,
          revision: listRevision,
          files: result.files,
          truncated: result.truncated,
          loaded: true,
          loading: false,
          error: null,
        });
      })
      .catch((error: unknown) => {
        if (!live) return;
        setList((old) => ({
          repoId,
          revision: old.repoId === repoId ? old.revision : "",
          files: old.repoId === repoId ? old.files : [],
          truncated: old.repoId === repoId ? old.truncated : false,
          loaded: old.repoId === repoId ? old.loaded : false,
          loading: false,
          error: errorOf(error),
        }));
      });
    return () => {
      live = false;
    };
  }, [project?.repoId, listRevision, listActive, listRetry, listRequestKey]);

  const selectedPath =
    project && selection?.repoId === project.repoId ? selection.path : null;
  const key =
    project && selectedPath ? `${project.repoId}\0${selectedPath}` : "";
  const versionKey = `${key}\0${listRevision}\0${contentRetry}`;
  const cached = key ? contentCache.current.get(versionKey) : undefined;

  useEffect(() => {
    if (!previewActive || !project || !selectedPath) return;
    const hit = contentCache.current.get(versionKey);
    if (hit) {
      setContent({
        key,
        data: hit,
        error: null,
        loading: false,
        revision: project.snapshot.changesRevision,
      });
      return;
    }
    let live = true;
    setContent((old) => ({
      key,
      data: old.key === key ? old.data : null,
      error: null,
      loading: true,
      revision: old.key === key ? old.revision : "",
    }));
    request<FileContent>("get_file_content", {
      repoId: project.repoId,
      path: selectedPath,
    })
      .then((data) => {
        if (!live) return;
        contentCache.current.set(versionKey, data);
        let bytes = 0;
        const weights = [...contentCache.current].map(([cacheKey, value]) => {
          const weight = JSON.stringify(value).length * 2;
          bytes += weight;
          return [cacheKey, weight] as const;
        });
        for (const [cacheKey, weight] of weights) {
          if (contentCache.current.size <= 12 && bytes <= 24 * 1024 * 1024)
            break;
          contentCache.current.delete(cacheKey);
          bytes -= weight;
        }
        setContent({
          key,
          data,
          error: null,
          loading: false,
          revision: project.snapshot.changesRevision,
        });
      })
      .catch((error: unknown) => {
        if (!live) return;
        setContent((old) => ({
          key,
          data: old.key === key ? old.data : null,
          error: errorOf(error),
          loading: false,
          revision: old.key === key ? old.revision : "",
        }));
      });
    return () => {
      live = false;
    };
  }, [
    project?.repoId,
    selectedPath,
    listRevision,
    previewActive,
    contentRetry,
  ]);

  const choose = useCallback(
    (path: string) => {
      if (project) setSelection({ repoId: project.repoId, path });
    },
    [project],
  );

  return {
    files: currentList.files,
    truncated: currentList.truncated,
    loaded: currentList.loaded,
    listLoading: currentList.loading,
    listError: currentList.error,
    listRequestKey,
    retryList: () => setListRetry((n) => n + 1),
    selectedPath,
    choose,
    content: cached ?? (content.key === key ? content.data : null),
    contentRevision: cached
      ? project?.snapshot.changesRevision
      : content.key === key
        ? content.revision
        : undefined,
    contentError: content.key === key ? content.error : null,
    contentLoading: !cached && content.key === key && content.loading,
    requestKey: versionKey,
    retryContent: () => setContentRetry((n) => n + 1),
  };
}
