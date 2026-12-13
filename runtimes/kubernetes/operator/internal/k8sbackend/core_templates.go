package k8sbackend

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/api/resource"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	coreworkload "github.com/moonrakeproject/moonrake/packages/core/workload"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// CoreProviderOptions selects which Kubernetes provider template backs each
// portable core resource kind when running on Kubernetes.
type CoreProviderOptions struct {
	// DatabasePostgres selects the Kubernetes provider for core database
	// (engine: postgres): "statefulset" (default) or "cnpg".
	DatabasePostgres string
	// KV selects the Kubernetes provider for core kv: "valkey" (default).
	KV string
	// ObjectStorage selects the Kubernetes provider for core object-storage:
	// "seaweedfs" (default).
	ObjectStorage string
}

// EffectiveDatabasePostgres returns the configured Postgres provider name.
func (o CoreProviderOptions) EffectiveDatabasePostgres() string {
	if o.DatabasePostgres != "" {
		return o.DatabasePostgres
	}
	return "statefulset"
}

// EffectiveKV returns the configured KV provider name.
func (o CoreProviderOptions) EffectiveKV() string {
	if o.KV != "" {
		return o.KV
	}
	return "valkey"
}

// EffectiveObjectStorage returns the configured object-storage provider name.
func (o CoreProviderOptions) EffectiveObjectStorage() string {
	if o.ObjectStorage != "" {
		return o.ObjectStorage
	}
	return "seaweedfs"
}

// ReconcileCoreResourceArgs configures reconciliation of a portable core
// semantic resource (database, kv, object-storage) on Kubernetes.
type ReconcileCoreResourceArgs struct {
	ReconcileArgs
	CoreSpec  oci.CoreResourceSpec
	Providers CoreProviderOptions
}

// ReconcileCoreResource renders the portable CoreResourceSpec into canonical
// values and executes the configured Kubernetes provider template through the
// unified k8sbackend applier (or native StatefulSet workload reconciler).
func ReconcileCoreResource(ctx context.Context, args ReconcileCoreResourceArgs) (*ReconcileResult, error) {
	rendered, err := coreworkload.RenderCoreResource(ctx, coreworkload.RenderCoreResourceArgs{
		Spec:        args.CoreSpec,
		Settings:    args.Settings,
		Instance:    args.Instance.Name,
		Component:   args.Component.Name,
		Environment: args.Environment,
		Project:     args.Project,
		Namespace:   args.Instance.Namespace,
	})
	if err != nil {
		return nil, err
	}

	switch rendered.Kind {
	case oci.CoreResourceDatabase:
		return reconcileDatabaseResource(ctx, args, rendered.Database)
	case oci.CoreResourceKV:
		return reconcileKVResource(ctx, args, rendered.KV)
	case oci.CoreResourceObjectStorage:
		return reconcileObjectStorageResource(ctx, args, rendered.ObjectStorage)
	default:
		return nil, fmt.Errorf("unsupported core resource kind %q", rendered.Kind)
	}
}

var (
	// validImageTagPart matches valid OCI image tag values (no newlines, colons,
	// whitespace, or registry/digest escapes).
	validImageTagPart = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$`)
	// validPGIdent matches safe PostgreSQL database and role identifiers.
	validPGIdent = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,62}$`)
	// validPGMemory matches valid PostgreSQL memory parameter values (e.g. 256MB, 1GB, 128kB, 16384).
	validPGMemory = regexp.MustCompile(`^(?i:[1-9][0-9]{0,9}(?:[kmgt]?b)?)$`)
)

