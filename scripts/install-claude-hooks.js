#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const hookScript = path.join(rootDir, "hooks", "agent-review-hook.js");
const claudeDir = path.join(os.homedir(), ".claude");
const settingsPath = path.join(claudeDir, "settings.json");

function loadSettings() {
  if (!fs.existsSync(settingsPath)) {
    return {};
  }

  try {
    return JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch {
    const backupPath = `${settingsPath}.agent-review-backup`;
    fs.copyFileSync(settingsPath, backupPath);
    return {};
  }
}

function ensureHook(settings, eventName) {
  settings.hooks = settings.hooks || {};
  settings.hooks[eventName] = settings.hooks[eventName] || [];

  const command = `node ${hookScript}`;
  const exists = settings.hooks[eventName].some((entry) =>
    Array.isArray(entry.hooks) &&
    entry.hooks.some((hook) => hook.type === "command" && hook.command === command)
  );

  if (!exists) {
    settings.hooks[eventName].push({
      hooks: [
        {
          type: "command",
          command,
          timeout: 10
        }
      ]
    });
  }
}

function main() {
  fs.mkdirSync(claudeDir, { recursive: true });
  const settings = loadSettings();

  for (const eventName of ["SessionStart", "PostToolUse", "Stop", "SessionEnd"]) {
    ensureHook(settings, eventName);
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  console.log(`Updated Claude hooks in ${settingsPath}`);
  console.log(`Hook command: node ${hookScript}`);
  console.log("Agent Reviewer endpoint: http://127.0.0.1:8787/api/hooks/agent-cli");
}

main();
