// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Command pr-issue-gate is the decision logic of the PR issue gate workflow
// (.github/workflows/pr-issue-gate.yaml). It closes a pull request from an
// author without write access unless the description names an open issue of
// this repository that is assigned to the author, with a closing keyword.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	marker   = "<!-- karta:pr-issue-gate -->"
	botLogin = "github-actions[bot]"
	// maxIssueReferences limits the issue requests of one run. The author
	// controls the description, and every edit starts a new run.
	maxIssueReferences = 10
)

// gate checks one pull request through the GitHub REST API.
type gate struct {
	api     string
	token   string
	client  *http.Client
	owner   string
	repo    string
	enforce bool
	log     io.Writer
	summary io.Writer
}

type user struct {
	Login string `json:"login"`
	Type  string `json:"type"`
}

type pullRequest struct {
	State string `json:"state"`
	User  user   `json:"user"`
	Body  string `json:"body"`
	Base  struct {
		Repo struct {
			DefaultBranch string `json:"default_branch"`
		} `json:"repo"`
	} `json:"base"`
}

type issueEvent struct {
	Event string `json:"event"`
	Actor *user  `json:"actor"`
}

type issue struct {
	State       string    `json:"state"`
	HTMLURL     string    `json:"html_url"`
	Assignees   []user    `json:"assignees"`
	PullRequest *struct{} `json:"pull_request"`
}

type issueComment struct {
	User *user  `json:"user"`
	Body string `json:"body"`
}

// statusError is a GitHub API response with an unexpected status code.
type statusError struct {
	method string
	url    string
	status int
}

var (
	htmlComment = regexp.MustCompile(`(?s)<!--.*?-->`)
	nextLink    = regexp.MustCompile(`<([^>]+)>;\s*rel="next"`)
)

func main() {
	fail := func(err error) {
		fmt.Printf("::error::%s\n", escapeCommand(err.Error()))
		os.Exit(1)
	}

	var payload struct {
		PullRequest struct {
			Number int `json:"number"`
		} `json:"pull_request"`
	}
	data, err := os.ReadFile(os.Getenv("GITHUB_EVENT_PATH"))
	if err != nil {
		fail(fmt.Errorf("read the event payload: %w", err))
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		fail(fmt.Errorf("parse the event payload: %w", err))
	}
	owner, repo, ok := strings.Cut(os.Getenv("GITHUB_REPOSITORY"), "/")
	if !ok || payload.PullRequest.Number == 0 {
		fail(errors.New("GITHUB_REPOSITORY or the pull request number is missing"))
	}

	summary := io.Discard
	if path := os.Getenv("GITHUB_STEP_SUMMARY"); path != "" {
		f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0o644)
		if err != nil {
			fail(fmt.Errorf("open the job summary: %w", err))
		}
		defer f.Close()
		summary = f
	}
	api := os.Getenv("GITHUB_API_URL")
	if api == "" {
		api = "https://api.github.com"
	}

	g := &gate{
		api:     api,
		token:   os.Getenv("GITHUB_TOKEN"),
		client:  &http.Client{Timeout: 30 * time.Second},
		owner:   owner,
		repo:    repo,
		enforce: os.Getenv("PR_GATE_ENFORCE") == "true",
		log:     os.Stdout,
		summary: summary,
	}
	if err := g.check(context.Background(), payload.PullRequest.Number); err != nil {
		fail(err)
	}
}

