import { FormEvent, useEffect, useMemo, useRef, useState } from "react";

type Project = {
  id: string;
  name: string;
  path: string;
  pendingCount: number;
  acceptedCount: number;
  latestChangeAt: string | null;
  watchStatus: "idle" | "watching" | "scanning" | "error";
  watchLastEventAt: string | null;
  watchLastScanAt: string | null;
  watchLastError: string;
  hookEventName: string;
  hookToolName: string;
  hookSessionId: string;
  hookLastSeenAt: string | null;
};

type Change = {
  id: string;
  commit: string;
  parentCommit: string;
  createdAt: string;
  status: "pending" | "accepted" | "rejected";
  summary: {
    files: number;
    insertions: number;
    deletions: number;
  };
  files: string[];
  patch: string;
  source: string;
  eventName: string;
  sessionId: string;
  toolName: string;
};

type ReviewState = {
  projectId: string;
  acceptedCommit: string;
  changes: Change[];
};

type DiffLine = {
  id: string;
  kind: "context" | "add" | "remove" | "hunk" | "meta";
  oldNumber: number | null;
  newNumber: number | null;
  content: string;
};

type DiffFile = {
  id: string;
  path: string;
  previousPath: string;
  header: string;
  meta: string[];
  lines: DiffLine[];
  summary: {
    additions: number;
    deletions: number;
  };
};

const emptyReviewState: ReviewState = {
  projectId: "",
  acceptedCommit: "",
  changes: []
};

