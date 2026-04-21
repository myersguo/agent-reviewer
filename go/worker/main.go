package main

import (
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type summary struct {
	Files      int `json:"files"`
	Insertions int `json:"insertions"`
	Deletions  int `json:"deletions"`
}

type change struct {
	ID        string   `json:"id"`
	Commit    string   `json:"commit"`
	Parent    string   `json:"parentCommit"`
	CreatedAt string   `json:"createdAt"`
	Status    string   `json:"status"`
	Summary   summary  `json:"summary"`
	Files     []string `json:"files"`
	Patch     string   `json:"patch"`
	Source    string   `json:"source"`
	EventName string   `json:"eventName"`
	SessionID string   `json:"sessionId"`
	ToolName  string   `json:"toolName"`
}

type reviewState struct {
	ProjectID      string   `json:"projectId"`
	AcceptedCommit string   `json:"acceptedCommit"`
	Changes        []change `json:"changes"`
}

type hookContext struct {
	Source     string `json:"source"`
	EventName  string `json:"eventName"`
	SessionID  string `json:"sessionId"`
	ToolName   string `json:"toolName"`
	Cwd        string `json:"cwd"`
	Timestamp  string `json:"timestamp"`
	Transcript string `json:"transcriptPath"`
	Sequence   int64  `json:"sequence"`
	ConsumedAt string `json:"consumedAt"`
	LastScanAt string `json:"lastScanAt"`
}

type commandEnv struct {
	projectID   string
	projectPath string
	stateDir    string
	changeID    string
}

func main() {
	if len(os.Args) < 2 {
		fail(errors.New("missing command"))
	}

	command := os.Args[1]
	switch command {
	case "init":
		runWithEnv(command, initProject)
	case "scan":
		runWithEnv(command, scanProject)
	case "accept":
		runWithEnv(command, acceptChange)
	case "reject":
		runWithEnv(command, rejectChange)
	default:
		fail(fmt.Errorf("unknown command: %s", command))
	}
}

func runWithEnv(command string, fn func(commandEnv) (any, error)) {
	env, err := parseFlags(command, os.Args[2:])
	if err != nil {
		fail(err)
	}

	result, err := fn(env)
	if err != nil {
		fail(err)
	}

	writeJSON(result)
}

func parseFlags(command string, args []string) (commandEnv, error) {
	fs := flag.NewFlagSet(command, flag.ContinueOnError)
	var env commandEnv
	fs.StringVar(&env.projectID, "project-id", "", "tracked project id")
	fs.StringVar(&env.projectPath, "project-path", "", "tracked project path")
	fs.StringVar(&env.stateDir, "state-dir", "", "worker state directory")
	fs.StringVar(&env.changeID, "change-id", "", "review change id")
	fs.SetOutput(io.Discard)

	if err := fs.Parse(args); err != nil {
		return commandEnv{}, err
	}

	if env.projectID == "" || env.projectPath == "" || env.stateDir == "" {
		return commandEnv{}, errors.New("project-id, project-path, and state-dir are required")
	}

	return env, nil
}

func initProject(env commandEnv) (any, error) {
	if err := os.MkdirAll(env.stateDir, 0o755); err != nil {
		return nil, err
	}

	shadowDir := filepath.Join(env.stateDir, "shadow")
	createdRepo := false
	if _, err := os.Stat(filepath.Join(shadowDir, ".git")); errors.Is(err, os.ErrNotExist) {
		createdRepo = true
		if err := syncProject(env.projectPath, shadowDir); err != nil {
			return nil, err
		}
		if _, err := runGit(shadowDir, "init"); err != nil {
			return nil, err
		}
		if _, err := runGit(shadowDir, "config", "user.name", "Agent Reviewer"); err != nil {
			return nil, err
		}
		if _, err := runGit(shadowDir, "config", "user.email", "agent-reviewer@local"); err != nil {
			return nil, err
		}
		if _, err := runGit(shadowDir, "add", "-A"); err != nil {
			return nil, err
		}
		status, err := runGit(shadowDir, "status", "--porcelain")
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(status) != "" {
			if _, err := runGit(shadowDir, "commit", "-m", "baseline"); err != nil {
				return nil, err
			}
		} else {
			if _, err := runGit(shadowDir, "commit", "--allow-empty", "-m", "baseline"); err != nil {
				return nil, err
			}
		}
	}

	head, err := gitHead(shadowDir)
	if err != nil {
		return nil, err
	}

	state, err := loadState(env.stateDir, env.projectID)
	if err != nil {
		return nil, err
	}
	if createdRepo || state.AcceptedCommit == "" {
		state.AcceptedCommit = head
		if err := saveState(env.stateDir, state); err != nil {
			return nil, err
		}
	}

	return map[string]any{
		"ok":             true,
		"projectId":      env.projectID,
		"acceptedCommit": head,
	}, nil
}

func scanProject(env commandEnv) (any, error) {
	if _, err := initProject(env); err != nil {
		return nil, err
	}

	shadowDir := filepath.Join(env.stateDir, "shadow")
	state, err := loadState(env.stateDir, env.projectID)
	if err != nil {
		return nil, err
	}

	if err := syncProject(env.projectPath, shadowDir); err != nil {
		return nil, err
	}

	status, err := runGit(shadowDir, "status", "--porcelain")
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(status) == "" {
		return map[string]any{
			"ok":      true,
			"message": "No new changes detected.",
			"state":   state,
		}, nil
	}

	if _, err := runGit(shadowDir, "add", "-A"); err != nil {
		return nil, err
	}

	changeTime := time.Now().UTC()
	if _, err := runGit(shadowDir, "commit", "-m", fmt.Sprintf("scan %s", changeTime.Format(time.RFC3339))); err != nil {
		return nil, err
	}

	head, err := gitHead(shadowDir)
	if err != nil {
		return nil, err
	}
	parent, err := runGit(shadowDir, "rev-parse", head+"^")
	if err != nil {
		return nil, err
	}

	patch, err := runGitRaw(shadowDir, "show", "--format=", "--unified=3", head)
	if err != nil {
		return nil, err
	}
	files, stats, err := gitChangeDetails(shadowDir, head)
	if err != nil {
		return nil, err
	}

	entry := change{
		ID:        makeChangeID(head),
		Commit:    strings.TrimSpace(head),
		Parent:    strings.TrimSpace(parent),
		CreatedAt: changeTime.Format(time.RFC3339),
		Status:    "pending",
		Summary:   stats,
		Files:     files,
		Patch:     patch,
	}
	ctx, err := loadHookContext(env.stateDir)
	if err == nil && ctx.Sequence > 0 && ctx.ConsumedAt == "" {
		entry.Source = fallback(ctx.Source, "watcher")
		entry.EventName = ctx.EventName
		entry.SessionID = ctx.SessionID
		entry.ToolName = ctx.ToolName
		ctx.ConsumedAt = changeTime.Format(time.RFC3339)
		ctx.LastScanAt = changeTime.Format(time.RFC3339)
		_ = saveHookContext(env.stateDir, ctx)
	} else {
		entry.Source = "watcher"
	}

	state.Changes = append([]change{entry}, state.Changes...)
	if err := saveState(env.stateDir, state); err != nil {
		return nil, err
	}

	return map[string]any{
		"ok":      true,
		"message": "Change recorded.",
		"change":  entry,
		"state":   state,
	}, nil
}

func acceptChange(env commandEnv) (any, error) {
	state, err := loadState(env.stateDir, env.projectID)
	if err != nil {
		return nil, err
	}

	found := false
	for index := range state.Changes {
		if state.Changes[index].ID == env.changeID {
			state.Changes[index].Status = "accepted"
			state.AcceptedCommit = state.Changes[index].Commit
			found = true
			break
		}
	}

	if !found {
		return nil, fmt.Errorf("change %s not found", env.changeID)
	}

	if err := saveState(env.stateDir, state); err != nil {
		return nil, err
	}

	return map[string]any{
		"ok":      true,
		"message": "Change accepted.",
		"state":   state,
	}, nil
}

func rejectChange(env commandEnv) (any, error) {
	state, err := loadState(env.stateDir, env.projectID)
	if err != nil {
		return nil, err
	}
	if len(state.Changes) == 0 {
		return nil, errors.New("no changes available")
	}

	targetIndex := -1
	for index := range state.Changes {
		if state.Changes[index].ID == env.changeID {
			targetIndex = index
			break
		}
	}
	if targetIndex == -1 {
		return nil, fmt.Errorf("change %s not found", env.changeID)
	}
	if state.Changes[targetIndex].Status != "pending" {
		return nil, errors.New("only pending changes can be rejected")
	}

	latestPendingIndex := -1
	for index := range state.Changes {
		if state.Changes[index].Status == "pending" {
			latestPendingIndex = index
			break
		}
	}
	if latestPendingIndex != targetIndex {
		return nil, errors.New("MVP only supports rejecting the latest pending change")
	}

	shadowDir := filepath.Join(env.stateDir, "shadow")
	patchPath := filepath.Join(env.stateDir, env.changeID+".patch")
	patch := state.Changes[targetIndex].Patch
	if !strings.HasSuffix(patch, "\n") {
		patch += "\n"
	}
	if err := os.WriteFile(patchPath, []byte(patch), 0o644); err != nil {
		return nil, err
	}
	defer os.Remove(patchPath)

	if _, err := runGit(env.projectPath, "apply", "-R", "--reject", "--whitespace=nowarn", patchPath); err != nil {
		return nil, err
	}
	if _, err := runGit(shadowDir, "reset", "--hard", state.Changes[targetIndex].Parent); err != nil {
		return nil, err
	}

	state.Changes[targetIndex].Status = "rejected"
	if err := saveState(env.stateDir, state); err != nil {
		return nil, err
	}

	return map[string]any{
		"ok":      true,
		"message": "Latest pending change rejected.",
		"state":   state,
	}, nil
}

func loadState(stateDir, projectID string) (reviewState, error) {
	file := filepath.Join(stateDir, "review-state.json")
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return reviewState{
			ProjectID: projectID,
			Changes:   []change{},
		}, nil
	}
	if err != nil {
		return reviewState{}, err
	}

	var state reviewState
	if err := json.Unmarshal(raw, &state); err != nil {
		return reviewState{}, err
	}

	if state.ProjectID == "" {
		state.ProjectID = projectID
	}

	return state, nil
}

