import { S3Client } from "@aws-sdk/client-s3";
import { defineComponent, PluginError } from "@moonrake/plugin";
import { z } from "zod";

export const seaweedfsSettings = z.object({
  version: z
    .string()
    .min(1)
    .default("3.85")
    .meta({
      title: "Version",
      description:
        "SeaweedFS container image tag (chrislusf/seaweedfs:<version>)",
      examples: ["3.85"],
      group: "Runtime",
    }),
  storageSize: z
    .string()
    .regex(/^\d+(Mi|Gi|Ti)$/, "Must be a Kubernetes quantity like 20Gi")
    .default("20Gi")
    .meta({
      title: "Storage Size",
      description:
        "Persistent volume size for SeaweedFS volumes and filer data",
      examples: ["20Gi"],
      group: "Storage",
    }),
  region: z
    .string()
    .min(1)
    .default("us-east-1")
    .meta({
      title: "Region",
      description: "S3 region name used for AWS SigV4 signing",
      examples: ["us-east-1"],
      group: "S3 API",
    }),
  s3Port: z.number().int().min(1).max(65535).default(8333).meta({
    title: "S3 Port",
    description: "TCP port exposed by the SeaweedFS S3 gateway",
    group: "S3 API",
  }),
  publicDomain: z
    .string()
    .default("")
    .meta({
      title: "Public Domain",
      description:
        "Optional public hostname to expose S3 via Gateway HTTPRoute",
      examples: ["s3.example.com"],
      group: "Networking",
    }),
  volumeSizeLimitMb: z.number().int().min(64).max(30000).default(1024).meta({
    title: "Volume Size Limit",
    description: "Maximum size per SeaweedFS volume file in MiB",
    group: "Storage",
    unit: "MiB",
  }),
});

export const seaweedfs = defineComponent({
  displayName: "SeaweedFS",
  icon: "hard-drive",
  description: "Distributed S3-compatible object storage powered by SeaweedFS",
  workload: {
    kind: "stateful",
    image: "chrislusf/seaweedfs:{{ .settings.version }}",
    ports: [
      { name: "s3", port: "{{ .settings.s3Port }}" },
      { name: "master", port: 9333 },
      { name: "filer", port: 8888 },
    ],
    secrets: {
      accessKeyId: { generate: "alphanumeric", length: 20 },
      secretAccessKey: { generate: "alphanumeric", length: 40 },
    },
    files: [
      {
        path: "/etc/seaweedfs/s3.json",
        secret: true,
        content:
          '{"identities":[{"name":"admin","credentials":[{"accessKey":"{{ .secrets.accessKeyId }}","secretKey":"{{ .secrets.secretAccessKey }}"}],"actions":["Admin","Read","List","Tagging","Write"]}]}',
      },
    ],
    args: [
      "server",
      "-dir=/data",
      "-s3",
      "-s3.port={{ .settings.s3Port }}",
      "-s3.config=/etc/seaweedfs/s3.json",
      "-volume.max=0",
      "-master.volumeSizeLimitMB={{ .settings.volumeSizeLimitMb }}",
    ],
    volumes: [
      {
        name: "data",
        mountPath: "/data",
        size: "{{ .settings.storageSize }}",
      },
    ],
    route: {
      when: '(.publicDomain // "") != ""',
      host: "{{ .settings.publicDomain }}",
      port: "s3",
    },
    probes: {
      readiness: {
        tcpSocket: { port: "s3" },
        initialDelaySeconds: 5,
        periodSeconds: 10,
      },
      liveness: {
        tcpSocket: { port: "s3" },
        initialDelaySeconds: 15,
        periodSeconds: 20,
      },
    },
  },
  settings: seaweedfsSettings,
  outputs: {
    S3_ENDPOINT: {
      value: "http://{{ .service.host }}:{{ .service.port.s3 }}",
      description: "Internal cluster S3 HTTP endpoint",
    },
    S3_REGION: {
      value: "{{ .settings.region }}",
      description: "S3 region name configured for this instance",
    },
    S3_PUBLIC_URL: {
      value: "{{ .route.url | default .outputs.S3_ENDPOINT }}",
      description:
        "Public HTTPS URL when publicDomain is set, else S3_ENDPOINT",
    },
    S3_ACCESS_KEY_ID: {
      value: "{{ .secrets.accessKeyId }}",
      description: "Generated S3 access key ID",
      sensitive: true,
    },
    S3_SECRET_ACCESS_KEY: {
      value: "{{ .secrets.secretAccessKey }}",
      description: "Generated S3 secret access key",
      sensitive: true,
    },
  },
  use: async ({ ctx, next }) => {
    const s3 = new S3Client({
      endpoint: ctx.requireOutput("S3_ENDPOINT"),
      region:
        ctx.outputs["S3_REGION"]?.trim() || ctx.settings.region || "us-east-1",
      forcePathStyle: true,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials: {
        accessKeyId: ctx.requireOutput("S3_ACCESS_KEY_ID"),
        secretAccessKey: ctx.requireOutput("S3_SECRET_ACCESS_KEY"),
      },
    });
    try {
      return await next({ s3 });
    } catch (err) {
      throw PluginError.fromError(err);
    } finally {
      s3.destroy();
    }
  },
});
