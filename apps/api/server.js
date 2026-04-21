import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { watch } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "../..");
const runtimeDir = path.join(rootDir, "runtime");
const projectsFile = path.join(runtimeDir, "projects.json");
const workerDir = path.join(rootDir, "go", "worker");
const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || "127.0.0.1";
const goCacheDir = path.join(runtimeDir, "go-cache");
const watcherState = new Map();
let hookSequence = Date.now();

async function ensureRuntime() {
  await fs.mkdir(path.join(runtimeDir, "projects"), { recursive: true });
  await fs.mkdir(goCacheDir, { recursive: true });

  try {
    await fs.access(projectsFile);
  } catch {
    await fs.writeFile(projectsFile, "[]\n", "utf8");
  }
}

function projectStateDir(projectId) {
  return path.join(runtimeDir, "projects", projectId);
}

function normalizeProjectPath(inputPath) {
  const raw = String(inputPath || "").trim();
  if (!raw) {
    return "";
  }

  if (raw === "~") {
    return os.homedir();
  }

  if (raw.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), raw.slice(2));
  }

  return path.resolve(raw);
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(payload, null, 2));
}

function notFound(res) {
  sendJson(res, 404, { error: "Not found" });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function readProjects() {
  const raw = await fs.readFile(projectsFile, "utf8");
  return JSON.parse(raw);
}

async function writeProjects(projects) {
  await fs.writeFile(projectsFile, JSON.stringify(projects, null, 2) + "\n", "utf8");
}

async function readReviewState(projectId) {
  const reviewFile = path.join(projectStateDir(projectId), "review-state.json");

  try {
    const raw = await fs.readFile(reviewFile, "utf8");
    return JSON.parse(raw);
  } catch {
    return {
      projectId,
      acceptedCommit: "",
      changes: []
    };
  }
}

async function readHookContext(projectId) {
  const file = path.join(projectStateDir(projectId), "hook-context.json");
  try {
    const raw = await fs.readFile(file, "utf8");
    return JSON.parse(raw);
  } catch {
    return {
      source: "",
      eventName: "",
      sessionId: "",
      toolName: "",
      cwd: "",
      timestamp: "",
      transcriptPath: "",
      sequence: 0,
      consumedAt: "",
      lastScanAt: ""
    };
  }
}

async function writeHookContext(projectId, payload) {
  const file = path.join(projectStateDir(projectId), "hook-context.json");
  await fs.writeFile(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
}

function runWorker(command, args = []) {
  return new Promise((resolve, reject) => {
    execFile(
      "go",
      ["run", ".", command, ...args],
      {
        cwd: workerDir,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          GOCACHE: goCacheDir,
          GOENV: "off"
        }
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr || stdout || error.message));
          return;
        }

        try {
          resolve(JSON.parse(stdout));
        } catch (parseError) {
          reject(new Error(`Invalid worker response: ${stdout}`));
        }
      }
    );
  });
}

function createWatchState(project) {
  return {
    project,
    fsWatcher: null,
    timer: null,
    poller: null,
    running: false,
    status: "idle",
    lastEventAt: null,
    lastScanAt: null,
    lastError: "",
    lastReason: "startup"
  };
}

function normalizeHookPayload(payload) {
  return {
    source: String(payload.source || payload.agent || payload.client || "hook"),
    eventName: String(payload.hook_event_name || payload.hookEventName || payload.event || payload.type || "hook"),
    sessionId: String(payload.session_id || payload.sessionId || ""),
    toolName: String(payload.tool_name || payload.toolName || payload.tool?.name || ""),
    cwd: String(payload.cwd || payload.projectPath || ""),
    timestamp: new Date().toISOString(),
    transcriptPath: String(payload.transcript_path || payload.transcriptPath || ""),
    sequence: ++hookSequence,
    consumedAt: "",
    lastScanAt: ""
  };
}

