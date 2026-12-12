{{- define "keycloak.labels" -}}
app.kubernetes.io/name: keycloak
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "keycloak.selectorLabels" -}}
app.kubernetes.io/name: keycloak
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "keycloak.publicUrl" -}}
{{- if .Values.settings.hostname -}}
https://{{ .Values.settings.hostname }}
{{- else if and .Values.moonrake .Values.moonrake.domains (gt (len .Values.moonrake.domains) 0) -}}
https://{{ index .Values.moonrake.domains 0 }}
{{- else -}}
http://{{ .Release.Name }}.{{ .Release.Namespace }}.svc:8080
{{- end -}}
{{- end -}}
