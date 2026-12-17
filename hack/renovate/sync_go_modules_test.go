// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package renovate

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
)

var (
	inventoryModules = []string{"sdk", "cli", "exporter"}
	testGoBinary     string
)

type syncFixture struct {
	directory   string
	root        string
	proxy       string
	temporary   string
	helper      string
	goBinary    string
	environment []string
}

var _ = Describe("Go module synchronization", func() {
	It("synchronizes only conflicting inventory versions and preserves local modules", func() {
		f := newSyncFixture()
		before := f.manifests()
		Expect(f.inventory("sdk")).To(HaveKeyWithValue("example.test/shared", "v1.0.0"))
		f.synchronize()
		for _, module := range inventoryModules {
			Expect(f.inventory(module)).To(HaveKeyWithValue("example.test/shared", "v1.1.0"), module)
			Expect(f.manifests()[module+"/go.mod"]).To(ContainSubstring("go 1.23.0"), module)
		}
		after := f.manifests()
		for _, name := range []string{"go.mod", "exporter/go.mod", "exporter/go.sum"} {
			Expect(after[name]).To(Equal(before[name]), name)
		}
		Expect(after["cli/go.mod"]).To(And(ContainSubstring("example.test/sdk v0.0.0"), ContainSubstring("replace example.test/sdk => ../sdk")))
		Expect(after["sdk/go.mod"]).NotTo(Or(ContainSubstring("replace"), ContainSubstring("exclude")))
		f.assertTemporaryFilesRemoved()
	})

	It("uses the compiled Go toolchain even when PATH contains an older Go binary", func() {
		shadow := GinkgoT().TempDir()
		Expect(os.WriteFile(filepath.Join(shadow, "go"), []byte("#!/bin/sh\necho 'unexpected PATH Go toolchain' >&2\nexit 99\n"), 0o755)).To(Succeed())
		GinkgoT().Setenv("PATH", shadow+string(os.PathListSeparator)+os.Getenv("PATH"))
		f := newSyncFixture()
		Expect(strings.TrimSpace(f.mustRun("", "go", "env", "GOVERSION"))).To(Equal(runtime.Version()))
		f.useGoCommandHelper("error")
		before := f.manifests()
		output, status := f.run("", append([]string{"bash", f.helper}, inventoryModules...)...)
		Expect(status).To(Equal(42), output)
		f.assertUnchanged(before)
		f.setEnv("PATH", filepath.Dir(f.goBinary)+string(os.PathListSeparator)+os.Getenv("PATH"))
		f.synchronize()
		f.assertTemporaryFilesRemoved()
	})

	It("does not raise runtime versions from a newer tool dependency", func() {
		f := newSyncFixture()
		f.addTool("v1.2.0")
		f.synchronize()
		for _, module := range inventoryModules {
			Expect(f.inventory(module)).To(HaveKeyWithValue("example.test/shared", "v1.1.0"), module)
		}
	})

	It("does not change tool modules when runtime versions change", func() {
		f := newSyncFixture()
		f.addTool("v1.0.0")
		before := f.manifests()
		f.synchronize()
		after := f.manifests()
		for name, contents := range before {
			if strings.HasPrefix(name, "tools/") {
				Expect(after[name]).To(Equal(contents), name)
			}
		}
	})

	It("leaves files unchanged after repeated synchronization and tidying", func() {
		f := newSyncFixture()
		f.synchronize()
		expected := f.manifests()
		for _, module := range inventoryModules {
			f.mustRun(module, "go", "mod", "tidy")
		}
		f.assertUnchanged(expected)
		f.synchronize()
		f.assertUnchanged(expected)
		f.assertTemporaryFilesRemoved()
	})

	It("leaves already-aligned inventories and their hidden graph versions unchanged", func() {
		f := newSyncFixture()
		f.addHiddenGraphDependency("v1.1.0")
		selected := map[string]string{}
		for _, module := range inventoryModules {
			inventory := f.inventory(module)
			if module != "exporter" {
				Expect(inventory).NotTo(HaveKey("example.test/unrelated"), module)
			}
			for path, version := range inventory {
				if previous, exists := selected[path]; exists {
					Expect(version).To(Equal(previous), "fixture inventory conflict for %s", path)
				}
				selected[path] = version
			}
		}
		before := f.manifests()
		f.synchronize()
		f.assertUnchanged(before)
		f.assertTemporaryFilesRemoved()
	})

	It("resolves inventory conflicts without importing hidden graph versions", func() {
		f := newSyncFixture()
		f.addHiddenGraphDependency("v1.0.0")
		before := f.manifests()
		f.synchronize()
		for _, module := range inventoryModules {
			inventory := f.inventory(module)
			Expect(inventory).To(HaveKeyWithValue("example.test/shared", "v1.1.0"), module)
			if module != "exporter" {
				Expect(inventory).NotTo(HaveKey("example.test/unrelated"), module)
			}
		}
		after := f.manifests()
		for _, name := range []string{"exporter/go.mod", "exporter/go.sum"} {
			Expect(after[name]).To(Equal(before[name]), name)
		}
		f.assertTemporaryFilesRemoved()
	})

	DescribeTable("selects the highest observed semantic version", func(lower, higher string) {
		f := newSyncFixture()
		for _, version := range []string{lower, higher} {
			f.publish("shared", version, "1.23.0", "", "package shared\nconst Value = 1\n")
		}
		for module, version := range map[string]string{"sdk": lower, "exporter": higher} {
			f.write(module+"/go.mod", "module example.test/"+module+"\n\ngo 1.23.0\n\nrequire example.test/shared "+version+"\n")
			f.write(module+"/"+module+".go", "package "+module+"\nimport \"example.test/shared\"\nconst Value = shared.Value\n")
		}
		for _, module := range inventoryModules {
			f.mustRun(module, "go", "mod", "tidy")
		}
		f.synchronize()
		for _, module := range inventoryModules {
			Expect(f.inventory(module)).To(HaveKeyWithValue("example.test/shared", higher), module)
		}
	},
		Entry("numeric minor versions", "v1.9.0", "v1.10.0"),
		Entry("numeric prerelease identifiers", "v1.2.0-rc.2", "v1.2.0-rc.10"),
		Entry("release after prerelease", "v1.2.0-rc.10", "v1.2.0"),
		Entry("pseudo-version timestamps", "v1.2.1-0.20260101000000-aaaaaaaaaaaa", "v1.2.1-0.20260201000000-bbbbbbbbbbbb"),
	)

	It("preserves a missing sum file when inventories are aligned", func() {
		f := newSyncFixture()
		f.mustRun("sdk", "go", "get", "example.test/shared@v1.1.0")
		for _, module := range inventoryModules {
			f.mustRun(module, "go", "mod", "tidy")
		}
		Expect(os.Remove(filepath.Join(f.root, "sdk/go.sum"))).To(Succeed())
		before := f.manifests()
		f.synchronize()
		f.assertUnchanged(before)
		f.assertTemporaryFilesRemoved()
	})

	It("preserves the incompatible suffix on a higher legacy version", func() {
		f := newSyncFixture()
		f.publish("shared", "v2.0.0+incompatible", "", "", "package shared\nconst Value = 1\n")
		f.write("exporter/go.mod", "module example.test/exporter\n\ngo 1.23.0\n\nrequire example.test/shared v2.0.0+incompatible\n")
		f.write("exporter/exporter.go", "package exporter\nimport \"example.test/shared\"\nconst Value = shared.Value\n")
		f.mustRun("exporter", "go", "mod", "tidy")
		f.synchronize()
		for _, module := range inventoryModules {
			Expect(f.inventory(module)).To(HaveKeyWithValue("example.test/shared", "v2.0.0+incompatible"), module)
		}
	})

	It("preserves the original Go and toolchain directives", func() {
		f := newSyncFixture()
		f.mustRun("sdk", "go", "mod", "edit", "-toolchain=go1.27.4")
		f.synchronize()
		Expect(f.manifests()["sdk/go.mod"]).To(And(ContainSubstring("toolchain go1.27.4"), ContainSubstring("go 1.23.0")))
	})

	It("restores files when a dependency is missing", func() {
		f := newSyncFixture()
		f.write("exporter/go.mod", "module example.test/exporter\n\ngo 1.23.0\n\nrequire example.test/missing v1.0.0\n")
		f.write("exporter/exporter.go", "package exporter\nimport _ \"example.test/missing\"\n")
		before := f.manifests()
		output, status := f.run("", append([]string{"bash", f.helper}, inventoryModules...)...)
		Expect(status).NotTo(BeZero())
		Expect(output).To(ContainSubstring("example.test/missing"))
		f.assertUnchanged(before)
		f.assertTemporaryFilesRemoved()
	})

	It("reports download diagnostics and restores files when an archive is missing", func() {
		f := newSyncFixture()
		archive := filepath.Join(f.proxy, "example.test/shared/@v/v1.0.0.zip")
		Expect(os.Remove(archive)).To(Succeed())
		f.setEnv("GOMODCACHE", filepath.Join(f.directory, "failed-download-module-cache"))
		Expect(os.Remove(filepath.Join(f.root, "sdk/go.sum"))).To(Succeed())
		before := f.manifests()
		output, status := f.run("", append([]string{"bash", f.helper}, inventoryModules...)...)
		Expect(status).NotTo(BeZero())
		for _, detail := range []string{"example.test/shared", "v1.0.0.zip", "no such file or directory"} {
			Expect(output).To(ContainSubstring(detail))
		}
		f.assertUnchanged(before)
		f.assertTemporaryFilesRemoved()
	})

	It("fails clearly without module arguments and leaves files unchanged", func() {
		f := newSyncFixture()
		before := f.manifests()
		output, status := f.run("", "bash", f.helper)
		Expect(status).NotTo(BeZero())
		Expect(strings.ToLower(output)).To(ContainSubstring("module"))
		f.assertUnchanged(before)
		f.assertTemporaryFilesRemoved()
	})

	It("rejects higher Go requirements and restores the original files", func() {
		f := newSyncFixture()
		f.publish("shared", "v1.1.0", "1.24.0", "", "package shared\nconst Value = 1\n")
		f.setEnv("GOMODCACHE", filepath.Join(f.directory, "higher-go-module-cache"))
		f.write("exporter/go.mod", "module example.test/exporter\n\ngo 1.24.0\n\nrequire example.test/newer v1.0.0\n")
		Expect(os.Remove(filepath.Join(f.root, "exporter/go.sum"))).To(Succeed())
		f.mustRun("exporter", "go", "mod", "tidy")
		before := f.manifests()
		output, status := f.run("", append([]string{"bash", f.helper}, inventoryModules...)...)
		Expect(status).NotTo(BeZero())
		Expect(output).To(ContainSubstring("1.23"))
		f.assertUnchanged(before)
		f.assertTemporaryFilesRemoved()
	})

	DescribeTable("rejects invalid inventories and restores files", func(mode, message string) {
		f := newSyncFixture()
		f.useGoCommandHelper(mode)
		Expect(os.Remove(filepath.Join(f.root, "sdk/go.sum"))).To(Succeed())
		before := f.manifests()
		output, status := f.run("", append([]string{"bash", f.helper}, inventoryModules...)...)
		Expect(status).NotTo(BeZero())
		Expect(output).To(ContainSubstring(message))
		f.assertUnchanged(before)
		f.assertTemporaryFilesRemoved()
	},
		Entry("versions with equal precedence", "ambiguous", "equal precedence"),
		Entry("inventory error object", "inventory-error", "fixture inventory error"),
	)

	DescribeTable("restores files after failed repairs", func(mode string, wantStatus int, wantPasses string) {
		f := newSyncFixture()
		counter := f.useGoCommandHelper(mode)
		Expect(os.Remove(filepath.Join(f.root, "sdk/go.sum"))).To(Succeed())
		before := f.manifests()
		output, status := f.run("", append([]string{"bash", f.helper}, inventoryModules...)...)
		Expect(status).To(Equal(wantStatus), output)
		if mode == "nonconverge" {
			Expect(output).To(ContainSubstring("Go module synchronization did not stabilize after 10 passes."))
		}
		count, err := os.ReadFile(counter)
		Expect(err).NotTo(HaveOccurred())
		Expect(string(count)).To(Equal(wantPasses))
		f.assertUnchanged(before)
		f.assertTemporaryFilesRemoved()
	},
		Entry("failed Go command", "error", 42, "1"),
		Entry("ten-pass retry limit", "nonconverge", 1, "10"),
	)
})