async function resolveProjectForHook(payload) {
  const rawCwd = String(payload.cwd || payload.projectPath || "").trim();
  if (!rawCwd) {
    return null;
  }
  const cwd = path.resolve(rawCwd);

  const projects = await readProjects();
  const matches = projects
    .filter((project) => cwd === project.path || cwd.startsWith(`${project.path}${path.sep}`))
    .sort((left, right) => right.path.length - left.path.length);

  return matches[0] || null;
}

async function scanProjectWithWorker(projectId, reason = "manual") {
  const projects = await readProjects();
  const project = projects.find((item) => item.id === projectId);
  if (!project) {
    throw new Error(`Project ${projectId} not found`);
  }

  const state = watcherState.get(projectId);
  if (state) {
    if (state.running) {
      return { ok: true, message: "Scan already in progress." };
    }

    state.running = true;
    state.status = "scanning";
    state.lastReason = reason;
    state.lastError = "";
  }

  try {
    const result = await runWorker("scan", [
      "--project-id",
      projectId,
      "--project-path",
      project.path,
      "--state-dir",
      projectStateDir(projectId)
    ]);

    if (state) {
      state.status = "watching";
      state.lastScanAt = new Date().toISOString();
    }

    return result;
  } catch (error) {
    if (state) {
      state.status = "error";
      state.lastError = error.message;
      state.lastScanAt = new Date().toISOString();
    }
    throw error;
  } finally {
    if (state) {
      state.running = false;
    }
  }
}

function scheduleProjectScan(projectId, reason = "fs-event", delayMs = 450) {
  const state = watcherState.get(projectId);
  if (!state) {
    return;
  }

  state.lastEventAt = new Date().toISOString();
  state.lastReason = reason;

  if (state.timer) {
    clearTimeout(state.timer);
  }

  state.timer = setTimeout(() => {
    state.timer = null;
    scanProjectWithWorker(projectId, reason).catch(() => {});
  }, delayMs);
}

function startProjectWatcher(project) {
  if (watcherState.has(project.id)) {
    const current = watcherState.get(project.id);
    current.project = project;
    return current;
  }

  const state = createWatchState(project);
  watcherState.set(project.id, state);

  state.poller = setInterval(() => {
    scanProjectWithWorker(project.id, "polling").catch(() => {});
  }, 5000);

  try {
    state.fsWatcher = watch(
      project.path,
      { recursive: true },
      (_eventType, filename) => {
        if (!filename) {
          scheduleProjectScan(project.id, "unknown-fs-event");
          return;
        }

        const relative = String(filename);
        if (
          relative.includes(".git") ||
          relative.includes("node_modules") ||
          relative.includes("dist") ||
          relative.includes(".next")
        ) {
          return;
        }

        scheduleProjectScan(project.id, `fs:${relative}`);
      }
    );
    state.status = "watching";
  } catch (error) {
    state.status = "watching";
    state.lastError = `fs.watch unavailable, polling fallback active: ${error.message}`;
  }

  return state;
}

async function bootstrapWatchers() {
  await ensureRuntime();
  const projects = await readProjects();
  for (const project of projects) {
    startProjectWatcher(project);
  }
}

async function buildProjectSummary(project, reviewState) {
  const pendingCount = reviewState.changes.filter((change) => change.status === "pending").length;
  const acceptedCount = reviewState.changes.filter((change) => change.status === "accepted").length;
  const watch = watcherState.get(project.id);
  const hook = await readHookContext(project.id);

  return {
    ...project,
    pendingCount,
    acceptedCount,
    latestChangeAt: reviewState.changes[0]?.createdAt || null,
    watchStatus: watch?.status || "idle",
    watchLastEventAt: watch?.lastEventAt || null,
    watchLastScanAt: watch?.lastScanAt || null,
    watchLastError: watch?.lastError || "",
    hookEventName: hook.eventName || "",
    hookToolName: hook.toolName || "",
    hookSessionId: hook.sessionId || "",
    hookLastSeenAt: hook.timestamp || null
  };
}