// renderCNPGClusterJSON validates database inputs and serializes a CloudNativePG
// Cluster manifest as JSON (which is valid YAML and immune to YAML injection).
func renderCNPGClusterJSON(instanceName string, db *coreworkload.RenderedDatabase) (string, error) {
	if strings.TrimSpace(instanceName) == "" {
		return "", fmt.Errorf("instance name is required")
	}
	if db == nil {
		return "", fmt.Errorf("database configuration is required")
	}
	if !validImageTagPart.MatchString(db.Version) {
		return "", fmt.Errorf("invalid postgres version %q", db.Version)
	}
	if !validPGIdent.MatchString(db.Database) {
		return "", fmt.Errorf("invalid postgres database name %q", db.Database)
	}
	if !validPGIdent.MatchString(db.Username) {
		return "", fmt.Errorf("invalid postgres username %q", db.Username)
	}
	if db.MaxConnections < 0 {
		return "", fmt.Errorf("invalid postgres maxConnections %d", db.MaxConnections)
	}
	if db.SharedBuffers != "" && !validPGMemory.MatchString(db.SharedBuffers) {
		return "", fmt.Errorf("invalid postgres sharedBuffers %q", db.SharedBuffers)
	}

	storageQty, err := resource.ParseQuantity(db.StorageSize)
	if err != nil {
		return "", fmt.Errorf("invalid storageSize %q: %w", db.StorageSize, err)
	}
	if storageQty.Sign() <= 0 {
		return "", fmt.Errorf("invalid storageSize %q: must be positive", db.StorageSize)
	}

	resources := map[string]any{}
	for _, q := range []struct {
		name string
		val  string
	}{
		{name: "cpu", val: db.CPU},
		{name: "memory", val: db.Memory},
	} {
		if q.val == "" {
			continue
		}
		parsed, parseErr := resource.ParseQuantity(q.val)
		if parseErr != nil {
			return "", fmt.Errorf("invalid %s %q: %w", q.name, q.val, parseErr)
		}
		if parsed.Sign() <= 0 {
			return "", fmt.Errorf("invalid %s %q: must be positive", q.name, q.val)
		}
		resources[q.name] = q.val
	}

	params := map[string]any{
		"max_connections": strconv.Itoa(int(db.MaxConnections)),
	}
	if db.SharedBuffers != "" {
		params["shared_buffers"] = db.SharedBuffers
	}

	spec := map[string]any{
		"instances": 1,
		"imageName": "ghcr.io/cloudnative-pg/postgresql:" + db.Version,
		"bootstrap": map[string]any{
			"initdb": map[string]any{
				"database": db.Database,
				"owner":    db.Username,
			},
		},
		"postgresql": map[string]any{
			"parameters": params,
		},
		"storage": map[string]any{
			"size": db.StorageSize,
		},
	}
	if len(resources) > 0 {
		spec["resources"] = map[string]any{
			"requests": resources,
			"limits":   maps.Clone(resources),
		}
	}

	cluster := map[string]any{
		"apiVersion": "postgresql.cnpg.io/v1",
		"kind":       "Cluster",
		"metadata":   map[string]any{"name": instanceName},
		"spec":       spec,
	}
	raw, err := json.Marshal(cluster)
	if err != nil {
		return "", fmt.Errorf("marshal CNPG Cluster: %w", err)
	}
	return string(raw), nil
}

