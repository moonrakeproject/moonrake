{{- define "moonrake.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "moonrake.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "moonrake.labels" -}}
{{ include "moonrake.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "moonrake.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "moonrake.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* parentRefs for an HTTPRoute: explicit values, else gateway.ref.
     Call with (list <parentRefs> <values key for errors> $). */}}
{{- define "moonrake.parentRefs" -}}
{{- $refs := index . 0 -}}
{{- $key := index . 1 -}}
{{- $root := index . 2 -}}
{{- if $refs -}}
{{- toYaml $refs -}}
{{- else if $root.Values.gateway.ref -}}
{{- $parts := splitList "/" $root.Values.gateway.ref -}}
- namespace: {{ index $parts 0 }}
  name: {{ index $parts 1 }}
{{- if eq (len $parts) 3 }}
  sectionName: {{ index $parts 2 }}
{{- end }}
{{- else -}}
{{- fail (printf "%s.enabled needs %s.parentRefs or gateway.ref" $key $key) -}}
{{- end -}}
{{- end -}}

{{- define "moonrake.webhookParentRefs" -}}
{{- include "moonrake.parentRefs" (list .Values.webhook.route.parentRefs "webhook.route" .) -}}
{{- end -}}

{{- define "moonrake.uiParentRefs" -}}
{{- include "moonrake.parentRefs" (list .Values.ui.route.parentRefs "ui.route" .) -}}
{{- end -}}

{{- define "moonrake.ui.fullname" -}}
{{- printf "%s-ui" (include "moonrake.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "moonrake.ui.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}-ui
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "moonrake.ui.labels" -}}
{{ include "moonrake.ui.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}
