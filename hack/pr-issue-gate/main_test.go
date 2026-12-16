// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
)

const (
	owner    = "dsx-ai-factory"
	repo     = "workload-map"
	prNumber = 42
)

// fakeGitHub serves the API calls of the gate from in-memory state and
// records every write.
type fakeGitHub struct {
	pr         map[string]any
	perms      map[string]string
	permStatus int
	issues     map[int]map[string]any
	issueGets  int
	events     []map[string]any
	pageSize   int
	comments   []map[string]any
	posted     []string
	closed     bool
	tokens     []string
}

// gateCase is one pull request scenario and its expected outcome.
type gateCase struct {
	author      string
	authorType  string
	state       string
	body        string
	issues      map[int]map[string]any
	events      []map[string]any
	comments    []map[string]any
	pageSize    int
	permStatus  int
	dryRun      bool
	wantClosed  bool
	wantComment string
	wantLog     string
	wantStatus  int
}

func (f *fakeGitHub) server() *httptest.Server {
	mux := http.NewServeMux()
	reply := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		f.tokens = append(f.tokens, r.Header.Get("Authorization"))
		http.NotFound(w, r)
	})
	mux.HandleFunc("GET /repos/{owner}/{repo}/pulls/{number}", func(w http.ResponseWriter, r *http.Request) {
		f.tokens = append(f.tokens, r.Header.Get("Authorization"))
		reply(w, f.pr)
	})
	mux.HandleFunc("PATCH /repos/{owner}/{repo}/pulls/{number}", func(w http.ResponseWriter, r *http.Request) {
		var in map[string]string
		_ = json.NewDecoder(r.Body).Decode(&in)
		f.closed = in["state"] == "closed"
		reply(w, f.pr)
	})
	mux.HandleFunc("GET /repos/{owner}/{repo}/collaborators/{user}/permission", func(w http.ResponseWriter, r *http.Request) {
		if f.permStatus != 0 {
			w.WriteHeader(f.permStatus)
			return
		}
		permission, ok := f.perms[strings.ToLower(r.PathValue("user"))]
		if !ok {
			http.NotFound(w, r)
			return
		}
		reply(w, map[string]string{"permission": permission})
	})
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/{number}/events", func(w http.ResponseWriter, r *http.Request) {
		if f.pageSize == 0 {
			reply(w, f.events)
			return
		}
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		page = max(page, 1)
		start := min((page-1)*f.pageSize, len(f.events))
		end := min(start+f.pageSize, len(f.events))
		if end < len(f.events) {
			w.Header().Set("Link", fmt.Sprintf(`<http://%s%s?per_page=100&page=%d>; rel="next"`, r.Host, r.URL.Path, page+1))
		}
		reply(w, f.events[start:end])
	})
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/{number}/comments", func(w http.ResponseWriter, r *http.Request) {
		reply(w, f.comments)
	})
	mux.HandleFunc("POST /repos/{owner}/{repo}/issues/{number}/comments", func(w http.ResponseWriter, r *http.Request) {
		var in map[string]string
		_ = json.NewDecoder(r.Body).Decode(&in)
		f.posted = append(f.posted, in["body"])
		w.WriteHeader(http.StatusCreated)
		reply(w, in)
	})
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/{number}", func(w http.ResponseWriter, r *http.Request) {
		f.issueGets++
		n, _ := strconv.Atoi(r.PathValue("number"))
		is, ok := f.issues[n]
		if !ok {
			http.NotFound(w, r)
			return
		}
		out := map[string]any{
			"html_url":  fmt.Sprintf("https://github.com/%s/%s/issues/%d", owner, repo, n),
			"state":     "open",
			"assignees": []any{},
		}
		for k, v := range is {
			out[k] = v
		}
		reply(w, out)
	})
	return httptest.NewServer(mux)
}

func assignedTo(login string, extra map[string]any) map[string]any {
	is := map[string]any{"assignees": []map[string]string{{"login": login}}}
	for k, v := range extra {
		is[k] = v
	}
	return is
}