func TestMain(m *testing.M) {
	// go test puts the selected toolchain first on PATH. Save its binary before
	// fixtures change PATH to inject command failures or older toolchains.
	var err error
	testGoBinary, err = exec.LookPath("go")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(m.Run())
}

func TestRenovate(t *testing.T) {
	RegisterFailHandler(Fail)
	RunSpecs(t, "Renovate Synchronization Suite")
}

func newSyncFixture() *syncFixture {
	GinkgoHelper()
	directory, err := os.MkdirTemp("/tmp", "renovate-sync-test-")
	Expect(err).NotTo(HaveOccurred())
	DeferCleanup(func() {
		Expect(os.RemoveAll(directory)).To(Succeed())
	})
	helper, err := filepath.Abs("sync-go-modules.sh")
	Expect(err).NotTo(HaveOccurred())
	f := &syncFixture{
		directory: directory,
		root:      filepath.Join(directory, "repository with spaces"),
		proxy:     filepath.Join(directory, "proxy"),
		temporary: filepath.Join(directory, "temporary"),
		helper:    helper, goBinary: testGoBinary,
		environment: os.Environ(),
	}
	for _, path := range []string{f.root, f.temporary} {
		Expect(os.MkdirAll(path, 0o755)).To(Succeed())
	}
	for key, value := range map[string]string{
		"GOPROXY": (&url.URL{Scheme: "file", Path: f.proxy}).String(),
		"GOSUMDB": "off", "GONOPROXY": "none", "GOTOOLCHAIN": "local",
		"GOMODCACHE": filepath.Join(directory, "module-cache"),
		"GOCACHE":    filepath.Join(directory, "build-cache"),
		"GOWORK":     "off", "TMPDIR": f.temporary, "GOFLAGS": "-modcacherw",
		"PATH": filepath.Dir(f.goBinary) + string(os.PathListSeparator) + os.Getenv("PATH"),
	} {
		f.setEnv(key, value)
	}
	for _, version := range []string{"v1.0.0", "v1.1.0", "v1.2.0"} {
		f.publish("shared", version, "1.23.0", "", "package shared\nconst Value = 1\n")
	}
	for name, shared := range map[string]string{"older": "v1.0.0", "newer": "v1.1.0"} {
		f.publish(name, "v1.0.0", "1.23.0", "require example.test/shared "+shared+"\n",
			"package "+name+"\nimport \"example.test/shared\"\nconst Value = shared.Value\n")
	}
	f.write("go.mod", "module example.test/deprecated\n\ngo 1.23.0\n")
	f.write("sdk/go.mod", "module example.test/sdk\n\ngo 1.23.0\n\nrequire example.test/older v1.0.0\n")
	f.write("sdk/sdk.go", "package sdk\nimport \"example.test/older\"\nconst Value = older.Value\n")
	f.write("cli/go.mod", "module example.test/cli\n\ngo 1.23.0\n\nrequire example.test/sdk v0.0.0\n\nreplace example.test/sdk => ../sdk\n")
	f.write("cli/cli.go", "package cli\nimport \"example.test/sdk\"\nconst Value = sdk.Value\n")
	f.write("exporter/go.mod", "module example.test/exporter\n\ngo 1.23.0\n\nrequire example.test/newer v1.0.0\n")
	f.write("exporter/exporter.go", "package exporter\nimport \"example.test/newer\"\nconst Value = newer.Value\n")
	for _, module := range inventoryModules {
		f.mustRun(module, "go", "mod", "tidy")
	}
	f.mustRun("", "git", "init", "-q")
	f.mustRun("", "git", "add", ".")
	return f
}