func reconcileDatabaseResource(
	ctx context.Context,
	args ReconcileCoreResourceArgs,
	db *coreworkload.RenderedDatabase,
) (*ReconcileResult, error) {
	provider := args.Providers.EffectiveDatabasePostgres()
	serviceHost := fmt.Sprintf("%s.%s.svc", args.Instance.Name, args.Instance.Namespace)

	if provider == "cnpg" {
		clusterJSON, err := renderCNPGClusterJSON(args.Instance.Name, db)
		if err != nil {
			return nil, fmt.Errorf("render CNPG cluster: %w", err)
		}
		cnpgHost := fmt.Sprintf("%s-rw.%s.svc", args.Instance.Name, args.Instance.Namespace)
		// Extract password & url from CNPG's <instance>-app Secret, then render
		// canonical outputs so plugin actions and downstream ${{ db.DATABASE_URL }}
		// work identically to the StatefulSet provider.
		extractOutputs := []oci.OutputManifest{
			{
				Name:      "__cnpg_password",
				Sensitive: true,
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-app","key":"password"}}`),
				},
			},
			{
				Name:      "__cnpg_uri",
				Sensitive: true,
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-app","key":"uri"}}`),
				},
			},
		}
		applierArgs := args.ReconcileArgs
		applierArgs.InlineName = "core-database-cnpg"
		applierArgs.InlineYAML = clusterJSON
		applierArgs.AllowedBuiltInGVKs = []string{"postgresql.cnpg.io/v1/Cluster"}
		applierArgs.Config = &Config{
			Type: TypeManifests,
			PodSelector: map[string]string{
				"cnpg.io/cluster": "{{ .instance }}",
			},
		}
		applierArgs.Outputs = extractOutputs

		res, err := Reconcile(ctx, applierArgs)
		if err != nil {
			return nil, err
		}

		// If CNPG hasn't created <instance>-app yet, return pending result cleanly.
		pwBytes := res.Outputs.SecretData["__cnpg_password"]
		uriBytes := res.Outputs.SecretData["__cnpg_uri"]
		if len(pwBytes) == 0 || len(uriBytes) == 0 {
			res.Outputs = &workload.OutputsResult{
				StatusOutputs: map[string]v1alpha1.OutputValue{},
				SecretData:    map[string][]byte{},
			}
			return res, nil
		}

		facts := map[string]string{
			"host":     cnpgHost,
			"port":     "5432",
			"database": db.Database,
			"username": db.Username,
			"password": string(pwBytes),
			"url":      string(uriBytes),
		}
		finalOuts, err := coreworkload.RenderOutputsWithFacts(coreworkload.RenderOutputsWithFactsArgs{
			Declared:              args.Outputs,
			BaseData:              baseTemplateData(args, serviceHost),
			ResourceFacts:         facts,
			SensitiveResourceKeys: map[string]bool{"password": true, "url": true},
		})
		if err != nil {
			return nil, err
		}
		res.Outputs = toV1Alpha1Outputs(finalOuts)
		return res, nil
	}

	// Default Kubernetes provider: hardened StatefulSet + PVC + Service via the
	// existing native workload reconciler, exposing canonical .resource.* outputs.
	wSpec := oci.WorkloadSpec{
		Kind:  oci.WorkloadKindStateful,
		Image: fmt.Sprintf("postgres:%s-alpine", db.Version),
		Ports: []oci.WorkloadPort{{Name: "postgres", Port: "5432"}},
		Secrets: map[string]oci.WorkloadSecretSpec{
			"password": {Generate: oci.SecretGenerateAlphanumeric, Length: 32},
		},
		Args: []oci.WorkloadArg{
			{Values: []string{"postgres"}},
			{Values: []string{"-c"}},
			{Values: []string{fmt.Sprintf("max_connections=%d", db.MaxConnections)}},
			{Values: []string{"-c"}},
			{Values: []string{fmt.Sprintf("shared_buffers=%s", db.SharedBuffers)}},
		},
		Env: map[string]oci.WorkloadEnvValue{
			"POSTGRES_DB":       {Value: db.Database},
			"POSTGRES_USER":     {Value: db.Username},
			"POSTGRES_PASSWORD": {Value: "{{ .secrets.password }}"},
			"PGDATA":            {Value: "/var/lib/postgresql/data/pgdata"},
		},
		Volumes: []oci.WorkloadVolume{{
			Name:      "data",
			MountPath: "/var/lib/postgresql/data",
			Size:      db.StorageSize,
		}},
		Resources: &oci.WorkloadResources{
			CPU:    db.CPU,
			Memory: db.Memory,
		},
		Probes: &oci.WorkloadProbes{
			Readiness: &oci.WorkloadProbe{
				Exec:                []string{"pg_isready", "-U", db.Username, "-d", db.Database},
				InitialDelaySeconds: 5,
				PeriodSeconds:       10,
			},
		},
	}

	return reconcileWorkloadBackedCoreResource(ctx, args, wSpec, func(secrets map[string]string, _ string) (map[string]string, map[string]bool) {
		pw := secrets["password"]
		return map[string]string{
			"host":     serviceHost,
			"port":     "5432",
			"database": db.Database,
			"username": db.Username,
			"password": pw,
			"url":      fmt.Sprintf("postgresql://%s:%s@%s:5432/%s", db.Username, pw, serviceHost, db.Database),
		}, map[string]bool{"password": true, "url": true}
	})
}