func saveState(stateDir string, state reviewState) error {
	sort.SliceStable(state.Changes, func(i, j int) bool {
		return state.Changes[i].CreatedAt > state.Changes[j].CreatedAt
	})

	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(stateDir, "review-state.json"), append(raw, '\n'), 0o644)
}

func loadHookContext(stateDir string) (hookContext, error) {
	file := filepath.Join(stateDir, "hook-context.json")
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return hookContext{}, nil
	}
	if err != nil {
		return hookContext{}, err
	}

	var ctx hookContext
	if err := json.Unmarshal(raw, &ctx); err != nil {
		return hookContext{}, err
	}
	return ctx, nil
}

func saveHookContext(stateDir string, ctx hookContext) error {
	raw, err := json.MarshalIndent(ctx, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(stateDir, "hook-context.json"), append(raw, '\n'), 0o644)
}

func syncProject(srcDir, dstDir string) error {
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return err
	}

	seen := map[string]bool{}
	err := filepath.WalkDir(srcDir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		relative, err := filepath.Rel(srcDir, path)
		if err != nil {
			return err
		}
		if relative == "." {
			return nil
		}

		if shouldIgnore(relative) {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}

		targetPath := filepath.Join(dstDir, relative)
		seen[relative] = true

		if entry.IsDir() {
			return os.MkdirAll(targetPath, 0o755)
		}

		if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
			return err
		}
		return copyFile(path, targetPath)
	})
	if err != nil {
		return err
	}

	return filepath.WalkDir(dstDir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		relative, err := filepath.Rel(dstDir, path)
		if err != nil {
			return err
		}
		if relative == "." || relative == ".git" || strings.HasPrefix(relative, ".git"+string(filepath.Separator)) {
			if relative == ".git" && entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}

		if !seen[relative] {
			return os.RemoveAll(path)
		}

		return nil
	})
}