func (f *syncFixture) setEnv(key, value string) {
	f.environment = slices.DeleteFunc(f.environment, func(entry string) bool {
		return strings.HasPrefix(entry, key+"=")
	})
	f.environment = append(f.environment, key+"="+value)
}

func (f *syncFixture) write(relative, contents string) {
	GinkgoHelper()
	path := filepath.Join(f.root, relative)
	Expect(os.MkdirAll(filepath.Dir(path), 0o755)).To(Succeed())
	Expect(os.WriteFile(path, []byte(contents), 0o644)).To(Succeed())
}

func (f *syncFixture) publish(name, version, goVersion, requirements, source string, testSource ...string) {
	GinkgoHelper()
	module := "example.test/" + name
	directory := filepath.Join(f.proxy, module, "@v")
	Expect(os.MkdirAll(directory, 0o755)).To(Succeed())
	manifest := "module " + module + "\n"
	if goVersion != "" {
		manifest += "\ngo " + goVersion + "\n"
	}
	manifest += "\n" + requirements
	info := fmt.Sprintf("{\"Version\":%q,\"Time\":\"2026-01-01T00:00:00Z\"}", version)
	for suffix, contents := range map[string]string{".mod": manifest, ".info": info} {
		Expect(os.WriteFile(filepath.Join(directory, version+suffix), []byte(contents), 0o644)).To(Succeed())
	}
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	files := map[string]string{name + ".go": source}
	if goVersion != "" || !strings.Contains(version, "+incompatible") {
		files["go.mod"] = manifest
	}
	if len(testSource) != 0 {
		files[name+"_test.go"] = testSource[0]
	}
	for name, contents := range files {
		entry, err := writer.Create(module + "@" + version + "/" + name)
		Expect(err).NotTo(HaveOccurred())
		_, err = io.WriteString(entry, contents)
		Expect(err).NotTo(HaveOccurred())
	}
	Expect(writer.Close()).To(Succeed())
	Expect(os.WriteFile(filepath.Join(directory, version+".zip"), archive.Bytes(), 0o644)).To(Succeed())
	paths, err := filepath.Glob(filepath.Join(directory, "*.mod"))
	Expect(err).NotTo(HaveOccurred())
	versions := make([]string, 0, len(paths))
	for _, path := range paths {
		versions = append(versions, strings.TrimSuffix(filepath.Base(path), ".mod"))
	}
	slices.Sort(versions)
	Expect(os.WriteFile(filepath.Join(directory, "list"), []byte(strings.Join(versions, "\n")+"\n"), 0o644)).To(Succeed())
}