func reconcileKVResource(
	ctx context.Context,
	args ReconcileCoreResourceArgs,
	kv *coreworkload.RenderedKV,
) (*ReconcileResult, error) {
	serviceHost := fmt.Sprintf("%s.%s.svc", args.Instance.Name, args.Instance.Namespace)
	cmdArgs := []oci.WorkloadArg{
		{Values: []string{"valkey-server"}},
		{Values: []string{"--requirepass"}},
		{Values: []string{"{{ .secrets.password }}"}},
		{Values: []string{"--maxmemory"}},
		{Values: []string{fmt.Sprintf("%dmb", kv.MemoryMb)}},
		{Values: []string{"--maxmemory-policy"}},
		{Values: []string{kv.MaxmemoryPolicy}},
	}
	var volumes []oci.WorkloadVolume
	switch kv.Persistence {
	case "rdb":
		cmdArgs = append(cmdArgs, oci.WorkloadArg{Values: []string{"--save", "60", "1"}})
		volumes = []oci.WorkloadVolume{{Name: "data", MountPath: "/data", Size: kv.StorageSize}}
	case "aof":
		cmdArgs = append(cmdArgs, oci.WorkloadArg{Values: []string{"--appendonly", "yes"}})
		volumes = []oci.WorkloadVolume{{Name: "data", MountPath: "/data", Size: kv.StorageSize}}
	default:
		cmdArgs = append(cmdArgs, oci.WorkloadArg{Values: []string{"--save", ""}})
	}

	wSpec := oci.WorkloadSpec{
		Kind:  oci.WorkloadKindStateful,
		Image: fmt.Sprintf("valkey/valkey:%s-alpine", kv.Version),
		Ports: []oci.WorkloadPort{{Name: "valkey", Port: "6379"}},
		Secrets: map[string]oci.WorkloadSecretSpec{
			"password": {Generate: oci.SecretGenerateAlphanumeric, Length: 32},
		},
		Args:    cmdArgs,
		Volumes: volumes,
		Probes: &oci.WorkloadProbes{
			Readiness: &oci.WorkloadProbe{
				TCPSocket: &oci.WorkloadTCPSocketAction{Port: "valkey"},
			},
		},
	}

	return reconcileWorkloadBackedCoreResource(ctx, args, wSpec, func(secrets map[string]string, _ string) (map[string]string, map[string]bool) {
		pw := secrets["password"]
		return map[string]string{
			"host":     serviceHost,
			"port":     "6379",
			"password": pw,
			"url":      fmt.Sprintf("redis://:%s@%s:6379", pw, serviceHost),
		}, map[string]bool{"password": true, "url": true}
	})
}

func reconcileObjectStorageResource(
	ctx context.Context,
	args ReconcileCoreResourceArgs,
	obj *coreworkload.RenderedObjectStorage,
) (*ReconcileResult, error) {
	serviceHost := fmt.Sprintf("%s.%s.svc", args.Instance.Name, args.Instance.Namespace)
	portStr := strconv.Itoa(int(obj.Port))
	var route *oci.WorkloadRoute
	if obj.PublicDomain != "" {
		route = &oci.WorkloadRoute{
			Host: obj.PublicDomain,
			Port: "s3",
		}
	}

	wSpec := oci.WorkloadSpec{
		Kind:  oci.WorkloadKindStateful,
		Image: fmt.Sprintf("chrislusf/seaweedfs:%s", obj.Version),
		Ports: []oci.WorkloadPort{
			{Name: "s3", Port: oci.StringOrInt(portStr)},
			{Name: "master", Port: "9333"},
			{Name: "filer", Port: "8888"},
		},
		Secrets: map[string]oci.WorkloadSecretSpec{
			"accessKeyId":     {Generate: oci.SecretGenerateAlphanumeric, Length: 20},
			"secretAccessKey": {Generate: oci.SecretGenerateAlphanumeric, Length: 40},
		},
		Files: []oci.WorkloadFile{{
			Path:    "/etc/seaweedfs/s3.json",
			Secret:  true,
			Content: `{"identities":[{"name":"admin","credentials":[{"accessKey":"{{ .secrets.accessKeyId }}","secretKey":"{{ .secrets.secretAccessKey }}"}],"actions":["Admin","Read","List","Tagging","Write"]}]}`,
		}},
		Args: []oci.WorkloadArg{
			{Values: []string{"server"}},
			{Values: []string{"-dir=/data"}},
			{Values: []string{"-s3"}},
			{Values: []string{"-s3.port=" + portStr}},
			{Values: []string{"-s3.config=/etc/seaweedfs/s3.json"}},
			{Values: []string{"-volume.max=0"}},
			{Values: []string{fmt.Sprintf("-master.volumeSizeLimitMB=%d", obj.VolumeSizeLimitMb)}},
		},
		Volumes: []oci.WorkloadVolume{{
			Name:      "data",
			MountPath: "/data",
			Size:      obj.StorageSize,
		}},
		Route: route,
		Probes: &oci.WorkloadProbes{
			Readiness: &oci.WorkloadProbe{
				TCPSocket:           &oci.WorkloadTCPSocketAction{Port: "s3"},
				InitialDelaySeconds: 5,
				PeriodSeconds:       10,
			},
			Liveness: &oci.WorkloadProbe{
				TCPSocket:           &oci.WorkloadTCPSocketAction{Port: "s3"},
				InitialDelaySeconds: 15,
				PeriodSeconds:       20,
			},
		},
	}

	return reconcileWorkloadBackedCoreResource(ctx, args, wSpec, func(secrets map[string]string, routeURL string) (map[string]string, map[string]bool) {
		endpoint := fmt.Sprintf("http://%s:%s", serviceHost, portStr)
		publicURL := routeURL
		if publicURL == "" {
			publicURL = endpoint
		}
		return map[string]string{
			"endpoint":        endpoint,
			"region":          obj.Region,
			"publicUrl":       publicURL,
			"accessKeyId":     secrets["accessKeyId"],
			"secretAccessKey": secrets["secretAccessKey"],
		}, map[string]bool{"accessKeyId": true, "secretAccessKey": true}
	})
}