// check closes pull request number unless it passes the gate. An API error
// stops the check before any write.
func (g *gate) check(ctx context.Context, number int) error {
	prPath := fmt.Sprintf("/repos/%s/%s/pulls/%d", g.owner, g.repo, number)
	issuePath := fmt.Sprintf("/repos/%s/%s/issues/%d", g.owner, g.repo, number)

	// Read the pull request again: the event payload can be older than the
	// current body and state.
	var pr pullRequest
	if err := g.call(ctx, http.MethodGet, prPath, nil, &pr); err != nil {
		return err
	}
	author := pr.User.Login
	if pr.State != "open" {
		fmt.Fprintf(g.log, "#%d is %s. Nothing to check.\n", number, pr.State)
		return nil
	}
	if pr.User.Type == "Bot" {
		fmt.Fprintf(g.log, "@%s is a bot. The check does not apply.\n", author)
		return nil
	}
	write, err := g.hasWriteAccess(ctx, author)
	if err != nil {
		return err
	}
	if write {
		fmt.Fprintf(g.log, "@%s has write access. The check does not apply.\n", author)
		return nil
	}

	events, err := getAll[issueEvent](ctx, g, issuePath+"/events")
	if err != nil {
		return err
	}
	for _, e := range events {
		if e.Event != "reopened" || e.Actor == nil {
			continue
		}
		write, err := g.hasWriteAccess(ctx, e.Actor.Login)
		if err != nil {
			return err
		}
		if write {
			fmt.Fprintf(g.log, "@%s reopened #%d with write access. The check does not apply.\n", e.Actor.Login, number)
			return nil
		}
	}

	repoRef := regexp.QuoteMeta(g.owner + "/" + g.repo)
	pattern := regexp.MustCompile(`(?i)\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+` +
		`(?:#|` + repoRef + `#|https://github\.com/` + repoRef + `/issues/)(\d+)\b`)
	var numbers []int
	for _, m := range pattern.FindAllStringSubmatch(htmlComment.ReplaceAllString(pr.Body, ""), -1) {
		n, err := strconv.Atoi(m[1])
		if err == nil && !slices.Contains(numbers, n) {
			numbers = append(numbers, n)
		}
	}

	var problems []string
	switch {
	case len(numbers) == 0:
		problems = append(problems, "The description has no closing keyword with an issue of this repository, such as `Fixes #123`.")
	case len(numbers) > maxIssueReferences:
		problems = append(problems, fmt.Sprintf("The check reads only the first %d issue references. It ignores the rest.", maxIssueReferences))
		numbers = numbers[:maxIssueReferences]
	}
	issuePrefix := strings.ToLower(fmt.Sprintf("https://github.com/%s/%s/issues/", g.owner, g.repo))
	for _, n := range numbers {
		var is issue
		err := g.call(ctx, http.MethodGet, fmt.Sprintf("/repos/%s/%s/issues/%d", g.owner, g.repo, n), nil, &is)
		var se *statusError
		switch {
		case errors.As(err, &se) && (se.status == http.StatusNotFound || se.status == http.StatusGone):
			problems = append(problems, fmt.Sprintf("#%d does not exist in this repository.", n))
		case err != nil:
			return err
		case is.PullRequest != nil:
			problems = append(problems, fmt.Sprintf("#%d is a pull request, not an issue.", n))
		case !strings.HasPrefix(strings.ToLower(is.HTMLURL), issuePrefix):
			problems = append(problems, fmt.Sprintf("#%d moved to another repository.", n))
		case is.State != "open":
			problems = append(problems, fmt.Sprintf("#%d is closed.", n))
		case !slices.ContainsFunc(is.Assignees, func(a user) bool { return strings.EqualFold(a.Login, author) }):
			problems = append(problems, fmt.Sprintf("#%d is not assigned to @%s.", n, author))
		default:
			fmt.Fprintf(g.log, "#%d is open and assigned to @%s. The check passes.\n", n, author)
			return nil
		}
	}

	var list strings.Builder
	for _, p := range problems {
		fmt.Fprintf(&list, "- %s\n", p)
	}
	outcome := "PR_GATE_ENFORCE is not \"true\". The job changes nothing."
	if g.enforce {
		outcome = "The job comments and closes the pull request."
	}
	fmt.Fprintf(g.summary, "### #%d fails the issue gate\n\n%s\n%s\n", number, list.String(), outcome)
	if !g.enforce {
		fmt.Fprintf(g.log, "::notice::%s\n", escapeCommand(fmt.Sprintf("Dry run: #%d would be closed. %s", number, strings.Join(problems, " "))))
		return nil
	}

	// The marker check stops a re-run from posting the same comment twice.
	// Only a comment by the bot counts, so a quoted marker does not.
	comments, err := getAll[issueComment](ctx, g, issuePath+"/comments")
	if err != nil {
		return err
	}
	posted := slices.ContainsFunc(comments, func(c issueComment) bool {
		return c.User != nil && c.User.Login == botLogin && strings.Contains(c.Body, marker)
	})
	if !posted {
		contributing := fmt.Sprintf("https://github.com/%s/%s/blob/%s/CONTRIBUTING.md#before-you-start", g.owner, g.repo, pr.Base.Repo.DefaultBranch)
		body := strings.Join([]string{
			fmt.Sprintf("@%s, this pull request is closed because it does not reference an issue that is assigned to you.", author),
			"",
			"A pull request from an author without write access must name an open issue of this repository with a closing keyword. The issue must be assigned to the author of the pull request.",
			"",
			strings.TrimSuffix(list.String(), "\n"),
			"",
			"To continue:",
			"",
			"1. Find an open issue for this change, or open a new issue.",
			"2. Comment on the issue and ask a maintainer to assign it to you.",
			"3. After the assignment, put `Fixes #<issue number>` in the pull request description.",
			"4. Open a new pull request, or ask a maintainer to reopen this one.",
			"",
			fmt.Sprintf("The full rules are in [CONTRIBUTING.md](%s).", contributing),
			"",
			marker,
		}, "\n")
		if err := g.call(ctx, http.MethodPost, issuePath+"/comments", map[string]string{"body": body}, nil); err != nil {
			return err
		}
	}
	if err := g.call(ctx, http.MethodPatch, prPath, map[string]string{"state": "closed"}, nil); err != nil {
		return err
	}
	fmt.Fprintf(g.log, "Closed #%d.\n", number)
	return nil
}

