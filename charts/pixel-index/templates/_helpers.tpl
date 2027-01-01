{{- /* Every helper takes (dict "root" $ "component" "api"). */ -}}

{{- define "pixel-index.name" -}}
{{ .root.Release.Name }}-{{ .component }}
{{- end }}

{{- define "pixel-index.selector" -}}
app.kubernetes.io/name: pixel-index
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "pixel-index.labels" -}}
{{ include "pixel-index.selector" . }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{- end }}

{{- define "pixel-index.image" -}}
{{- $image := index .root.Values.images .component -}}
{{ printf "%s@%s" $image.repository $image.digest | quote }}
{{- end }}

{{- /*
Pod settings shared by all three. Service links are off because Kubernetes would
otherwise inject variables such as API_PORT=tcp://… for a Service named "api",
which the applications would read as their own configuration.
*/ -}}
{{- define "pixel-index.pod" -}}
automountServiceAccountToken: false
enableServiceLinks: false
{{- with .root.Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end }}

{{- define "pixel-index.containerSecurity" -}}
allowPrivilegeEscalation: false
capabilities: { drop: [ALL] }
{{- end }}

{{- define "pixel-index.service" -}}
apiVersion: v1
kind: Service
metadata:
  name: {{ include "pixel-index.name" . }}
  labels:
    {{- include "pixel-index.labels" . | nindent 4 }}
spec:
  selector:
    {{- include "pixel-index.selector" . | nindent 4 }}
  ports:
    - { name: http, port: 80, targetPort: http }
{{- end }}