func shouldIgnore(relative string) bool {
	parts := strings.Split(relative, string(filepath.Separator))
	for _, part := range parts {
		switch part {
		case ".git", "node_modules", "dist", "build", ".next", ".turbo", ".agent-reviewer-runtime":
			return true
		}
	}
	return false
}

func copyFile(src, dst string) error {
	source, err := os.Open(src)
	if err != nil {
		return err
	}
	defer source.Close()

	info, err := source.Stat()
	if err != nil {
		return err
	}

	target, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode())
	if err != nil {
		return err
	}
	defer target.Close()

	_, err = io.Copy(target, source)
	return err
}

func gitHead(dir string) (string, error) {
	return runGit(dir, "rev-parse", "HEAD")
}

func gitChangeDetails(dir, commit string) ([]string, summary, error) {
	output, err := runGit(dir, "show", "--numstat", "--format=", commit)
	if err != nil {
		return nil, summary{}, err
	}

	files := []string{}
	stats := summary{}
	for _, line := range strings.Split(strings.TrimSpace(output), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.Fields(line)
		if len(parts) < 3 {
			continue
		}
		files = append(files, parts[2])
		stats.Files++
		if parts[0] != "-" {
			stats.Insertions += atoi(parts[0])
		}
		if parts[1] != "-" {
			stats.Deletions += atoi(parts[1])
		}
	}

	sort.Strings(files)
	return files, stats, nil
}

func atoi(value string) int {
	var total int
	for _, r := range value {
		if r < '0' || r > '9' {
			return total
		}
		total = total*10 + int(r-'0')
	}
	return total
}

func makeChangeID(commit string) string {
	hash := sha1.Sum([]byte(commit + time.Now().UTC().Format(time.RFC3339Nano)))
	return "chg_" + hex.EncodeToString(hash[:])[:10]
}

func fallback(value, defaultValue string) string {
	if strings.TrimSpace(value) == "" {
		return defaultValue
	}
	return value
}

func runGit(dir string, args ...string) (string, error) {
	output, err := runGitRaw(dir, args...)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(output), nil
}

func runGitRaw(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	output, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("git %s failed: %s", strings.Join(args, " "), strings.TrimSpace(string(output)))
	}
	return string(output), nil
}

func writeJSON(value any) {
	raw, err := json.Marshal(value)
	if err != nil {
		fail(err)
	}
	fmt.Println(string(raw))
}

func fail(err error) {
	writeJSON(map[string]any{
		"ok":    false,
		"error": err.Error(),
	})
	os.Exit(1)
}