// hasWriteAccess reports whether login can push to the repository. The legacy
// permission field reports maintain as write and triage as read, so admin and
// write cover every role with write access.
func (g *gate) hasWriteAccess(ctx context.Context, login string) (bool, error) {
	var level struct {
		Permission string `json:"permission"`
	}
	err := g.call(ctx, http.MethodGet, fmt.Sprintf("/repos/%s/%s/collaborators/%s/permission", g.owner, g.repo, login), nil, &level)
	var se *statusError
	if errors.As(err, &se) && se.status == http.StatusNotFound {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return level.Permission == "admin" || level.Permission == "write", nil
}

// getAll reads every page of a list endpoint by following the next links.
func getAll[T any](ctx context.Context, g *gate, path string) ([]T, error) {
	var all []T
	url := g.api + path + "?per_page=100"
	for url != "" {
		var page []T
		header, err := g.do(ctx, http.MethodGet, url, nil, &page)
		if err != nil {
			return nil, err
		}
		all = append(all, page...)
		url = ""
		if m := nextLink.FindStringSubmatch(header.Get("Link")); m != nil {
			url = m[1]
		}
	}
	return all, nil
}

// call sends one request to an API path. See do.
func (g *gate) call(ctx context.Context, method, path string, in, out any) error {
	_, err := g.do(ctx, method, g.api+path, in, out)
	return err
}

// do sends one request with an optional JSON body, decodes a JSON response
// into out when out is not nil, and returns the response header.
func (g *gate) do(ctx context.Context, method, url string, in, out any) (http.Header, error) {
	var body io.Reader
	if in != nil {
		data, err := json.Marshal(in)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("Authorization", "Bearer "+g.token)
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := g.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, &statusError{method: method, url: url, status: resp.StatusCode}
	}
	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			return nil, fmt.Errorf("%s %s: decode the response: %w", method, url, err)
		}
	}
	return resp.Header, nil
}

func (e *statusError) Error() string {
	return fmt.Sprintf("%s %s: HTTP %d", e.method, e.url, e.status)
}

// escapeCommand escapes a message for a GitHub Actions workflow command.
func escapeCommand(s string) string {
	return strings.NewReplacer("%", "%25", "\r", "%0D", "\n", "%0A").Replace(s)
}
