import { S3Client } from "@aws-sdk/client-s3";
import { k8s } from "@moonrake/kubernetes";
import {
  defineComponent,
  PluginError,
  resource,
  workload,
} from "@moonrake/plugin";
import {
  minioOperatorSettings,
  minioSettings,
  seaweedfsOperatorSettings,
  settings,
} from "./settings.ts";

export const objectStorage = defineComponent({
  displayName: "Object Storage",
  icon: "hard-drive",
  description: "S3-compatible object storage",
  provision: [
    k8s.manifests("./src/components/object-storage/seaweedfs-operator.yaml", {
      id: "seaweedfs-operator",
      displayName: "SeaweedFS Operator (Official)",
      description:
        "Distributed SeaweedFS cluster managed by the official SeaweedFS Kubernetes Operator",
      crds: [{ apiVersion: "seaweed.seaweedfs.com/v1", kind: "Seaweed" }],
      secrets: {
        accessKeyId: { generate: "alphanumeric", length: 20 },
        secretAccessKey: { generate: "alphanumeric", length: 40 },
      },
      podSelector: {
        "app.kubernetes.io/instance": "{{ .instance }}",
        "app.kubernetes.io/name": "seaweedfs",
      },
      settings: seaweedfsOperatorSettings,
      outputs: {
        S3_ENDPOINT: {
          value:
            "http://{{ .instance }}-s3.{{ .namespace }}.svc:{{ .settings.s3Port }}",
          description:
            "Internal cluster S3 HTTP endpoint for SeaweedFS Operator",
        },
        S3_REGION: {
          value: "{{ .settings.region }}",
          description: "S3 region name configured for this instance",
        },
        S3_PUBLIC_URL: {
          value:
            "http://{{ .instance }}-s3.{{ .namespace }}.svc:{{ .settings.s3Port }}",
          description: "SeaweedFS S3 endpoint URL",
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
    }),
    k8s.manifests("./src/components/object-storage/minio-tenant.yaml", {
      id: "minio-operator",
      displayName: "MinIO Operator (Official)",
      description:
        "Distributed erasure-coded MinIO Tenant managed by the official MinIO Kubernetes Operator",
      crds: [{ apiVersion: "minio.min.io/v2", kind: "Tenant" }],
      secrets: {
        accessKeyId: { generate: "alphanumeric", length: 20 },
        secretAccessKey: { generate: "alphanumeric", length: 40 },
      },
      podSelector: { "v1.min.io/tenant": "{{ .instance }}" },
      settings: minioOperatorSettings,
      outputs: {
        S3_ENDPOINT: {
          value: "http://minio.{{ .namespace }}.svc:80",
          description: "Internal cluster S3 HTTP endpoint for the MinIO Tenant",
        },
        S3_REGION: {
          value: "{{ .settings.region }}",
          description: "S3 region name configured for this MinIO Tenant",
        },
        S3_PUBLIC_URL: {
          value: "http://minio.{{ .namespace }}.svc:80",
          description: "MinIO Tenant S3 endpoint URL",
        },
        S3_ACCESS_KEY_ID: {
          value: "{{ .secrets.accessKeyId }}",
          description: "Generated MinIO Tenant root access key ID",
          sensitive: true,
        },
        S3_SECRET_ACCESS_KEY: {
          value: "{{ .secrets.secretAccessKey }}",
          description: "Generated MinIO Tenant root secret access key",
          sensitive: true,
        },
      },
    }),
    resource.objectStorage({
      id: "core",
      displayName: "SeaweedFS (Standard)",
      description:
        "Lightweight distributed S3-compatible storage powered by SeaweedFS",
      version: "{{ .settings.version }}",
      storageSize: "{{ .settings.storageSize }}",
      region: "{{ .settings.region }}",
      publicDomain: "{{ .settings.publicDomain }}",
      port: "{{ .settings.s3Port }}",
      volumeSizeLimitMb: "{{ .settings.volumeSizeLimitMb }}",
      settings,
    }),
    workload({
      id: "minio",
      displayName: "MinIO (Standard)",
      description:
        "High-performance S3-compatible object storage powered by MinIO",
      kind: "stateful",
      image: "minio/minio:{{ .settings.version }}",
      ports: [
        { name: "s3", port: 9000 },
        { name: "console", port: 9001 },
      ],
      secrets: {
        accessKeyId: { generate: "alphanumeric", length: 20 },
        secretAccessKey: { generate: "alphanumeric", length: 40 },
      },
      env: {
        MINIO_ROOT_USER: "{{ .secrets.accessKeyId }}",
        MINIO_ROOT_PASSWORD: "{{ .secrets.secretAccessKey }}",
        MINIO_REGION_NAME: "{{ .settings.region }}",
      },
      args: [
        "server",
        "/data",
        "--address",
        ":9000",
        "--console-address",
        ":9001",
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
          httpGet: { path: "/minio/health/ready", port: "s3" },
          initialDelaySeconds: 5,
          periodSeconds: 10,
        },
        liveness: {
          httpGet: { path: "/minio/health/live", port: "s3" },
          initialDelaySeconds: 15,
          periodSeconds: 20,
        },
      },
      settings: minioSettings,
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
          description: "Generated MinIO root access key ID",
          sensitive: true,
        },
        S3_SECRET_ACCESS_KEY: {
          value: "{{ .secrets.secretAccessKey }}",
          description: "Generated MinIO root secret access key",
          sensitive: true,
        },
      },
    }),
  ],
  settings,
  outputs: {
    S3_ENDPOINT: {
      value: "{{ .resource.endpoint }}",
      description: "Internal cluster S3 HTTP endpoint",
    },
    S3_REGION: {
      value: "{{ .resource.region }}",
      description: "S3 region name configured for this instance",
    },
    S3_PUBLIC_URL: {
      value: "{{ .resource.publicUrl }}",
      description:
        "Public HTTPS URL when publicDomain is set, else S3_ENDPOINT",
    },
    S3_ACCESS_KEY_ID: {
      value: "{{ .resource.accessKeyId }}",
      description: "Generated S3 access key ID",
      sensitive: true,
    },
    S3_SECRET_ACCESS_KEY: {
      value: "{{ .resource.secretAccessKey }}",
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