async function registerProject(body) {
  const name = (body.name || "").trim();
  const targetPath = normalizeProjectPath(body.path);

  if (!name || !targetPath) {
    throw new Error("Both name and path are required.");
  }

  const stat = await fs.stat(targetPath);
  if (!stat.isDirectory()) {
    throw new Error("Project path must be a directory.");
  }

  const projects = await readProjects();
  const existing = projects.find((project) => project.path === targetPath);
  if (existing) {
    return existing;
  }

  const id = `proj_${Date.now().toString(36)}`;
  const project = {
    id,
    name,
    path: targetPath,
    createdAt: new Date().toISOString()
  };

  await fs.mkdir(projectStateDir(id), { recursive: true });
  await runWorker("init", [
    "--project-id",
    id,
    "--project-path",
    targetPath,
    "--state-dir",
    projectStateDir(id)
  ]);

  projects.unshift(project);
  await writeProjects(projects);
  startProjectWatcher(project);

  return project;
}

const server = createServer(async (req, res) => {
  if (!req.url || !req.method) {
    notFound(res);
    return;
  }

  if (req.method === "OPTIONS") {
    sendJson(res, 200, { ok: true });
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const parts = url.pathname.split("/").filter(Boolean);

  try {
    await ensureRuntime();

    if (req.method === "GET" && url.pathname === "/api/health") {
      sendJson(res, 200, { ok: true, runtimeDir });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/projects") {
      const projects = await readProjects();
      const hydrated = await Promise.all(
        projects.map(async (project) => buildProjectSummary(project, await readReviewState(project.id)))
      );
      sendJson(res, 200, hydrated);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/projects") {
      const body = await readBody(req);
      const project = await registerProject(body);
      sendJson(res, 201, project);
      return;
    }

    if (parts[0] === "api" && parts[1] === "projects" && parts[2]) {
      const projectId = parts[2];
      const projects = await readProjects();
      const project = projects.find((item) => item.id === projectId);

      if (!project) {
        notFound(res);
        return;
      }

      if (req.method === "GET" && parts.length === 3) {
        sendJson(res, 200, await buildProjectSummary(project, await readReviewState(projectId)));
        return;
      }

      if (req.method === "POST" && parts[3] === "scan") {
        const result = await scanProjectWithWorker(projectId, "manual");
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && parts[3] === "changes") {
        const reviewState = await readReviewState(projectId);
        sendJson(res, 200, reviewState);
        return;
      }

      if (req.method === "POST" && parts[3] === "changes" && parts[4] && parts[5]) {
        const changeId = parts[4];
        const action = parts[5];

        if (action !== "accept" && action !== "reject") {
          notFound(res);
          return;
        }

        const result = await runWorker(action, [
          "--project-id",
          projectId,
          "--project-path",
          project.path,
          "--state-dir",
          projectStateDir(projectId),
          "--change-id",
          changeId
        ]);
        sendJson(res, 200, result);
        return;
      }
    }

    if (req.method === "POST" && url.pathname === "/api/hooks/agent-cli") {
      const payload = await readBody(req);
      const project = await resolveProjectForHook(payload);
      if (!project) {
        sendJson(res, 202, { ok: true, matched: false });
        return;
      }

      const normalized = normalizeHookPayload(payload);
      await writeHookContext(project.id, normalized);

      const state = watcherState.get(project.id) || startProjectWatcher(project);
      state.lastEventAt = normalized.timestamp;
      state.lastReason = `hook:${normalized.eventName}`;
      state.status = state.running ? "scanning" : "watching";

      const shouldScanImmediately = normalized.eventName === "PostToolUse" || normalized.eventName === "post_tool_use";
      if (shouldScanImmediately) {
        scheduleProjectScan(project.id, `hook:${normalized.eventName}`, 120);
      }

      sendJson(res, 200, {
        ok: true,
        matched: true,
        projectId: project.id,
        eventName: normalized.eventName
      });
      return;
    }

    notFound(res);
  } catch (error) {
    sendJson(res, 500, { error: error.message });
  }
});

bootstrapWatchers().catch((error) => {
  console.error(`Failed to bootstrap watchers: ${error.message}`);
});

server.listen(port, host, () => {
  console.log(`Agent Reviewer API listening on http://${host}:${port}`);
});
