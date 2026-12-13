export type ErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "INTERNAL"
  | "PLUGIN_UNAVAILABLE";

export interface Condition {
  type: string;
  status: "True" | "False" | "Unknown";
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

export interface SecretKeyRef {
  key: string;
  name?: string;
  scope?: "instance" | "environment" | "project" | "store";
  store?: string;
}

export type ComponentOutput = "host" | "port" | "internalUrl" | "url";

export interface ComponentRef {
  name: string;
  output: ComponentOutput;
}

export interface EnvVarSource {
  componentRef?: ComponentRef;
  secretRef?: SecretKeyRef;
}

export interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: EnvVarSource;
}

export interface Resources {
  cpu?: string;
  memory?: string;
}

export interface Position {
  x: number;
  y: number;
}

export interface ProjectSpec {
  displayName?: string;
  variables?: EnvVar[];
}

export type ProjectPhase = "Pending" | "Active" | "Terminating";

export interface ProjectStatus {
  namespace?: string;
  phase?: ProjectPhase;
  environments?: string[];
  conditions?: Condition[];
  observedGeneration?: number;
}

export interface Project {
  name: string;
  labels?: Record<string, string>;
  createdAt: string;
  spec: ProjectSpec;
  status: ProjectStatus;
}

export type EnvironmentPhase = "Pending" | "Active" | "Terminating";

export interface EnvironmentSpec {
  displayName?: string;
  variables?: EnvVar[];
}

export interface EnvironmentStatus {
  namespace?: string;
  phase?: EnvironmentPhase;
  conditions?: Condition[];
  observedGeneration?: number;
}

export interface Environment {
  name: string;
  labels?: Record<string, string>;
  createdAt: string;
  spec: EnvironmentSpec;
  status: EnvironmentStatus;
}

export type WebhookEvent = "registry_package" | "workflow_run";

export interface TriggerConfig {
  events?: WebhookEvent[];
  secretRef: SecretKeyRef;
}

export interface Trigger {
  type: "githubWebhook";
  config: TriggerConfig;
}

export type RegistryScope = "Project" | "Cluster";

export interface PullSecretRef {
  name: string;
  scope?: RegistryScope;
}

export interface SourceConfig {
  repo: string;
  image: string;
  tag?: string;
  pullSecret?: PullSecretRef;
}

export interface Source {
  type: "github";
  config: SourceConfig;
  trigger?: Trigger;
}

export interface HealthCheck {
  path: string;
  port?: number;
}

export interface ComponentSpec {
  displayName?: string;
  plugin?: string;
  componentType?: string;
  provider?: string;
  schemaVersion?: number;
  settings?: Record<string, unknown>;
  source?: Source;
  port?: number;
  healthCheck?: HealthCheck;
  replicas?: number;
  resources?: Resources;
  env?: EnvVar[];
}

export interface ComponentStatus {
  instances?: string[];
  conditions?: Condition[];
  observedGeneration?: number;
}

export interface Component {
  name: string;
  createdAt: string;
  position?: Position;
  spec: ComponentSpec;
  status: ComponentStatus;
}

export type ReleaseType = "track" | "pin";

export interface ReleaseConfig {
  tag?: string;
  digest?: string;
}

export interface Release {
  type: ReleaseType;
  config?: ReleaseConfig;
}

export type InstancePhase = "Pending" | "Deploying" | "Running" | "Failed";

export interface Outputs {
  host?: string;
  port?: number;
  internalUrl?: string;
  url?: string;
}

export interface ComponentOutputValue {
  value?: string;
  sensitive?: boolean;
}

export interface InstancePodSummary {
  name: string;
  phase?: string;
  ready?: boolean;
  restarts?: number;
  image?: string;
  startedAt?: string;
}

export interface InstanceRuntimeStatus {
  revision?: number;
  image?: string;
  desiredReplicas?: number;
  readyReplicas?: number;
  availableReplicas?: number;
  updatedReplicas?: number;
  pods?: InstancePodSummary[];
}

export interface InstanceRevisionSummary {
  revision: number;
  image?: string;
  settings?: Record<string, unknown>;
  createdAt: string;
}

export interface InstanceSpec {
  component: string;
  provider?: string;
  release?: Release;
  schemaVersion?: number;
  settings?: Record<string, unknown>;
  replicas?: number;
  resources?: Resources;
  env?: EnvVar[];
  domains?: string[];
}

export interface InstanceStatus {
  digest?: string;
  image?: string;
  phase?: InstancePhase;
  provider?: string;
  url?: string;
  readyReplicas?: number;
  lastDeployedAt?: string;
  lastResolvedRequest?: string;
  outputs?: Outputs;
  componentOutputs?: Record<string, ComponentOutputValue>;
  runtime?: InstanceRuntimeStatus;
  revisions?: InstanceRevisionSummary[];
  conditions?: Condition[];
  observedGeneration?: number;
}