var _ = Describe("check", func() {
	run := func(tc gateCase) (*fakeGitHub, string, string, error) {
		f := &fakeGitHub{
			pr: map[string]any{
				"state": "open",
				"user":  map[string]string{"login": "Outsider", "type": "User"},
				"body":  tc.body,
				"base":  map[string]any{"repo": map[string]string{"default_branch": "main"}},
			},
			perms:      map[string]string{"maint": "write", "admin1": "admin", "reader": "read"},
			permStatus: tc.permStatus,
			issues:     tc.issues,
			events:     tc.events,
			pageSize:   tc.pageSize,
			comments:   tc.comments,
		}
		if tc.author != "" {
			f.pr["user"] = map[string]string{"login": tc.author, "type": "User"}
		}
		if tc.authorType != "" {
			f.pr["user"].(map[string]string)["type"] = tc.authorType
		}
		if tc.state != "" {
			f.pr["state"] = tc.state
		}
		srv := f.server()
		defer srv.Close()

		var log, summary bytes.Buffer
		g := &gate{
			api:     srv.URL,
			token:   "test-token",
			client:  srv.Client(),
			owner:   owner,
			repo:    repo,
			enforce: !tc.dryRun,
			log:     &log,
			summary: &summary,
		}
		err := g.check(context.Background(), prNumber)
		return f, log.String(), summary.String(), err
	}

	DescribeTable("decides whether to close the pull request",
		func(tc gateCase) {
			f, log, _, err := run(tc)
			if tc.wantStatus != 0 {
				var se *statusError
				Expect(errors.As(err, &se)).To(BeTrue())
				Expect(se.status).To(Equal(tc.wantStatus))
				Expect(f.posted).To(BeEmpty())
				Expect(f.closed).To(BeFalse())
				return
			}
			Expect(err).NotTo(HaveOccurred())
			Expect(f.closed).To(Equal(tc.wantClosed))
			if tc.wantComment == "" {
				Expect(f.posted).To(BeEmpty())
			} else {
				Expect(f.posted).To(HaveLen(1))
				Expect(f.posted[0]).To(ContainSubstring(tc.wantComment))
			}
			if tc.wantLog != "" {
				Expect(log).To(ContainSubstring(tc.wantLog))
			}
		},
		Entry("closes a pull request from an author with write access",
			gateCase{author: "Maint", body: "just a fix", wantClosed: true, wantComment: "@Maint, this pull request is closed"}),
		Entry("closes a pull request from an admin", gateCase{author: "admin1", body: "just a fix", wantClosed: true, wantComment: "@admin1, this pull request is closed"}),
		Entry("passes a maintainer with an assigned issue",
			gateCase{author: "Maint", body: "Fixes #10", issues: map[int]map[string]any{10: assignedTo("maint", nil)}, wantLog: "#10 is open and assigned to @Maint"}),
		Entry("skips after a maintainer reopens their own pull request",
			gateCase{author: "Maint", events: []map[string]any{{"event": "reopened", "actor": map[string]string{"login": "Maint"}}}, wantLog: "@Maint reopened #42 with write access"}),
		Entry("skips a bot author", gateCase{author: "renovate[bot]", authorType: "Bot", wantLog: "is a bot"}),
		Entry("skips a closed pull request", gateCase{state: "closed", wantLog: "is closed. Nothing to check."}),
		Entry("closes a pull request with no issue", gateCase{body: "just a fix", wantClosed: true, wantComment: "no closing keyword"}),
		Entry("closes a pull request with only the template placeholder",
			gateCase{body: "## Related issue(s)\n\n<!-- Every PR must reference ... e.g. Fixes #000 -->\nFixes #\n\n## Checklist", wantClosed: true, wantComment: "no closing keyword"}),
		Entry("passes an assigned issue when the login case differs",
			gateCase{body: "Fixes #10", issues: map[int]map[string]any{10: assignedTo("outsider", nil)}, wantLog: "#10 is open and assigned to @Outsider"}),
		Entry("closes on an unassigned issue",
			gateCase{body: "Fixes #10", issues: map[int]map[string]any{10: {}}, wantClosed: true, wantComment: "#10 is not assigned to @Outsider"}),
		Entry("closes on a pull request number",
			gateCase{body: "Fixes #11", issues: map[int]map[string]any{11: assignedTo("outsider", map[string]any{"pull_request": map[string]any{}})}, wantClosed: true, wantComment: "#11 is a pull request"}),
		Entry("closes on a closed issue",
			gateCase{body: "Closes #12", issues: map[int]map[string]any{12: assignedTo("outsider", map[string]any{"state": "closed"})}, wantClosed: true, wantComment: "#12 is closed"}),
		Entry("closes on a missing issue", gateCase{body: "Resolves #99", wantClosed: true, wantComment: "#99 does not exist"}),
		Entry("closes on an issue that moved to another repository",
			gateCase{body: "Fixes #13", issues: map[int]map[string]any{13: assignedTo("outsider", map[string]any{"html_url": "https://github.com/other/repo/issues/13"})}, wantClosed: true, wantComment: "#13 moved to another repository"}),
		Entry("passes on the second reference",
			gateCase{body: "Fixes #10 and fixes #14", issues: map[int]map[string]any{10: {}, 14: assignedTo("outsider", nil)}, wantLog: "#14 is open and assigned"}),
		Entry("passes a full issue URL",
			gateCase{body: "Fixes https://github.com/dsx-ai-factory/workload-map/issues/10", issues: map[int]map[string]any{10: assignedTo("outsider", nil)}, wantLog: "The check passes"}),
		Entry("passes an owner/repo#N reference in another case",
			gateCase{body: "closes DSX-AI-Factory/workload-map#10.", issues: map[int]map[string]any{10: assignedTo("outsider", nil)}, wantLog: "The check passes"}),
		Entry("passes the colon form", gateCase{body: "Fixes: #10", issues: map[int]map[string]any{10: assignedTo("outsider", nil)}, wantLog: "The check passes"}),
		Entry("ignores a reference to another repository",
			gateCase{body: "Fixes other/repo#10", issues: map[int]map[string]any{10: assignedTo("outsider", nil)}, wantClosed: true, wantComment: "no closing keyword"}),
		Entry("ignores the Refs keyword", gateCase{body: "Refs #10", issues: map[int]map[string]any{10: assignedTo("outsider", nil)}, wantClosed: true, wantComment: "no closing keyword"}),
		Entry("ignores a reference inside an HTML comment",
			gateCase{body: "<!-- Fixes #10 -->", issues: map[int]map[string]any{10: assignedTo("outsider", nil)}, wantClosed: true, wantComment: "no closing keyword"}),
		Entry("skips after a maintainer reopen",
			gateCase{events: []map[string]any{
				{"event": "closed", "actor": map[string]string{"login": botLogin}},
				{"event": "reopened", "actor": map[string]string{"login": "maint"}},
			}, wantLog: "@maint reopened #42 with write access"}),
		Entry("skips after a maintainer reopen on a later page",
			gateCase{pageSize: 1, events: []map[string]any{
				{"event": "labeled", "actor": map[string]string{"login": "outsider"}},
				{"event": "closed", "actor": map[string]string{"login": botLogin}},
				{"event": "reopened", "actor": map[string]string{"login": "maint"}},
			}, wantLog: "@maint reopened #42 with write access"}),
		Entry("does not skip after an author reopen",
			gateCase{events: []map[string]any{{"event": "reopened", "actor": map[string]string{"login": "outsider"}}}, wantClosed: true, wantComment: "no closing keyword"}),
		Entry("does not repeat the bot comment",
			gateCase{comments: []map[string]any{{"user": map[string]string{"login": botLogin}, "body": "x " + marker}}, wantClosed: true}),
		Entry("does not count a marker that a person quoted",
			gateCase{comments: []map[string]any{{"user": map[string]string{"login": "outsider"}, "body": "> " + marker}}, wantClosed: true, wantComment: marker}),
		Entry("does not skip after a reopen with read access",
			gateCase{events: []map[string]any{{"event": "reopened", "actor": map[string]string{"login": "reader"}}}, wantClosed: true, wantComment: "no closing keyword"}),
		Entry("closes nothing when the permission API fails",
			gateCase{events: []map[string]any{{"event": "reopened", "actor": map[string]string{"login": "maint"}}}, permStatus: http.StatusInternalServerError, wantStatus: http.StatusInternalServerError}),
	)

	It("writes nothing in a dry run and reports a notice", func() {
		f, log, summary, err := run(gateCase{dryRun: true, body: "just a fix"})
		Expect(err).NotTo(HaveOccurred())
		Expect(f.posted).To(BeEmpty())
		Expect(f.closed).To(BeFalse())
		Expect(log).To(ContainSubstring("::notice::Dry run: #42 would be closed."))
		Expect(summary).To(ContainSubstring("### #42 fails the issue gate"))
		Expect(summary).To(ContainSubstring(`PR_GATE_ENFORCE is not "true"`))
	})

	It("reads only the first issue references", func() {
		var body strings.Builder
		for n := 1; n <= maxIssueReferences+1; n++ {
			fmt.Fprintf(&body, "Fixes #%d\n", n)
		}
		f, _, _, err := run(gateCase{
			body:   body.String() + "Fixes #1\n",
			issues: map[int]map[string]any{maxIssueReferences + 1: assignedTo("outsider", nil)},
		})
		Expect(err).NotTo(HaveOccurred())
		Expect(f.issueGets).To(Equal(maxIssueReferences))
		Expect(f.closed).To(BeTrue())
		Expect(f.posted).To(HaveLen(1))
		Expect(f.posted[0]).To(ContainSubstring("The check reads only the first 10 issue references."))
	})

	It("posts the full recovery comment and sends the token", func() {
		f, _, _, err := run(gateCase{body: "Fixes #10", issues: map[int]map[string]any{10: {}}})
		Expect(err).NotTo(HaveOccurred())
		Expect(f.posted).To(HaveLen(1))
		Expect(f.posted[0]).To(HavePrefix("@Outsider, this pull request is closed because it does not reference an issue that is assigned to you.\n"))
		Expect(f.posted[0]).To(ContainSubstring("\n- #10 is not assigned to @Outsider.\n"))
		Expect(f.posted[0]).To(ContainSubstring("2. Comment on the issue and ask a maintainer to assign it to you."))
		Expect(f.posted[0]).To(ContainSubstring("https://github.com/dsx-ai-factory/workload-map/blob/main/CONTRIBUTING.md#before-you-start"))
		Expect(f.posted[0]).To(HaveSuffix("\n" + marker))
		Expect(f.tokens).To(ContainElement("Bearer test-token"))
	})
})

var _ = Describe("escapeCommand", func() {
	It("escapes the characters that end a workflow command", func() {
		Expect(escapeCommand("50%\r\nnext")).To(Equal("50%25%0D%0Anext"))
	})
})