async function api<T>(input: RequestInfo, init?: RequestInit): Promise<T> {
  const response = await fetch(input, {
    headers: {
      "Content-Type": "application/json"
    },
    ...init
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error(error.error || "Request failed");
  }

  return response.json();
}

function formatDate(value: string | null) {
  if (!value) {
    return "No scans yet";
  }

  return new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(new Date(value));
}

function formatLineNumber(value: number | null) {
  return value === null ? "" : String(value);
}

function parseHunkHeader(line: string) {
  const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
  if (!match) {
    return { oldStart: 0, newStart: 0 };
  }

  return {
    oldStart: Number(match[1]),
    newStart: Number(match[2])
  };
}

function parseDiffBlock(block: string, index: number): DiffFile {
  const rawLines = block.split("\n");
  const header = rawLines[0] || "";
  const headerMatch = header.match(/^diff --git a\/(.+) b\/(.+)$/);
  const previousPathFromHeader = headerMatch?.[1] || "";
  const nextPathFromHeader = headerMatch?.[2] || "";
  const previousPathFromMarker = rawLines
    .find((line) => line.startsWith("--- "))
    ?.replace(/^---\s+/, "")
    .replace(/^a\//, "") || "";
  const nextPathFromMarker = rawLines
    .find((line) => line.startsWith("+++ "))
    ?.replace(/^\+\+\+\s+/, "")
    .replace(/^b\//, "") || "";
  const previousPath =
    previousPathFromMarker && previousPathFromMarker !== "/dev/null"
      ? previousPathFromMarker
      : previousPathFromHeader;
  const path =
    nextPathFromMarker && nextPathFromMarker !== "/dev/null"
      ? nextPathFromMarker
      : nextPathFromHeader || previousPath || `file-${index}`;
  const lines: DiffLine[] = [];
  const meta: string[] = [];

  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;

  for (let lineIndex = 1; lineIndex < rawLines.length; lineIndex += 1) {
    const line = rawLines[lineIndex];

    if (line.startsWith("@@")) {
      const hunk = parseHunkHeader(line);
      oldLine = hunk.oldStart;
      newLine = hunk.newStart;
      lines.push({
        id: `${path}-hunk-${lineIndex}`,
        kind: "hunk",
        oldNumber: null,
        newNumber: null,
        content: line
      });
      continue;
    }

    if (line.startsWith("diff --git ")) {
      continue;
    }

    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("new file mode") || line.startsWith("deleted file mode") || line.startsWith("index ")) {
      meta.push(line);
      continue;
    }

    if (line.startsWith("+")) {
      lines.push({
        id: `${path}-line-${lineIndex}`,
        kind: "add",
        oldNumber: null,
        newNumber: newLine,
        content: line.slice(1)
      });
      newLine += 1;
      additions += 1;
      continue;
    }

    if (line.startsWith("-")) {
      lines.push({
        id: `${path}-line-${lineIndex}`,
        kind: "remove",
        oldNumber: oldLine,
        newNumber: null,
        content: line.slice(1)
      });
      oldLine += 1;
      deletions += 1;
      continue;
    }

    if (line.startsWith(" ")) {
      lines.push({
        id: `${path}-line-${lineIndex}`,
        kind: "context",
        oldNumber: oldLine,
        newNumber: newLine,
        content: line.slice(1)
      });
      oldLine += 1;
      newLine += 1;
      continue;
    }

    if (line.startsWith("\\")) {
      lines.push({
        id: `${path}-line-${lineIndex}`,
        kind: "meta",
        oldNumber: null,
        newNumber: null,
        content: line
      });
      continue;
    }
  }

  return {
    id: `${path}-${index}`,
    path,
    previousPath,
    header,
    meta,
    lines,
    summary: {
      additions,
      deletions
    }
  };
}

function parseDiffFiles(patch: string) {
  const normalized = patch.trim();
  if (!normalized) {
    return [] as DiffFile[];
  }

  return normalized
    .split(/^diff --git /m)
    .filter(Boolean)
    .map((block, index) => parseDiffBlock(`diff --git ${block}`, index));
}

function DiffFileView({ file }: { file: DiffFile }) {
  return (
    <section className="review-file">
      <header className="review-file-header">
        <div>
          <strong>{file.path}</strong>
          {file.previousPath && file.previousPath !== file.path ? <span className="rename-badge">{file.previousPath}</span> : null}
        </div>
        <div className="review-file-stats">
          <span className="stat-add">+{file.summary.additions}</span>
          <span className="stat-remove">-{file.summary.deletions}</span>
        </div>
      </header>

      {file.meta.length > 0 ? (
        <div className="review-file-meta">
          {file.meta.map((line) => (
            <span key={`${file.id}-${line}`}>{line}</span>
          ))}
        </div>
      ) : null}

      <div className="review-diff">
        <div className="review-diff-head">
          <span />
          <span />
          <span>{file.header}</span>
        </div>
        {file.lines.map((line) => (
          <div key={line.id} className={`review-line ${line.kind}`}>
            <span className="line-no">{formatLineNumber(line.oldNumber)}</span>
            <span className="line-no">{formatLineNumber(line.newNumber)}</span>
            <code className="line-code">{line.content || " "}</code>
          </div>
        ))}
      </div>
    </section>
  );
}

export default function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [reviewState, setReviewState] = useState<ReviewState>(emptyReviewState);
  const [selectedChangeId, setSelectedChangeId] = useState<string>("");
  const [selectedFilePath, setSelectedFilePath] = useState<string>("all");
  const [projectDrawerOpen, setProjectDrawerOpen] = useState<boolean>(false);
  const [form, setForm] = useState({ name: "", path: "" });
  const [busy, setBusy] = useState<string>("");
  const [error, setError] = useState<string>("");
  const sidebarRef = useRef<HTMLElement | null>(null);
  const projectToggleRef = useRef<HTMLButtonElement | null>(null);

  const selectedProject = projects.find((project) => project.id === selectedProjectId) || null;
  const selectedChange = reviewState.changes.find((change) => change.id === selectedChangeId) || reviewState.changes[0] || null;
  const diffFiles = useMemo(() => (selectedChange ? parseDiffFiles(selectedChange.patch) : []), [selectedChange]);
  const visibleFiles = useMemo(
    () => (selectedFilePath === "all" ? diffFiles : diffFiles.filter((file) => file.path === selectedFilePath)),
    [diffFiles, selectedFilePath]
  );

  async function refreshProjects(nextSelectedProjectId?: string) {
    const nextProjects = await api<Project[]>("/api/projects");
    setProjects(nextProjects);

    const targetId = nextSelectedProjectId || selectedProjectId || nextProjects[0]?.id || "";
    if (targetId) {
      setSelectedProjectId(targetId);
    }
  }

  async function refreshChanges(projectId: string) {
    const nextState = await api<ReviewState>(`/api/projects/${projectId}/changes`);
    setReviewState(nextState);
    setSelectedChangeId((current) => {
      if (current && nextState.changes.some((change) => change.id === current)) {
        return current;
      }
      return nextState.changes[0]?.id || "";
    });
  }

  useEffect(() => {
    refreshProjects().catch((nextError) => setError(nextError.message));
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      refreshProjects().catch(() => {});
    }, 2500);

    return () => window.clearInterval(timer);
  }, [selectedProjectId]);

  useEffect(() => {
    if (!selectedProjectId) {
      setReviewState(emptyReviewState);
      return;
    }

    refreshChanges(selectedProjectId).catch((nextError) => setError(nextError.message));

    const timer = window.setInterval(() => {
      refreshChanges(selectedProjectId).catch(() => {});
    }, 2000);

    return () => window.clearInterval(timer);
  }, [selectedProjectId]);

  useEffect(() => {
    setSelectedFilePath("all");
  }, [selectedChangeId]);

  useEffect(() => {
    if (!projectDrawerOpen) {
      return;
    }

    function handlePointerDown(event: MouseEvent) {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }

      if (sidebarRef.current?.contains(target) || projectToggleRef.current?.contains(target)) {
        return;
      }

      setProjectDrawerOpen(false);
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setProjectDrawerOpen(false);
      }
    }

    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [projectDrawerOpen]);

  async function handleRegister(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy("register");
    setError("");

    try {
      const project = await api<Project>("/api/projects", {
        method: "POST",
        body: JSON.stringify(form)
      });
      setForm({ name: "", path: "" });
      setProjectDrawerOpen(false);
      await refreshProjects(project.id);
      await refreshChanges(project.id);
    } catch (nextError) {
      setError((nextError as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleAction(action: "accept" | "reject") {
    if (!selectedProject || !selectedChange) {
      return;
    }

    setBusy(action);
    setError("");

    try {
      await api(`/api/projects/${selectedProject.id}/changes/${selectedChange.id}/${action}`, {
        method: "POST"
      });
      await refreshProjects(selectedProject.id);
      await refreshChanges(selectedProject.id);
    } catch (nextError) {
      setError((nextError as Error).message);
    } finally {
      setBusy("");
    }
  }

  const latestPendingId = reviewState.changes.find((change) => change.status === "pending")?.id || "";

  return (
    <div className="shell">
      <aside ref={sidebarRef} className={`sidebar ${projectDrawerOpen ? "open" : ""}`}>
        <div className="brand">
          <p className="eyebrow">Agent Coding Review</p>
          <h1>Agent Reviewer</h1>
          <p className="lede">Shadow-repo backed审查台，专门用来接收 codex / claude code 产生的本地改动。</p>
        </div>

        <form className="project-form" onSubmit={handleRegister}>
          <label>
            <span>Project Name</span>
            <input value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder="review-sandbox" />
          </label>
          <label>
            <span>Local Path</span>
            <input value={form.path} onChange={(event) => setForm((current) => ({ ...current, path: event.target.value }))} placeholder="/absolute/path/to/project" />
          </label>
          <button type="submit" disabled={busy === "register"}>
            {busy === "register" ? "Registering..." : "Register Project"}
          </button>
        </form>

        <div className="project-list">
          <div className="section-header">
            <span>Tracked Projects</span>
            <strong>{projects.length}</strong>
          </div>
          {projects.map((project) => (
            <button
              key={project.id}
              className={`project-card ${project.id === selectedProjectId ? "active" : ""}`}
              onClick={() => {
                setSelectedProjectId(project.id);
                setProjectDrawerOpen(false);
              }}
            >
              <div>
                <strong>{project.name}</strong>
                <p>{project.path}</p>
              </div>
              <div className="project-meta">
                <span>{project.pendingCount} pending</span>
                <span>{project.acceptedCount} accepted</span>
                <span>{formatDate(project.latestChangeAt)}</span>
              </div>
            </button>
          ))}
        </div>
      </aside>

      <main className="main-panel">
        <header className="toolbar">
          <div className="toolbar-title">
            <button ref={projectToggleRef} className="project-toggle" onClick={() => setProjectDrawerOpen((current) => !current)}>
              {projectDrawerOpen ? "Hide Projects" : "Projects"}
            </button>
            <div>
            <p className="eyebrow">Review Session</p>
            <h2>{selectedProject?.name || "Select a project"}</h2>
            <p className="toolbar-path">{selectedProject?.path || "Register a local directory to begin."}</p>
            </div>
          </div>
          <div className="toolbar-actions">
            {selectedProject ? <span className={`watch-pill ${selectedProject.watchStatus}`}>{selectedProject.watchStatus}</span> : null}
            <button className="accept" onClick={() => handleAction("accept")} disabled={!selectedChange || busy === "accept" || selectedChange?.status !== "pending"}>
              {busy === "accept" ? "Accepting..." : "Accept"}
            </button>
            <button className="reject" onClick={() => handleAction("reject")} disabled={!selectedChange || busy === "reject" || selectedChange?.id !== latestPendingId}>
              {busy === "reject" ? "Rejecting..." : "Reject Latest"}
            </button>
          </div>
        </header>

        {error ? <div className="error-banner">{error}</div> : null}
        {selectedProject?.watchLastError ? <div className="error-banner">Watcher error: {selectedProject.watchLastError}</div> : null}

        <section className="content-grid">
          <div className="changes-panel">
            <div className="section-header">
              <span>Change Ledger</span>
              <strong>{reviewState.changes.length}</strong>
            </div>
            {selectedProject ? (
              <div className="watch-meta">
                <span>Last fs event: {formatDate(selectedProject.watchLastEventAt)}</span>
                <span>Last scan: {formatDate(selectedProject.watchLastScanAt)}</span>
                <span>Last hook: {selectedProject.hookEventName ? `${selectedProject.hookEventName} · ${formatDate(selectedProject.hookLastSeenAt)}` : "No hook yet"}</span>
              </div>
            ) : null}
            <div className="changes-list">
              {reviewState.changes.map((change) => (
                <button key={change.id} className={`change-card ${change.id === selectedChange?.id ? "active" : ""}`} onClick={() => setSelectedChangeId(change.id)}>
                  <div className="change-header">
                    <strong>{change.status}</strong>
                    <span>{formatDate(change.createdAt)}</span>
                  </div>
                  <p>{change.files.join(", ") || "No file summary"}</p>
                  <div className="change-metrics">
                    <span>{change.source || "watcher"}</span>
                    <span>{change.eventName || "fs-change"}</span>
                    {change.toolName ? <span>{change.toolName}</span> : null}
                  </div>
                  <div className="change-metrics">
                    <span>{change.summary.files} files</span>
                    <span>+{change.summary.insertions}</span>
                    <span>-{change.summary.deletions}</span>
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className="diff-panel">
            {selectedChange ? (
              <>
                <div className="diff-header">
                  <div>
                    <p className="eyebrow">Selected Change</p>
                    <h3>{selectedChange.id}</h3>
                  </div>
                  <div className="diff-badges">
                    <span>{selectedChange.status}</span>
                    <span>{selectedChange.source || "watcher"}</span>
                    <span>{selectedChange.eventName || "fs-change"}</span>
                    <span>{selectedChange.summary.files} touched</span>
                    <span>{selectedChange.commit.slice(0, 7)}</span>
                  </div>
                </div>

                <div className="file-strip">
                  <button className={`file-chip ${selectedFilePath === "all" ? "active" : ""}`} onClick={() => setSelectedFilePath("all")}>
                    All files
                  </button>
                  {diffFiles.map((file) => (
                    <button key={file.id} className={`file-chip ${selectedFilePath === file.path ? "active" : ""}`} onClick={() => setSelectedFilePath(file.path)}>
                      {file.path}
                    </button>
                  ))}
                </div>

                {selectedChange.sessionId || selectedChange.toolName ? (
                  <div className="file-strip meta-strip">
                    {selectedChange.sessionId ? <span>session {selectedChange.sessionId}</span> : null}
                    {selectedChange.toolName ? <span>tool {selectedChange.toolName}</span> : null}
                  </div>
                ) : null}

                <div className="review-files">
                  {visibleFiles.map((file) => (
                    <DiffFileView key={file.id} file={file} />
                  ))}
                </div>
              </>
            ) : (
              <div className="empty-state">
                <p className="eyebrow">No Change Selected</p>
                <h3>Watcher is armed. Edit files in the tracked project to generate review items.</h3>
                <p>The backend now watches the target directory and writes real change commits into the shadow review history.</p>
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
