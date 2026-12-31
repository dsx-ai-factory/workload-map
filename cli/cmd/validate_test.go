// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
)

// pytorchCatalog is the committed definition the single-file specs validate.
// Taking the valid fixture from the catalog rather than writing one inline keeps
// the specs honest: they pass only against a definition the project ships.
const pytorchCatalog = "kubeflow-org-pytorchjob-v1.yaml"

// brokenDefinition carries the two defects the issue's acceptance names: a child
// whose required owner ref is missing, and an unparseable JQ expression. It stays
// inline because the whole point is the defects, which no catalog file has.
const brokenDefinition = `apiVersion: run.ai/v1alpha1
kind: Karta
metadata:
  name: example
spec:
  structureDefinition:
    rootComponent:
      name: pytorchjob
      kind:
        group: kubeflow.org
        version: v1
        kind: PyTorchJob
      statusDefinition:
        statusMappings:
          running:
            - byPhase: Running
    childComponents:
      - name: runner
        kind:
          group: ""
          version: v1
          kind: Pod
        scaleDefinition:
          replicasPath: '.spec.x['
`

var _ = Describe("kli validate", func() {
	Describe("a valid definition", func() {
		It("reports the workload type it maps and succeeds", func() {
			stdout, stderr, err := runValidate("", catalogPath(pytorchCatalog))

			Expect(err).NotTo(HaveOccurred())
			Expect(stdout).To(ContainSubstring("OK: "))
			Expect(stdout).To(ContainSubstring(
				"is a valid Karta definition (GVK: kubeflow.org/v1/PyTorchJob)"))
			Expect(stderr).To(BeEmpty())
		})

		It("accepts every definition in the built-in catalog", func() {
			files, err := filepath.Glob(filepath.Join(catalogDir(), "*.yaml"))
			Expect(err).NotTo(HaveOccurred())
			Expect(files).NotTo(BeEmpty())

			for _, path := range files {
				stdout, _, err := runValidate("", path)
				Expect(err).NotTo(HaveOccurred(), path)
				Expect(stdout).To(HavePrefix("OK: "), path)
			}
		})

		It("reads the definition from stdin", func() {
			stdout, _, err := runValidate(readCatalog(pytorchCatalog), "-")

			Expect(err).NotTo(HaveOccurred())
			Expect(stdout).To(HavePrefix("OK: stdin is a valid Karta definition"))
		})
	})

	Describe("an invalid definition", func() {
		It("lists every finding and fails", func() {
			path := writeDefinition(brokenDefinition)

			stdout, _, err := runValidate("", path)

			Expect(exitStatus(err)).To(Equal(ExitError))
			Expect(err).To(MatchError(ContainSubstring("2 finding(s)")))
			Expect(stdout).To(HavePrefix("INVALID: " + path))
			Expect(stdout).To(ContainSubstring("child component 'runner' has no owner ref"))
			Expect(stdout).To(ContainSubstring("failed to parse JQ expression '.spec.x['"))
		})

		It("puts one finding per line, indented under the header", func() {
			stdout, _, err := runValidate(brokenDefinition, "-")

			Expect(err).To(HaveOccurred())
			lines := strings.Split(strings.TrimSuffix(stdout, "\n"), "\n")
			Expect(lines).To(HaveLen(3))
			for _, line := range lines[1:] {
				Expect(line).To(HavePrefix("  "))
				Expect(strings.TrimSpace(line)).NotTo(BeEmpty())
			}
		})
	})

	Describe("input the command cannot read", func() {
		DescribeTable("is a usage failure",
			func(arg string) {
				_, _, err := runValidate("", arg)
				Expect(exitStatus(err)).To(Equal(ExitUsage))
			},
			Entry("a path that does not exist", "./no-such-file.yaml"),
			Entry("a directory", "."),
		)

		It("rejects content that is not a YAML mapping", func() {
			_, _, err := runValidate("just a string\n", "-")

			Expect(exitStatus(err)).To(Equal(ExitUsage))
			Expect(err).To(MatchError(ContainSubstring("parse stdin")))
		})

		DescribeTable("rejects the wrong number of arguments",
			func(args ...string) {
				_, _, err := runValidate("", args...)
				Expect(exitStatus(err)).To(Equal(ExitUsage))
			},
			Entry("none"),
			Entry("two", "a.yaml", "b.yaml"),
		)
	})

	Describe("input that would otherwise be silently dropped", func() {
		const unknownField = `apiVersion: run.ai/v1alpha1
kind: Karta
metadata:
  name: example
  lables:
    team: demo
`

		const duplicateKey = `apiVersion: run.ai/v1alpha1
kind: Karta
metadata:
  name: example
  name: other
`

		It("rejects an unknown field and names it", func() {
			_, _, err := runValidate("", writeDefinition(unknownField))

			Expect(exitStatus(err)).To(Equal(ExitUsage))
			Expect(err).To(MatchError(ContainSubstring("lables")))
		})

		It("rejects an unknown field on stdin", func() {
			_, _, err := runValidate(unknownField, "-")

			Expect(exitStatus(err)).To(Equal(ExitUsage))
			Expect(err).To(MatchError(ContainSubstring("lables")))
		})

		It("rejects a duplicate mapping key and names it", func() {
			_, _, err := runValidate("", writeDefinition(duplicateKey))

			Expect(exitStatus(err)).To(Equal(ExitUsage))
			Expect(err).To(MatchError(ContainSubstring(`key "name" already set in map`)))
		})

		It("rejects a duplicate mapping key on stdin", func() {
			_, _, err := runValidate(duplicateKey, "-")

			Expect(exitStatus(err)).To(Equal(ExitUsage))
			Expect(err).To(MatchError(ContainSubstring(`key "name" already set in map`)))
		})
	})

	Describe("input with several YAML documents", func() {
		// Every case runs through both input paths, since each reads its own way.
		validateBoth := func(content string, check func(stdout string, err error)) {
			GinkgoHelper()
			stdout, _, err := runValidate("", writeDefinition(content))
			check(stdout, err)
			stdout, _, err = runValidate(content, "-")
			check(stdout, err)
		}

		DescribeTable("rejects content beyond the definition",
			func(before, after string) {
				validateBoth(before+readCatalog(pytorchCatalog)+after, func(stdout string, err error) {
					GinkgoHelper()
					Expect(exitStatus(err)).To(Equal(ExitUsage))
					Expect(err).To(MatchError(ContainSubstring("holds more than one YAML document")))
					Expect(stdout).To(BeEmpty())
				})
			},
			Entry("a second valid definition", "", "---\n"+readCatalog(pytorchCatalog)),
			Entry("a second invalid definition", "", "---\n"+brokenDefinition),
			Entry("a malformed document", "", "---\nspec: [broken\n"),
			Entry("a malformed document on the separator line", "", "--- kind: Karta\n"),
			Entry("a document after an empty one", "", "---\n---\n# comment\n---\nkind: Karta\n"),
			Entry("a document on the separator line", "", "--- {kind: Karta}\n"),
			Entry("a document after an end marker", "", "...\n---\nkind: Karta\n"),
			Entry("content after an end marker", "", "...\nkind: Karta\n"),
			Entry("an empty mapping", "", "---\n{}\n"),
			Entry("a scalar", "", "---\ntext\n"),
			Entry("an empty string", "", "---\n\"\"\n"),
			Entry("an explicit null", "", "---\nnull\n"),
			Entry("a tilde null", "", "---\n~\n"),
			Entry("a tagged null", "", "--- !!null\n"),
			Entry("a bare tag", "", "--- !\n"),
			Entry("a bare tag on its own line", "", "---\n!\n"),
			Entry("an explicit null first", "null\n---\n", ""),
			Entry("an anchor without a value first", "--- &empty\n---\n", ""),
			Entry("CRLF line endings", "", "---\r\nkind: Karta\r\n"),
		)

		DescribeTable("checks a leading bare tag as the definition",
			func(before string) {
				validateBoth(before+readCatalog(pytorchCatalog), func(stdout string, err error) {
					GinkgoHelper()
					Expect(exitStatus(err)).To(Equal(ExitUsage))
					Expect(err).To(MatchError(ContainSubstring("cannot unmarshal string")))
					Expect(stdout).To(BeEmpty())
				})
			},
			Entry("on the separator line", "--- !\n---\n"),
			Entry("on its own line", "---\n!\n---\n"),
			Entry("after a byte order mark", "\ufeff--- !\n---\n"),
		)

		DescribeTable("ignores documents without content",
			func(before, after string) {
				validateBoth(before+readCatalog(pytorchCatalog)+after, func(stdout string, err error) {
					GinkgoHelper()
					Expect(err).NotTo(HaveOccurred())
					Expect(stdout).To(HavePrefix("OK: "))
					Expect(stdout).To(ContainSubstring("(GVK: kubeflow.org/v1/PyTorchJob)"))
				})
			},
			Entry("a leading separator", "---\n", ""),
			Entry("a directive", "%YAML 1.1\n---\n", ""),
			Entry("a trailing separator", "", "---\n"),
			Entry("a trailing separator without a newline", "", "---"),
			Entry("a trailing end marker", "", "...\n"),
			Entry("a trailing comment", "", "---\n# comment\n"),
			Entry("several trailing separators", "", "---\n\n---\n# comment\n---\n"),
			Entry("a leading comment document", "---\n# comment\n---\n", ""),
			Entry("several leading separators", "\n--- # comment\n\n---\n  # comment\n---\n", ""),
			Entry("a leading empty document with an end marker", "---\n...\n---\n", ""),
			Entry("leading separators with CRLF line endings", "---\r\n# comment\r\n---\r\n", ""),
			Entry("leading separators with CR line endings", "---\r# comment\r---\r", ""),
			Entry("leading separators after a byte order mark", "\ufeff---\n---\n", ""),
			Entry("leading separators after a directive", "%YAML 1.1\n---\n---\n", ""),
		)

		It("still reports the findings of a definition after an empty document", func() {
			validateBoth("---\n---\n"+brokenDefinition, func(stdout string, err error) {
				GinkgoHelper()
				Expect(exitStatus(err)).To(Equal(ExitError))
				Expect(err).To(MatchError(ContainSubstring("2 finding(s)")))
				Expect(stdout).To(HavePrefix("INVALID: "))
			})
		})

		It("reports a syntax error in the leading comments of a definition after an empty document", func() {
			validateBoth("---\n---\n# comment\n\t# tab\n"+readCatalog(pytorchCatalog), func(stdout string, err error) {
				GinkgoHelper()
				Expect(exitStatus(err)).To(Equal(ExitUsage))
				Expect(err).To(MatchError(ContainSubstring("line 4: found character that cannot start any token")))
				Expect(stdout).To(BeEmpty())
			})
		})

		It("keeps the directives of a definition after an empty document", func() {
			content := "---\n...\n%TAG !yaml! tag:yaml.org,2002:\n---\n" +
				strings.Replace(readCatalog(pytorchCatalog), "kind: Karta\n", "kind: !yaml!str Karta\n", 1)

			validateBoth(content, func(stdout string, err error) {
				GinkgoHelper()
				Expect(err).NotTo(HaveOccurred())
				Expect(stdout).To(HavePrefix("OK: "))
			})
		})

		It("keeps the line numbers of the input after an empty document", func() {
			validateBoth("---\n# comment\n---\nkind: Karta\nkind: Karta\n", func(_ string, err error) {
				GinkgoHelper()
				Expect(exitStatus(err)).To(Equal(ExitUsage))
				Expect(err).To(MatchError(ContainSubstring("line 5: ")))
			})
		})

		It("reports a syntax error after an empty document as a parse error", func() {
			validateBoth("---\n---\nkind: [\n", func(_ string, err error) {
				GinkgoHelper()
				Expect(exitStatus(err)).To(Equal(ExitUsage))
				Expect(err).To(MatchError(ContainSubstring("parse ")))
			})
		})

		It("reads the content after a comment that ends in a carriage return", func() {
			validateBoth("# comment\rbogus: 1\n"+readCatalog(pytorchCatalog), func(_ string, err error) {
				GinkgoHelper()
				Expect(exitStatus(err)).To(Equal(ExitUsage))
				Expect(err).To(MatchError(ContainSubstring("unknown field \"bogus\"")))
			})
		})

		It("keeps separators inside a block scalar as text", func() {
			content := strings.Replace(readCatalog(pytorchCatalog), "metadata:\n",
				"metadata:\n  annotations:\n    example: |\n      one\n      ---\n      two\n", 1)

			validateBoth(content, func(stdout string, err error) {
				GinkgoHelper()
				Expect(err).NotTo(HaveOccurred())
				Expect(stdout).To(HavePrefix("OK: "))
			})
		})
	})

	Describe("the JSON report", func() {
		It("describes a valid definition", func() {
			path := catalogPath(pytorchCatalog)

			stdout, stderr, err := runValidate("", path, "-o", "json")

			Expect(err).NotTo(HaveOccurred())
			Expect(stderr).To(BeEmpty())
			Expect(decodeReport(stdout)).To(Equal(validateReport{
				File: path, Valid: true, GVK: "kubeflow.org/v1/PyTorchJob", Findings: []validateFinding{},
			}))
			Expect(stdout).To(ContainSubstring(`"findings": []`))
		})

		It("names stdin as the file", func() {
			stdout, _, err := runValidate(readCatalog(pytorchCatalog), "-", "-o", "json")

			Expect(err).NotTo(HaveOccurred())
			report := decodeReport(stdout)
			Expect(report.File).To(Equal("stdin"))
			Expect(report.Valid).To(BeTrue())
		})

		It("lists every finding of an invalid definition and keeps exit code 1", func() {
			stdout, _, err := runValidate(brokenDefinition, "-", "-o", "json")

			Expect(exitStatus(err)).To(Equal(ExitError))
			Expect(err).To(MatchError(ContainSubstring("2 finding(s) in stdin")))
			report := decodeReport(stdout)
			Expect(report.Valid).To(BeFalse())
			Expect(report.GVK).To(Equal("kubeflow.org/v1/PyTorchJob"))
			Expect(report.Findings).To(HaveLen(2))
			Expect(report.Findings).To(ContainElement(HaveField("Message",
				ContainSubstring("child component 'runner' has no owner ref"))))
			Expect(report.Findings).To(ContainElement(HaveField("Message",
				ContainSubstring("failed to parse JQ expression '.spec.x['"))))
		})

		It("keeps a finding whose message spans lines as one finding", func() {
			multiline := strings.Replace(brokenDefinition, "replicasPath: '.spec.x['",
				"replicasPath: |\n            .spec.replicas\n            | .x[", 1)

			stdout, _, err := runValidate(multiline, "-", "-o", "json")

			Expect(exitStatus(err)).To(Equal(ExitError))
			Expect(err).To(MatchError(ContainSubstring("2 finding(s) in stdin")))
			report := decodeReport(stdout)
			Expect(report.Findings).To(HaveLen(2))
			Expect(report.Findings).To(ContainElement(HaveField("Message",
				ContainSubstring("child component 'runner' has no owner ref"))))
			Expect(report.Findings).To(ContainElement(HaveField("Message",
				ContainSubstring("failed to parse JQ expression '.spec.replicas\n| .x["))))

			_, _, err = runValidate(multiline, "-")
			Expect(err).To(MatchError(ContainSubstring("2 finding(s) in stdin")))
		})

		DescribeTable("reports input it cannot read and keeps exit code 2",
			func(stdin, arg, wantFile, wantMessage string) {
				stdout, _, err := runValidate(stdin, arg, "-o", "json")

				Expect(exitStatus(err)).To(Equal(ExitUsage))
				Expect(decodeReport(stdout)).To(Equal(validateReport{
					File: wantFile, Findings: []validateFinding{{Message: err.Error()}},
				}))
				Expect(err).To(MatchError(ContainSubstring(wantMessage)))
			},
			Entry("a path that does not exist", "", "./no-such-file.yaml", "./no-such-file.yaml", "read definition"),
			Entry("content that is not a YAML mapping", "just a string\n", "-", "stdin", "parse stdin"),
			Entry("an unknown field", "apiVersion: run.ai/v1alpha1\nkind: Karta\nmetadata:\n  lables: {}\n", "-", "stdin", "lables"),
			Entry("a second document", "kind: Karta\n---\nkind: Karta\n", "-", "stdin", "holds more than one YAML document"),
			Entry("a syntax error after an empty document", "---\n---\nkind: [\n", "-", "stdin", "parse stdin"),
		)

		It("leaves a usage error out of stdout", func() {
			stdout, _, err := runValidate("", "a.yaml", "b.yaml", "-o", "json")

			Expect(exitStatus(err)).To(Equal(ExitUsage))
			Expect(stdout).To(BeEmpty())
		})

		It("is reached through the root command", func() {
			out, err := runValidateFromRoot("validate", catalogPath(pytorchCatalog), "-o", "json")

			Expect(err).NotTo(HaveOccurred())
			Expect(decodeReport(out).Valid).To(BeTrue())
		})
	})

	Describe("the output flag", func() {
		It("prints the text report for -o table", func() {
			stdout, _, err := runValidate("", catalogPath(pytorchCatalog), "-o", "table")

			Expect(err).NotTo(HaveOccurred())
			Expect(stdout).To(HavePrefix("OK: "))
		})

		It("refuses a format the report does not have", func() {
			_, _, err := runValidate("", catalogPath(pytorchCatalog), "-o", "yaml")

			Expect(exitStatus(err)).To(Equal(ExitUsage))
			Expect(err).To(MatchError(ContainSubstring("must be one of table, json")))
		})

		DescribeTable("keeps the text report when the format came from the environment",
			func(format string) {
				GinkgoT().Setenv("KARTA_OUTPUT", format)

				out, err := runValidateFromRoot("validate", catalogPath(pytorchCatalog))

				Expect(err).NotTo(HaveOccurred())
				Expect(out).To(HavePrefix("OK: "))
			},
			Entry("json", "json"),
			Entry("a format validate does not render", "yaml"),
		)
	})

	It("never needs a cluster", func() {
		GinkgoT().Setenv("KUBECONFIG", filepath.Join(GinkgoT().TempDir(), "absent"))

		_, err := runValidateFromRoot("validate", catalogPath(pytorchCatalog))

		Expect(err).NotTo(HaveOccurred())
	})
})

