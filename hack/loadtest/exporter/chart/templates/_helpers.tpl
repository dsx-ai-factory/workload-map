{{/*
SPDX-License-Identifier: Apache-2.0
Copyright (c) 2026 NVIDIA Corporation
*/}}

{{- define "loadtest.labels" -}}
app.kubernetes.io/name: karta-loadtest
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}
