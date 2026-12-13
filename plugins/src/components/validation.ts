export const settingPatterns = {
  imageTag: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  s3Region: /^[a-z0-9][a-z0-9-]{0,62}$/,
  k8sCpu: /^([0-9]+(\.[0-9]+)?|[0-9]+m)$/,
  k8sMemory: /^[0-9]+(\.[0-9]+)?(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)$/,
  pgMemory: /^[1-9][0-9]*(B|kB|MB|GB|TB)$/,
  sqlIdentifier: /^[A-Za-z_][A-Za-z0-9_]{0,62}$/,
  username: /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/,
  optionalHostname:
    /^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)?$/,
  singleLine: /^[^\r\n]*$/,
};