// runValidate builds the command on its own, the way the root does, and captures
// the streams separately so a spec can assert what lands on each.
func runValidate(stdin string, args ...string) (string, string, error) {
	cmd := newValidateCommand()
	cmd.SilenceUsage = true
	cmd.SilenceErrors = true
	cmd.SetFlagErrorFunc(usageError)

	var stdout, stderr bytes.Buffer
	cmd.SetOut(&stdout)
	cmd.SetErr(&stderr)
	cmd.SetIn(strings.NewReader(stdin))
	cmd.SetContext(context.Background())
	// Cobra reads os.Args when handed a nil slice, which a zero-argument variadic
	// call produces, so it would parse the go test and ginkgo flags.
	cmd.SetArgs(append([]string{}, args...))

	err := cmd.Execute()
	return stdout.String(), stderr.String(), err
}

// runValidateFromRoot goes through the whole tree, which is the only place the
// persistent --output flag validate rejects actually exists.
func runValidateFromRoot(args ...string) (string, error) {
	GinkgoT().Setenv("HOME", GinkgoT().TempDir())
	GinkgoT().Setenv(configEnvVar, "")

	cmd := NewRootCommand()
	var out bytes.Buffer
	cmd.SetOut(&out)
	cmd.SetErr(&out)
	cmd.SetArgs(append([]string{}, args...))

	err := cmd.Execute()
	return out.String(), err
}

