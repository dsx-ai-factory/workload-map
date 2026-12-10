// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package grafana_test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	"sigs.k8s.io/yaml"
)

type ruleFileDocument struct {
	Groups []struct {
		Rules []struct {
			Record string `json:"record"`
		} `json:"rules"`
	} `json:"groups"`
}

const (
	dashboardDirectory = ".."
	kaiSharedGPURowID  = 400
)

var kaiRuleMetricPattern = regexp.MustCompile(`\bdsx:[A-Za-z0-9_:]+\b`)

// Grafana v12.2.1 registers these in public/app/features/transformers/standardTransformers.ts.
// Internal helpers such as "order" belong under their public transformation ("organize").
var nativeTransformations = strings.Fields(`
reduce filterFieldsByName renameByRegex filterByRefId filterByValue organize
joinByField seriesToRows concatenate calculateField labelsToFields groupBy sortBy
merge histogram rowsToFields configFromData prepareTimeSeries convertFieldType
spatial fieldLookup extractFields heatmap groupingToMatrix limit joinByLabels
regression partitionByValues formatString groupToNestedTable formatTime
timeSeriesTable transpose
`)

var _ = Describe("Dashboard portability", func() {
	for _, example := range []struct {
		name string
		uid  string
	}{
		{"workload-overview.json", "dsx-example-workloads"},
		{"workload-structure.json", "dsx-example-structure"},
	} {
		Describe(example.name, func() {
			var dashboard map[string]any
			var variables map[string]map[string]any

			BeforeEach(func() {
				dashboard = readDashboard(example.name)
				variables = make(map[string]map[string]any)
				for _, value := range dashboard["templating"].(map[string]any)["list"].([]any) {
					variable := value.(map[string]any)
					variables[variable["name"].(string)] = variable
				}
			})

			It("uses native transformations", func() {
				visitJSON(dashboard["panels"], func(value any) {
					panel, ok := value.(map[string]any)
					if !ok || panel["transformations"] == nil {
						return
					}
					for _, value := range panel["transformations"].([]any) {
						transform := value.(map[string]any)
						Expect(nativeTransformations).To(ContainElement(transform["id"]),
							"panel %v: transformation %v is not registered in Grafana 12.2.1", panel["id"], transform["id"])
					}
				})
			})

			It("fits in one ConfigMap", func() {
				info, err := os.Stat(filepath.Join(dashboardDirectory, example.name))
				Expect(err).NotTo(HaveOccurred())
				Expect(info.Size()).To(BeNumerically("<=", 1024*1024), "demo provisions one ConfigMap per dashboard")
			})

			It("has stable import IDs and unique panel IDs", func() {
				Expect(dashboard["uid"]).To(Equal(example.uid))
				Expect(dashboard["id"]).To(BeNil())
				ids := make(map[any]bool)
				visitJSON(dashboard["panels"], func(value any) {
					panel, ok := value.(map[string]any)
					if !ok {
						return
					}
					if _, exists := panel["gridPos"]; exists {
						Expect(panel).To(HaveKey("id"), "panel with gridPos must have an ID")
						Expect(ids).NotTo(HaveKey(panel["id"]), "duplicate panel ID %v", panel["id"])
						ids[panel["id"]] = true
					}
				})
			})

			It("discovers the datasource and jobs without saved selections", func() {
				Expect(variables).To(HaveKey("datasource"))
				Expect(variables["datasource"]["type"]).To(Equal("datasource"))
				Expect(variables["datasource"]["query"]).To(Equal("prometheus"))
				for _, name := range []string{"datasource", "exporter_job", "cadvisor_job", "dcgm_job", "cluster"} {
					Expect(variables).To(HaveKey(name))
					variable := variables[name]
					current, _ := variable["current"].(map[string]any)
					Expect(current["value"]).To(Or(BeNil(), BeZero(), BeEmpty()), "%s has a saved selection", name)
					if name != "cluster" {
						Expect(variable["options"]).To(Or(BeNil(), BeZero(), BeEmpty()), "%s has saved options", name)
					}
				}
				for _, name := range []string{"exporter_job", "cadvisor_job", "dcgm_job"} {
					Expect(variables[name]["type"]).To(Equal("query"), name)
					Expect(variables[name]["includeAll"]).To(Or(BeNil(), BeZero(), BeEmpty()), name)
				}
				Expect(variables["cluster"]["type"]).To(Equal("textbox"))
				Expect(variables["cluster"]["query"]).To(Or(BeNil(), BeZero(), BeEmpty()))
			})

			It("refreshes history variables when the time range changes", func() {
				for _, value := range dashboard["templating"].(map[string]any)["list"].([]any) {
					variable := value.(map[string]any)
					name := variable["name"]
					query, err := json.Marshal(variable["query"])
					Expect(err).NotTo(HaveOccurred(), name)
					if strings.Contains(string(query), "$__range") {
						Expect(variable["refresh"]).To(BeNumerically("==", 2), "variable %s", name)
						Expect(variable["definition"]).To(Equal(variable["query"].(map[string]any)["query"]), "variable %s", name)
					}
				}
			})

			It("queries raw metrics through the selected datasource", func() {
				for key, section := range dashboard {
					if key == "panels" {
						continue
					}
					visitJSON(section, func(value any) {
						item, ok := value.(map[string]any)
						if !ok {
							return
						}
						for _, field := range []string{"expr", "query", "definition"} {
							if expression, ok := item[field].(string); ok && expression != "" {
								Expect(expression).NotTo(ContainSubstring("dsx:"), "field %s in %s", field, key)
							}
						}
					})
				}
				for _, entry := range dashboard["panels"].([]any) {
					topPanel := entry.(map[string]any)
					panelID, _ := topPanel["id"].(float64)
					isKAIRow := int(panelID) == kaiSharedGPURowID
					visitJSON(topPanel, func(value any) {
						item, ok := value.(map[string]any)
						if !ok {
							return
						}
						if expression, ok := item["expr"].(string); ok && expression != "" {
							if !isKAIRow {
								Expect(expression).NotTo(ContainSubstring("dsx:"), "query %v", item["refId"])
							}
							Expect(expression).NotTo(ContainSubstring("workload_gpu_observer_"), "query %v", item["refId"])
							Expect(expression).NotTo(MatchRegexp(`==\s*(?:7|9)\b`),
								"query %v: phase availability must not assume an exporter version", item["refId"])
						}
						if source, ok := item["datasource"].(map[string]any); ok && source["type"] == "prometheus" {
							Expect(source["uid"]).To(BeElementOf("$datasource", "${datasource}"), "datasource %v", source)
						}
					})
				}
			})

			It("isolates optional KAI shared-GPU recording rules inside collapsed row 400", func() {
				allowedRecords := readKAIRecordedSeries("shared-gpu-rules.yaml")
				Expect(readKAIRecordedSeries("shared-gpu-rules.cluster.yaml")).To(Equal(allowedRecords))
				for record := range allowedRecords {
					Expect(record).To(MatchRegexp(`^(?:dsx:shared_gpu_[a-z_]+:[a-z_]+|dsx:pod_attribution:unique)$`))
				}

				var kaiRow map[string]any
				for _, entry := range dashboard["panels"].([]any) {
					panel := entry.(map[string]any)
					if id, _ := panel["id"].(float64); int(id) == kaiSharedGPURowID {
						Expect(kaiRow).To(BeNil(), "duplicate row %d", kaiSharedGPURowID)
						kaiRow = panel
					}
				}
				Expect(kaiRow).NotTo(BeNil(), "missing row %d", kaiSharedGPURowID)
				Expect(kaiRow["type"]).To(Equal("row"))
				Expect(kaiRow["collapsed"]).To(Equal(true))

				expectedIDs := []int{401, 402, 403, 404, 405, 406}
				if example.name == "workload-overview.json" {
					expectedIDs = []int{401, 402, 403, 404, 405, 406, 407, 408}
				}
				children := kaiRow["panels"].([]any)
				actualIDs := make([]int, 0, len(children))
				var overviewTable map[string]any
				for _, entry := range children {
					child := entry.(map[string]any)
					id := int(child["id"].(float64))
					actualIDs = append(actualIDs, id)
					if example.name == "workload-overview.json" && id == 405 {
						overviewTable = child
					}
					defaults := child["fieldConfig"].(map[string]any)["defaults"].(map[string]any)
					Expect(defaults["noValue"]).To(Equal("Unavailable"), "panel %d noValue", id)
					if child["type"] == "timeseries" {
						custom := defaults["custom"].(map[string]any)
						Expect(custom["spanNulls"]).To(Equal(false), "panel %d spanNulls", id)
					}
					if child["type"] == "table" {
						verifyKAITablePipeline(example.name, id, child)
					}
					targets := child["targets"].([]any)
					Expect(targets).NotTo(BeEmpty(), "panel %d targets", id)
					for _, rawTarget := range targets {
						target := rawTarget.(map[string]any)
						expr, _ := target["expr"].(string)
						Expect(expr).NotTo(BeEmpty(), "panel %d target %v", id, target["refId"])
						matches := kaiRuleMetricPattern.FindAllString(expr, -1)
						Expect(matches).NotTo(BeEmpty(), "panel %d target %v must use KAI recorded series", id, target["refId"])
						for _, metric := range matches {
							Expect(allowedRecords).To(HaveKey(metric), "panel %d target %v references unknown dsx series %s", id, target["refId"], metric)
						}
					}
				}
				Expect(actualIDs).To(Equal(expectedIDs))

				if example.name == "workload-overview.json" {
					Expect(overviewTable).NotTo(BeNil())
					var workloadLink string
					for _, rawOverride := range overviewTable["fieldConfig"].(map[string]any)["overrides"].([]any) {
						override := rawOverride.(map[string]any)
						matcher := override["matcher"].(map[string]any)
						if matcher["id"] != "byName" || matcher["options"] != "Workload" {
							continue
						}
						for _, rawProp := range override["properties"].([]any) {
							prop := rawProp.(map[string]any)
							if prop["id"] == "links" {
								links := prop["value"].([]any)
								Expect(links).To(HaveLen(1))
								workloadLink = links[0].(map[string]any)["url"].(string)
							}
						}
					}
					Expect(workloadLink).To(HavePrefix("d/dsx-example-structure/workload-structure?"))
					Expect(workloadLink).To(ContainSubstring("${datasource:queryparam}"))
					Expect(workloadLink).To(ContainSubstring("${cluster:queryparam}"))
					Expect(workloadLink).To(ContainSubstring("${namespace:queryparam}"))
					Expect(workloadLink).To(ContainSubstring("var-workload_uid="))
				}
			})

			It("resolves every template reference", func() {
				reference := regexp.MustCompile(`\$\{([A-Za-z_]\w*)(?::[^}]+)?\}|\$([A-Za-z_]\w*)`)
				visitJSON(dashboard, func(value any) {
					text, ok := value.(string)
					if !ok {
						return
					}
					for _, match := range reference.FindAllStringSubmatch(text, -1) {
						name := match[1]
						if name == "" {
							name = match[2]
						}
						if !strings.HasPrefix(name, "__") {
							Expect(variables).To(HaveKey(name), "undeclared variable %s in %q", name, text)
						}
					}
				})
			})

			It("has no saved environment or external dashboard links", func() {
				knownUIDs := make(map[string]bool)
				files, err := filepath.Glob(filepath.Join(dashboardDirectory, "*.json"))
				Expect(err).NotTo(HaveOccurred())
				for _, file := range files {
					data, err := os.ReadFile(file)
					Expect(err).NotTo(HaveOccurred(), file)
					var value any
					Expect(json.Unmarshal(data, &value)).To(Succeed(), file)
					if object, ok := value.(map[string]any); ok {
						if uid, ok := object["uid"].(string); ok {
							knownUIDs[uid] = true
						}
					}
				}
				content, err := json.Marshal(dashboard)
				Expect(err).NotTo(HaveOccurred())
				Expect(string(content)).NotTo(MatchRegexp(`https?://`))
				link := regexp.MustCompile(`(?:^|/)d/([^/?]+)`)
				visitJSON(dashboard, func(value any) {
					item, ok := value.(map[string]any)
					if !ok {
						return
					}
					url, _ := item["url"].(string)
					if match := link.FindStringSubmatch(url); match != nil {
						Expect(knownUIDs).To(HaveKey(match[1]), "unknown dashboard in link %q", url)
						Expect(url).To(ContainSubstring("${datasource:queryparam}"), url)
						Expect(url).To(ContainSubstring("${cluster:queryparam}"), url)
						Expect(url).To(ContainSubstring("${namespace:queryparam}"), url)
					}
				})
			})
		})
	}
})