func (f *syncFixture) run(module string, command ...string) (string, int) {
	GinkgoHelper()
	ctx, cancel := context.WithTimeout(GinkgoT().Context(), 30*time.Second)
	defer cancel()

	executable := command[0]
	if executable == "go" {
		executable = f.goBinary
	}
	cmd := exec.CommandContext(ctx, executable, command[1:]...)
	cmd.Dir = filepath.Join(f.root, module)
	cmd.Env = f.environment
	output, err := cmd.CombinedOutput()
	Expect(ctx.Err()).NotTo(HaveOccurred(), "%v timed out: %s", command, output)
	if err == nil {
		return string(output), 0
	}
	var exit *exec.ExitError
	Expect(errors.As(err, &exit)).To(BeTrue(), "run %v: %v", command, err)
	return string(output), exit.ExitCode()
}

func (f *syncFixture) mustRun(module string, command ...string) string {
	GinkgoHelper()
	output, status := f.run(module, command...)
	Expect(status).To(BeZero(), "%v exited %d:\n%s", command, status, output)
	return output
}

func (f *syncFixture) synchronize() {
	GinkgoHelper()
	f.mustRun("", append([]string{"bash", f.helper}, inventoryModules...)...)
}

func (f *syncFixture) manifests() map[string]string {
	GinkgoHelper()
	files := map[string]string{}
	err := filepath.WalkDir(f.root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Name() != "go.mod" && entry.Name() != "go.sum" {
			return nil
		}
		contents, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(f.root, path)
		if err != nil {
			return err
		}
		files[filepath.ToSlash(relative)] = string(contents)
		return nil
	})
	Expect(err).NotTo(HaveOccurred())
	return files
}

