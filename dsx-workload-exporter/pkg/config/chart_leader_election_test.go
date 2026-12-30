// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package config

import (
	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	sigsyaml "sigs.k8s.io/yaml"
)

// electionObjects holds the rendered objects that take part in the election.
type electionObjects struct {
	deployment *appsv1.Deployment
	role       *rbacv1.Role
	binding    *rbacv1.RoleBinding
	config     Config
}

func renderElection(values string, args ...string) electionObjects {
	GinkgoHelper()
	out := renderExporterChart(GinkgoT(), values, append([]string{"--namespace", "observability"}, args...)...)
	var objects electionObjects
	var configFile *string
	for _, raw := range chartDocuments(GinkgoT(), out) {
		var meta struct{ Kind string }
		Expect(sigsyaml.Unmarshal(raw, &meta)).To(Succeed())
		switch meta.Kind {
		case "ConfigMap":
			var cm corev1.ConfigMap
			Expect(sigsyaml.Unmarshal(raw, &cm)).To(Succeed())
			if cm.Labels["app.kubernetes.io/name"] == "dsx-workload-exporter" {
				Expect(configFile).To(BeNil(), "one exporter ConfigMap")
				content := cm.Data["config.yaml"]
				configFile = &content
			}
		case "Deployment":
			var deployment appsv1.Deployment
			Expect(sigsyaml.Unmarshal(raw, &deployment)).To(Succeed())
			if deployment.Spec.Template.Spec.Containers[0].Name == "dsx-workload-exporter" {
				objects.deployment = &deployment
			}
		case "Role":
			var role rbacv1.Role
			Expect(sigsyaml.Unmarshal(raw, &role)).To(Succeed())
			if role.Labels["app.kubernetes.io/name"] == "dsx-workload-exporter" {
				Expect(objects.role).To(BeNil(), "one exporter Role")
				objects.role = &role
			}
		case "RoleBinding":
			var binding rbacv1.RoleBinding
			Expect(sigsyaml.Unmarshal(raw, &binding)).To(Succeed())
			if binding.Labels["app.kubernetes.io/name"] == "dsx-workload-exporter" {
				Expect(objects.binding).To(BeNil(), "one exporter RoleBinding")
				objects.binding = &binding
			}
		}
	}
	Expect(objects.deployment).NotTo(BeNil())
	Expect(configFile).NotTo(BeNil())
	cfg, err := loadConfig(*configFile, nil)
	Expect(err).NotTo(HaveOccurred())
	objects.config = cfg
	return objects
}

func podName(container corev1.Container) *corev1.EnvVar {
	for i, env := range container.Env {
		if env.Name == "POD_NAME" {
			return &container.Env[i]
		}
	}
	return nil
}