func reconcileWorkloadBackedCoreResource(
	ctx context.Context,
	args ReconcileCoreResourceArgs,
	wSpec oci.WorkloadSpec,
	buildFacts func(secrets map[string]string, routeURL string) (map[string]string, map[string]bool),
) (*ReconcileResult, error) {
	labels := workload.Labels(args.Project, args.Environment, args.Component.Name, args.Instance.Name, args.Plugin)
	secretsMap, err := reconcileSecrets(ctx, args.ReconcileArgs, labels, wSpec.Secrets)
	if err != nil {
		return nil, err
	}

	wRes, err := workload.Reconcile(ctx, workload.ReconcileArgs{
		Client:      args.Client,
		APIReader:   args.APIReader,
		Scheme:      args.Scheme,
		Instance:    args.Instance,
		Component:   args.Component,
		Environment: args.Environment,
		Project:     args.Project,
		Plugin:      args.Plugin,
		Spec:        wSpec,
		Outputs:     nil, // rendered via Phase-2 RenderOutputsWithFacts below
		Settings:    args.Settings,
		GatewayAPI:  args.GatewayAPI,
		Gateway:     args.Gateway,
	})
	if err != nil {
		return nil, err
	}

	serviceHost := fmt.Sprintf("%s.%s.svc", args.Instance.Name, args.Instance.Namespace)
	facts, sensitiveKeys := buildFacts(secretsMap, wRes.URL)
	baseData := baseTemplateData(args, serviceHost)
	baseData["route"] = map[string]any{"url": wRes.URL}

	coreOuts, err := coreworkload.RenderOutputsWithFacts(coreworkload.RenderOutputsWithFactsArgs{
		Declared:              args.Outputs,
		BaseData:              baseData,
		Secrets:               secretsMap,
		ResourceFacts:         facts,
		SensitiveResourceKeys: sensitiveKeys,
	})
	if err != nil {
		return nil, err
	}

	return &ReconcileResult{
		Runtime:      wRes.Runtime,
		Outputs:      toV1Alpha1Outputs(coreOuts),
		URL:          wRes.URL,
		Image:        wRes.Rendered.Image,
		Available:    wRes.Available,
		AvailReason:  wRes.AvailReason,
		AvailMessage: wRes.AvailMessage,
	}, nil
}

func baseTemplateData(args ReconcileCoreResourceArgs, serviceHost string) map[string]any {
	return map[string]any{
		"settings":    nonNilMap(args.Settings),
		"instance":    args.Instance.Name,
		"component":   args.Component.Name,
		"environment": args.Environment,
		"project":     args.Project,
		"namespace":   args.Instance.Namespace,
		"service":     map[string]any{"host": serviceHost},
	}
}