func (f *syncFixture) inventory(module string) map[string]string {
	GinkgoHelper()
	decoder := json.NewDecoder(strings.NewReader(f.mustRun(module, "go", "mod", "download", "-json")))
	inventory := map[string]string{}
	for {
		var dependency struct{ Path, Version string }
		if err := decoder.Decode(&dependency); err != nil {
			if errors.Is(err, io.EOF) {
				return inventory
			}
			Expect(err).NotTo(HaveOccurred())
		}
		inventory[dependency.Path] = dependency.Version
	}
}

func (f *syncFixture) assertUnchanged(expected map[string]string) {
	GinkgoHelper()
	Expect(f.manifests()).To(Equal(expected))
}

func (f *syncFixture) assertTemporaryFilesRemoved() {
	GinkgoHelper()
	entries, err := os.ReadDir(f.temporary)
	Expect(err).NotTo(HaveOccurred())
	Expect(entries).To(BeEmpty())
	Expect(filepath.WalkDir(f.root, func(path string, entry fs.DirEntry, err error) error {
		if err == nil {
			Expect(entry.Name()).NotTo(HavePrefix("go.work"), "workspace remains: %s", path)
		}
		return err
	})).To(Succeed())
}

func (f *syncFixture) addTool(version string) {
	f.write("tools/release/go.mod", "module example.test/release-tool\n\ngo 1.23.0\n\nrequire example.test/shared "+version+"\n")
	f.write("tools/release/main.go", "package main\nimport \"example.test/shared\"\nfunc main() { println(shared.Value) }\n")
	f.mustRun("tools/release", "go", "mod", "tidy")
	f.mustRun("", "git", "add", "tools")
}