var _ = Describe("chart exporter leader election", func() {
	for _, tc := range []struct {
		name     string
		args     []string
		replicas int32
	}{
		{name: "by default", replicas: 1},
		{name: "with a null leaderElection", args: []string{"--set-json", "exporter.leaderElection=null"}, replicas: 1},
		{name: "scaled to zero", args: []string{"--set", "exporter.replicas=0"}, replicas: 0},
	} {
		It("runs the replicas without an election "+tc.name, func() {
			objects := renderElection("", tc.args...)
			Expect(objects.role).To(BeNil())
			Expect(objects.binding).To(BeNil())
			Expect(podName(objects.deployment.Spec.Template.Spec.Containers[0])).To(BeNil())
			Expect(objects.config.LeaderElection.Enabled).To(BeFalse())
			Expect(*objects.deployment.Spec.Replicas).To(Equal(tc.replicas))
		})
	}

	It("grants the Pods' ServiceAccount the Lease the config names, and names each Pod", func() {
		// A values file supplies numbers as floats, unlike --set.
		objects := renderElection(`exporter:
  replicas: 3
  leaderElection:
    enabled: true
    leaseDuration: 6s
    renewDeadline: 4s
    retryPeriod: 1s
`, "--set", "fullnameOverride=custom")
		Expect(*objects.deployment.Spec.Replicas).To(Equal(int32(3)))
		Expect(objects.config.LeaderElection).To(Equal(LeaderElectionConfig{
			Enabled: true, LeaseName: "custom-dsx-workload-exporter", LeaseNamespace: "observability",
			LeaseDuration: "6s", RenewDeadline: "4s", RetryPeriod: "1s",
		}))
		Expect(objects.config.Validate()).To(Succeed())

		env := podName(objects.deployment.Spec.Template.Spec.Containers[0])
		Expect(env).NotTo(BeNil())
		Expect(env.ValueFrom.FieldRef.FieldPath).To(Equal("metadata.name"))

		Expect(objects.role).NotTo(BeNil())
		Expect(objects.role.Namespace).To(Equal(objects.config.LeaderElection.LeaseNamespace))
		Expect(objects.role.Rules).To(ConsistOf(
			rbacv1.PolicyRule{APIGroups: []string{"coordination.k8s.io"}, Resources: []string{"leases"}, Verbs: []string{"create"}},
			rbacv1.PolicyRule{
				APIGroups: []string{"coordination.k8s.io"}, Resources: []string{"leases"},
				ResourceNames: []string{objects.config.LeaderElection.LeaseName}, Verbs: []string{"get", "update"},
			},
		))
		Expect(objects.binding).NotTo(BeNil())
		Expect(objects.binding.Namespace).To(Equal(objects.role.Namespace))
		Expect(objects.binding.RoleRef).To(Equal(rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "Role", Name: objects.role.Name}))
		Expect(objects.binding.Subjects).To(ConsistOf(rbacv1.Subject{
			Kind: "ServiceAccount", Name: objects.deployment.Spec.Template.Spec.ServiceAccountName, Namespace: "observability",
		}))
	})

	It("keeps a replica count given on the command line", func() {
		objects := renderElection("", "--set", "exporter.replicas=8", "--set", "exporter.leaderElection.enabled=true")
		Expect(*objects.deployment.Spec.Replicas).To(Equal(int32(8)))
	})

	It("passes the default timings to the exporter, and allows one replica", func() {
		objects := renderElection("", "--set", "exporter.leaderElection.enabled=true")
		Expect(*objects.deployment.Spec.Replicas).To(Equal(int32(1)))
		Expect(objects.config.LeaderElection).To(Equal(LeaderElectionConfig{
			Enabled: true, LeaseName: "dsx-workload-exporter", LeaseNamespace: "observability",
			LeaseDuration: "15s", RenewDeadline: "10s", RetryPeriod: "2s",
		}))
		Expect(objects.role).NotTo(BeNil())
	})

	It("does not render the election when the exporter is off", func() {
		out := string(renderExporterChart(GinkgoT(), "", "--set", "exporter.enabled=false", "--set", "exporter.replicas=2", "--set", "exporter.leaderElection.enabled=true"))
		Expect(out).NotTo(ContainSubstring("dsx-workload-exporter"))
	})

	DescribeTable("rejects values the election cannot use",
		func(values string, args []string, message string) {
			out, err := runExporterChart(GinkgoT(), values, args...)
			Expect(err).To(HaveOccurred())
			Expect(string(out)).To(ContainSubstring(message))
		},
		Entry("two replicas without an election", "", []string{"--set", "exporter.replicas=2"},
			"exporter.replicas above 1 requires exporter.leaderElection.enabled=true"),
		Entry("two replicas from a values file without an election", "exporter:\n  replicas: 2\n", nil,
			"exporter.replicas above 1 requires exporter.leaderElection.enabled=true"),
		Entry("an explicit false with two replicas", "", []string{"--set", "exporter.replicas=2", "--set", "exporter.leaderElection.enabled=false"},
			"exporter.replicas above 1 requires exporter.leaderElection.enabled=true"),
		Entry("a fractional replica count", "exporter:\n  replicas: 1.5\n", nil, "exporter.replicas must be a whole number of 0 or more, without leading zeros, not 1.5"),
		Entry("a negative replica count", "", []string{"--set", "exporter.replicas=-1"}, "exporter.replicas must be a whole number of 0 or more, without leading zeros, not -1"),
		Entry("a null replica count", "", []string{"--set-json", "exporter.replicas=null"}, "exporter.replicas must be a whole number of 0 or more, without leading zeros, not <nil>"),
		Entry("a leading zero, which Helm would turn into 0 replicas", "", []string{"--set", "exporter.replicas=08", "--set", "exporter.leaderElection.enabled=true"},
			"exporter.replicas must be a whole number of 0 or more, without leading zeros, not 08"),
		Entry("a leading zero, which Helm would read as octal", "", []string{"--set", "exporter.replicas=010", "--set", "exporter.leaderElection.enabled=true"},
			"exporter.replicas must be a whole number of 0 or more, without leading zeros, not 010"),
		Entry("a quoted true", "", []string{"--set-string", "exporter.leaderElection.enabled=true"}, "exporter.leaderElection.enabled must be true or false"),
		Entry("a Lease name, which the chart sets", "", []string{"--set", "exporter.leaderElection.leaseName=other"}, "leaseName"),
		Entry("a misspelled timing", "", []string{"--set", "exporter.leaderElection.leaseDurationSeconds=15"}, "leaseDurationSeconds"),
		Entry("a list in place of the group", "", []string{"--set-json", "exporter.leaderElection=[]"}, "leaderElection"),
	)
})