export interface Instance {
  name: string;
  namespace: string;
  createdAt: string;
  lastActor?: string;
  spec: InstanceSpec;
  status: InstanceStatus;
}

export interface Registry {
  name: string;
  server: string;
  username: string;
  /** Projects allowed to use a shared registry; empty means all. */
  projects?: string[];
  createdAt: string;
}

export interface AvailableRegistry {
  name: string;
  scope: RegistryScope;
  server: string;
}

export type LoginMethod = "admin" | "oidc";

export interface AuthProviders {
  admin: boolean;
  oidc?: { name: string; loginUrl: string };
}

export type GlobalCapability =
  | "projects.create"
  | "registries.manage"
  | "secretStores.list"
  | "secretStores.manage"
  | "plugins.list"
  | "plugins.manage"
  | "admin.settings.read"
  | "admin.settings.manage"
  | "admin.access.read"
  | "admin.access.manage";

export type ProjectCapability =
  | "project.update"
  | "project.delete"
  | "project.secrets.list"
  | "project.secrets.manage"
  | "environments.create"
  | "environments.delete"
  | "components.create"
  | "components.update"
  | "components.delete"
  | "registries.manage"
  | "environment.update"
  | "instances.deploy"
  | "instances.scale"
  | "instances.update"
  | "secrets.list"
  | "secrets.manage"
  | "logs.read"
  | "access.read"
  | "access.manage"
  | "changesets.read"
  | "changesets.write";

export type KubeAuthMode = "impersonation" | "tokenForwarding";

export interface AdminSettings {
  kubeAuthMode: KubeAuthMode;
  oidcConfigured: boolean;
  oidcUsernamePrefix: string;
  oidcGroupsPrefix: string;
  impersonationAvailable: boolean;
}

export interface KubeAuthTestResult {
  ok: boolean;
  clusterUsername?: string;
  clusterGroups?: string[];
  prefixMatch: boolean;
  isAdmin: boolean;
  error?: string;
}

export type BuiltinRole =
  | "moonrake-viewer"
  | "moonrake-deployer"
  | "moonrake-editor"
  | "moonrake-admin";

export type AccessSubjectKind = "User" | "Group";

export interface AccessSubject {
  kind: AccessSubjectKind;
  name: string;
}

export interface AccessActionGrant {
  plugin: string;
  action: string;
}

export type AccessScope = "cluster" | "project" | "environment";

export interface AccessBinding {
  name: string;
  scope: AccessScope;
  environment?: string;
  roleKind: "ClusterRole" | "Role";
  roleName: string;
  action?: AccessActionGrant;
  subjects: AccessSubject[];
  propagated: boolean;
  propagatedFrom?: string;
}

export interface ClusterAccessList {
  bindings: AccessBinding[];
}

export interface ProjectAccessList {
  projectBindings: AccessBinding[];
  environmentBindings: Record<string, AccessBinding[]>;
}

export interface Me {
  user: string;
  name?: string;
  email?: string;
  method: LoginMethod;
  groups: string[];
  expiresAt: string;
  capabilities: Partial<Record<GlobalCapability, boolean>>;
  features?: Readonly<Record<string, boolean>>;
}

export type SecretKeyScope = "project" | "environment" | "instance" | "store";

export interface SecretKey {
  key: string;
  scope: SecretKeyScope;
  updatedAt?: string;
  overridesProject?: boolean;
}

export interface SealingKey {
  keyId: string;
  algorithm: string;
  publicKey: string;
}

export interface SecretPublicKeyResponse {
  supported: boolean;
  key?: SealingKey;
}

export interface LogLine {
  timestamp: string;
  level?: string;
  message: string;
  replica: string;
  container?: string;
  stream?: string;
}

export type EventCategory =
  | "deploy"
  | "image"
  | "replica"
  | "health"
  | "scaling"
  | "storage"
  | "network"
  | "runtime";

export type EventSeverity = "info" | "warning" | "error";