func (f *syncFixture) addHiddenGraphDependency(sharedVersion string) {
	for _, version := range []string{"v1.0.0", "v1.1.0"} {
		f.publish("unrelated", version, "1.23.0", "", "package unrelated\nconst Value = 1\n")
	}
	f.publish("left", "v1.0.0", "1.23.0", "require (\nexample.test/shared "+sharedVersion+"\nexample.test/unrelated v1.0.0\n)\n",
		"package left\nimport \"example.test/shared\"\nconst Value = shared.Value\n",
		"package left\nimport \"example.test/unrelated\"\nvar _ = unrelated.Value\n")
	f.write("sdk/go.mod", "module example.test/sdk\n\ngo 1.23.0\n\nrequire example.test/left v1.0.0\n")
	f.write("sdk/sdk.go", "package sdk\nimport \"example.test/left\"\nconst Value = left.Value\n")
	f.write("exporter/go.mod", "module example.test/exporter\n\ngo 1.23.0\n\nrequire (\nexample.test/newer v1.0.0\nexample.test/unrelated v1.1.0\n)\n")
	f.write("exporter/exporter.go", "package exporter\nimport (\n\"example.test/newer\"\n\"example.test/unrelated\"\n)\nconst Value = newer.Value + unrelated.Value\n")
	for _, module := range inventoryModules {
		f.mustRun(module, "go", "mod", "tidy")
	}
}