func readDashboard(name string) map[string]any {
	GinkgoHelper()
	data, err := os.ReadFile(filepath.Join(dashboardDirectory, name))
	Expect(err).NotTo(HaveOccurred(), name)
	var dashboard map[string]any
	Expect(json.Unmarshal(data, &dashboard)).To(Succeed(), name)
	return dashboard
}

func readKAIRecordedSeries(name string) map[string]bool {
	GinkgoHelper()
	data, err := os.ReadFile(filepath.Join(dashboardDirectory, "kai", name))
	Expect(err).NotTo(HaveOccurred(), name)
	var document ruleFileDocument
	Expect(yaml.Unmarshal(data, &document)).To(Succeed(), name)
	records := make(map[string]bool)
	for _, group := range document.Groups {
		for _, rule := range group.Rules {
			if rule.Record != "" {
				records[rule.Record] = true
			}
		}
	}
	Expect(records).NotTo(BeEmpty(), name)
	return records
}

func verifyKAITablePipeline(dashboardName string, panelID int, panel map[string]any) {
	GinkgoHelper()
	key := fmt.Sprintf("%s/%d", dashboardName, panelID)
	expectedColumns := map[string][]string{
		"workload-overview.json/405": {
			"Workload", "Kind", "Physical GPU", "Consumer Pods",
			"Shared device utilization", "Estimated equal share", "Status", "Workload UID",
		},
		"workload-overview.json/408": {
			"Diagnostic", "Physical GPU", "Sharing group", "Node", "Affected count",
		},
		"workload-structure.json/404": {
			"Pod", "Namespace", "Component", "Node", "Sharing group", "Physical GPU",
			"Group consumers", "Shared device utilization", "Estimated equal share", "Status",
		},
	}[key]
	Expect(expectedColumns).NotTo(BeEmpty(), "unexpected KAI table %s", key)

	refIDs := make(map[string]bool)
	for _, rawTarget := range panel["targets"].([]any) {
		target := rawTarget.(map[string]any)
		refIDs[target["refId"].(string)] = true
	}

	var keptAfterJoin []string
	var indexByName, renameByName map[string]any
	var joinCount, joinsBeforeFinalFilter int
	for _, rawTransform := range panel["transformations"].([]any) {
		transform := rawTransform.(map[string]any)
		if filter, ok := transform["filter"].(map[string]any); ok && filter["id"] == "byRefId" {
			Expect(refIDs).To(HaveKey(filter["options"].(string)), "table %s filter refId", key)
		}
		switch transform["id"] {
		case "filterFieldsByName":
			if transform["filter"] == nil {
				joinsBeforeFinalFilter = joinCount
				names := transform["options"].(map[string]any)["include"].(map[string]any)["names"].([]any)
				keptAfterJoin = make([]string, len(names))
				for i, name := range names {
					keptAfterJoin[i] = name.(string)
				}
			}
		case "joinByField":
			joinCount++
			Expect(transform["disabled"]).NotTo(Equal(true), "table %s join must be enabled", key)
			Expect(transform["filter"]).To(BeNil(), "table %s join must include all query results", key)
			options := transform["options"].(map[string]any)
			Expect(options["mode"]).To(Equal("outerTabular"), "table %s join mode", key)
			Expect(options["byField"]).To(Equal("row_key"), "table %s join field", key)
		case "organize":
			options := transform["options"].(map[string]any)
			indexByName, _ = options["indexByName"].(map[string]any)
			renameByName, _ = options["renameByName"].(map[string]any)
		}
	}
	// The diagnostics table displays one query directly.
	if key != "workload-overview.json/408" {
		Expect(joinCount).To(Equal(1), "table %s must join its query results exactly once", key)
		Expect(joinsBeforeFinalFilter).To(Equal(1), "table %s must join its query results before the final field filter", key)
	}
	Expect(keptAfterJoin).To(HaveLen(len(expectedColumns)), "table %s kept fields", key)
	ordered := make([]string, len(expectedColumns))
	columnSet := make(map[string]bool, len(expectedColumns))
	for _, field := range keptAfterJoin {
		idxFloat, ok := indexByName[field].(float64)
		Expect(ok).To(BeTrue(), "table %s missing indexByName for %s", key, field)
		display := field
		if renamed, ok := renameByName[field].(string); ok {
			display = renamed
		}
		ordered[int(idxFloat)] = display
		columnSet[display] = true
	}
	Expect(ordered).To(Equal(expectedColumns), "table %s display columns", key)

	for _, rawOverride := range panel["fieldConfig"].(map[string]any)["overrides"].([]any) {
		override := rawOverride.(map[string]any)
		matcher := override["matcher"].(map[string]any)
		if matcher["id"] == "byName" {
			Expect(columnSet).To(HaveKey(matcher["options"].(string)), "table %s override column", key)
		}
	}
	if sortBy, ok := panel["options"].(map[string]any)["sortBy"].([]any); ok {
		for _, rawSort := range sortBy {
			sortSpec := rawSort.(map[string]any)
			Expect(columnSet).To(HaveKey(sortSpec["displayName"].(string)), "table %s sortBy column", key)
		}
	}
}

func visitJSON(value any, visit func(any)) {
	visit(value)
	switch value := value.(type) {
	case map[string]any:
		for _, child := range value {
			visitJSON(child, visit)
		}
	case []any:
		for _, child := range value {
			visitJSON(child, visit)
		}
	}
}