// decodeReport fails the spec unless stdout is exactly one JSON report with no
// field outside the documented set.
func decodeReport(stdout string) validateReport {
	decoder := json.NewDecoder(strings.NewReader(stdout))
	decoder.DisallowUnknownFields()
	var report validateReport
	Expect(decoder.Decode(&report)).To(Succeed(), stdout)
	Expect(decoder.More()).To(BeFalse(), stdout)

	var fields map[string]any
	Expect(json.Unmarshal([]byte(stdout), &fields)).To(Succeed())
	Expect(fields).To(HaveLen(4), stdout)
	return report
}

func writeDefinition(content string) string {
	path := filepath.Join(GinkgoT().TempDir(), "karta.yaml")
	Expect(os.WriteFile(path, []byte(content), 0o600)).To(Succeed())
	return path
}

// catalogDir locates the generated definitions relative to this file, since the
// working directory a spec runs in is the package, not the repository root.
func catalogDir() string {
	_, file, _, ok := runtime.Caller(0)
	Expect(ok).To(BeTrue())
	return filepath.Join(filepath.Dir(file), "..", "..", "docs", "catalog")
}

func catalogPath(name string) string { return filepath.Join(catalogDir(), name) }

func readCatalog(name string) string {
	data, err := os.ReadFile(catalogPath(name))
	Expect(err).NotTo(HaveOccurred())
	return string(data)
}