func (f *syncFixture) useGoCommandHelper(mode string) string {
	GinkgoHelper()
	executable, err := os.Executable()
	Expect(err).NotTo(HaveOccurred())
	wrapperDirectory := filepath.Join(f.directory, "bin")
	Expect(os.Mkdir(wrapperDirectory, 0o755)).To(Succeed())
	wrapper := "#!/bin/sh\nexec \"$SYNC_TEST_EXECUTABLE\" -test.run='^TestGoCommandHelperProcess$' -- \"$@\"\n"
	Expect(os.WriteFile(filepath.Join(wrapperDirectory, "go"), []byte(wrapper), 0o755)).To(Succeed())
	counter := filepath.Join(f.directory, "get-count")
	f.setEnv("PATH", wrapperDirectory+string(os.PathListSeparator)+filepath.Dir(f.goBinary)+string(os.PathListSeparator)+os.Getenv("PATH"))
	f.setEnv("SYNC_GO_HELPER_PROCESS", "1")
	f.setEnv("SYNC_REAL_GO", f.goBinary)
	f.setEnv("SYNC_TEST_EXECUTABLE", executable)
	f.setEnv("SYNC_COUNTER", counter)
	f.setEnv("SYNC_TEST_MODE", mode)
	return counter
}

func TestGoCommandHelperProcess(t *testing.T) {
	if os.Getenv("SYNC_GO_HELPER_PROCESS") != "1" {
		return
	}
	arguments := os.Args[slices.Index(os.Args, "--")+1:]
	mode := os.Getenv("SYNC_TEST_MODE")
	if (mode == "ambiguous" || mode == "inventory-error") && slices.Equal(arguments, []string{"mod", "download", "-json"}) {
		cmd := exec.Command(os.Getenv("SYNC_REAL_GO"), arguments...)
		output, err := cmd.Output()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if mode == "inventory-error" {
			fmt.Println(`{"Path":"example.test/shared","Error":"fixture inventory error"}`)
			os.Exit(0)
		}
		cwd, err := os.Getwd()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		decoder := json.NewDecoder(bytes.NewReader(output))
		encoder := json.NewEncoder(os.Stdout)
		for {
			var dependency map[string]any
			if err := decoder.Decode(&dependency); err != nil {
				if errors.Is(err, io.EOF) {
					os.Exit(0)
				}
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
			if dependency["Path"] == "example.test/shared" {
				dependency["Version"] = "v2.0.0"
				if filepath.Base(cwd) == "exporter" {
					dependency["Version"] = "v2.0.0+incompatible"
				}
			}
			if err := encoder.Encode(dependency); err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
		}
	}
	cmd := exec.Command(os.Getenv("SYNC_REAL_GO"), arguments...)
	cmd.Stdout, cmd.Stderr, cmd.Env = os.Stdout, os.Stderr, os.Environ()
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			os.Exit(exit.ExitCode())
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	cwd, err := os.Getwd()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if len(arguments) > 0 && arguments[0] == "get" && filepath.Base(cwd) == "sdk" {
		counter := os.Getenv("SYNC_COUNTER")
		contents, _ := os.ReadFile(counter)
		count, _ := strconv.Atoi(string(contents))
		if err := os.WriteFile(counter, []byte(strconv.Itoa(count+1)), 0o644); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if os.Getenv("SYNC_TEST_MODE") == "error" {
			os.Exit(42)
		}
		cmd := exec.Command(os.Getenv("SYNC_REAL_GO"), "mod", "edit", "-require=example.test/shared@v1.0.0")
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		if err := cmd.Run(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
	os.Exit(0)
}
