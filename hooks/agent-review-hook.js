#!/usr/bin/env node

import { readFileSync } from "node:fs";
import process from "node:process";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main() {
  const raw = await readStdin();
  let payload = {};

  if (raw) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = { raw };
    }
  }

  const body = {
    ...payload,
    source: payload.source || process.env.AGENT_REVIEW_SOURCE || "claude-code",
    cwd: payload.cwd || process.cwd(),
    hook_event_name:
      payload.hook_event_name ||
      payload.hookEventName ||
      process.env.CLAUDE_HOOK_EVENT ||
      process.env.HOOK_EVENT_NAME ||
      "hook",
    transcript_path: payload.transcript_path || payload.transcriptPath || process.env.CLAUDE_TRANSCRIPT_PATH || ""
  };

  const endpoint = process.env.AGENT_REVIEW_ENDPOINT || "http://127.0.0.1:8787/api/hooks/agent-cli";
  await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });
}

main().catch((error) => {
  process.stderr.write(`agent-review-hook failed: ${error.message}\n`);
  process.exitCode = 0;
});