export interface ComponentEvent {
  id: string;
  kind: string;
  category: EventCategory;
  severity: EventSeverity;
  title: string;
  message: string;
  replica?: string;
  rawReason?: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

export type PluginCapability =
  | "component:read"
  | "component:write"
  | "jobs:run";

export type PluginScopeType = "Cluster" | "Projects";

export interface PluginScope {
  type: PluginScopeType;
  projects?: string[];
}

export interface PluginComponentTypeOutput {
  name: string;
  description?: string;
  sensitive: boolean;
}

export interface PluginProviderSummary {
  id: string;
  displayName?: string;
  description?: string;
  runtime?: string;
  available: boolean;
  unavailableReason?: string;
}

export interface PluginComponentTypeSummary {
  id: string;
  displayName: string;
  icon?: string;
  description?: string;
  schemaVersion: number;
  coreResource?: string;
  supportedRuntimes?: string[];
  providers?: PluginProviderSummary[];
  outputs?: PluginComponentTypeOutput[];
}

export interface PluginPanelSummary {
  id: string;
  title: string;
  icon?: string;
  componentTypes: string[];
}

export type PluginActionRole = "viewer" | "deployer" | "editor" | "admin";

export interface PluginActionSummary {
  id: string;
  displayName: string;
  description?: string;
  componentTypes: string[];
  role: PluginActionRole;
  mutating: boolean;
  streaming?: boolean;
}

export interface PluginCondition {
  type: string;
  status: string;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

export interface PluginPullSecretRef {
  name: string;
}

export interface PluginStatus {
  phase: string;
  displayName?: string;
  description?: string;
  version?: string;
  resolvedDigest?: string;
  pluginApiVersion?: string;
  backendEndpoint?: string;
  uiEntry?: string;
  componentTypes?: PluginComponentTypeSummary[];
  panels?: PluginPanelSummary[];
  actions?: PluginActionSummary[];
  declaredCapabilities?: PluginCapability[];
  declaredRuntimePermissions?: Record<string, string[]>;
  conditions?: PluginCondition[];
}

export interface Plugin {
  name: string;
  ref: string;
  pullSecretRef?: PluginPullSecretRef;
  scope: PluginScope;
  enabled: boolean;
  dev?: boolean;
  approvedCapabilities: PluginCapability[];
  approvedRuntimePermissions?: Record<string, string[]>;
  status: PluginStatus;
  createdAt?: string;
}

export interface PluginInspectResponse {
  name: string;
  displayName: string;
  description?: string;
  version: string;
  resolvedDigest: string;
  pluginApiVersion: string;
  compatible: boolean;
  incompatibleReason?: string;
  runtimeName?: string;
  runtimeCompatible?: boolean;
  uiEntry?: string;
  componentTypes?: PluginComponentTypeSummary[];
  panels?: PluginPanelSummary[];
  actions?: PluginActionSummary[];
  declaredCapabilities: PluginCapability[];
  addedCapabilities?: PluginCapability[];
  existingApprovedCapabilities?: PluginCapability[];
  declaredRuntimePermissions?: Record<string, string[]>;
  addedRuntimePermissions?: Record<string, string[]>;
  existingApprovedRuntimePermissions?: Record<string, string[]>;
}

export interface PluginDependentEnvironment {
  environment: string;
  components: string[];
}

export interface PluginDependentProject {
  project: string;
  environments: PluginDependentEnvironment[];
}

export interface PluginDependentsResponse {
  plugin: string;
  totalComponents: number;
  projects: PluginDependentProject[];
}

export type StagedChangeKind =
  | "component"
  | "instance"
  | "secret"
  | "instanceSecret"
  | "environment";

export type StagedChangeOp = "create" | "update" | "delete";

export interface StagedChange {
  kind: StagedChangeKind;
  name: string;
  operation: StagedChangeOp;
  patch?: Record<string, unknown>;
  secretRef?: string;
  actor?: string;
  updatedAt?: string;
}

export interface Changeset {
  name: string;
  project: string;
  environment: string;
  resourceVersion?: string;
  changes: StagedChange[];
  createdAt?: string;
  updatedAt?: string;
}

export interface DeployChangeSelector {
  kind: StagedChangeKind;
  name: string;
}

export interface DeployChangesetResponse {
  applied: number;
  remaining?: number;
}

export type SecretStorePhase = "Pending" | "Ready" | "Degraded";

export interface SecretStoreAccess {
  allProjects?: boolean;
  projects?: string[];
  projectSelector?: Record<string, string>;
  environmentSelector?: Record<string, string>;
}

export interface SecretStoreSpec {
  displayName?: string;
  provider: string;
  delivery?: string;
  writable?: boolean;
  access?: SecretStoreAccess;
  config?: Record<string, unknown>;
}

export interface SecretStoreKeyMeta {
  key: string;
  updatedAt?: string;
}

export interface SecretStoreStatus {
  phase?: SecretStorePhase;
  matchedProjects?: string[];
  keyCount?: number;
  keys?: SecretStoreKeyMeta[];
  conditions?: Condition[];
  observedGeneration?: number;
}

export interface SecretStore {
  name: string;
  createdAt: string;
  spec: SecretStoreSpec;
  status: SecretStoreStatus;
}

export interface SecretStoreProviderSummary {
  id: string;
  displayName: string;
  description?: string;
  delivery?: string;
  writable: boolean;
  clientSealing: boolean;
  available: boolean;
  unavailableReason?: string;
}

export interface SharedSecretKey {
  key: string;
  store: string;
  storeDisplayName?: string;
  updatedAt?: string;
}

export interface SecretStorePreviewProject {
  name: string;
  displayName?: string;
  matchedEnvironments: string[];
}

export interface SecretStorePreviewResponse {
  matchedProjects: SecretStorePreviewProject[];
  totalProjects: number;
  totalEnvironments: number;
}
