package api_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/seal"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const anyMatch = "*"

var (
	admin = spec.Identity{User: spec.AdminUser, Groups: []string{spec.GroupAdmins, spec.GroupAuthenticated}, Method: "admin"}
	alice = spec.Identity{User: "oidc:alice", Groups: []string{spec.GroupAuthenticated}, Method: "oidc"}

	adminPolicy = testPolicy{{Subject: spec.GroupAdmins, Action: anyMatch}}
)

type testRule struct {
	Subject     string
	Action      string
	Level       driver.ScopeLevel
	Project     string
	Environment string
	Resource    string
}

type testPolicy []testRule

func (p testPolicy) allows(id spec.Identity, perm driver.Permission) bool {
	subjects := append([]string{id.User}, id.Groups...)
	for _, r := range p {
		if r.Subject != "" && r.Subject != anyMatch && !slices.Contains(subjects, r.Subject) {
			continue
		}
		if r.Action != "" && r.Action != anyMatch && r.Action != perm.Action {
			continue
		}
		if r.Level != "" && r.Level != anyMatch && r.Level != perm.Scope.Level {
			continue
		}
		if r.Project != "" && r.Project != anyMatch && r.Project != perm.Scope.Project {
			continue
		}
		if r.Environment != "" && r.Environment != anyMatch && r.Environment != perm.Scope.Environment {
			continue
		}
		if r.Resource != "" && r.Resource != anyMatch && r.Resource != perm.Resource {
			continue
		}
		return true
	}
	return false
}

type recordedOp struct {
	User   string
	Groups []string
	Op     string
	Kind   string
}

type opRecorder struct {
	mu  sync.Mutex
	ops []recordedOp
}

func (r *opRecorder) add(id spec.Identity, op, kind string) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ops = append(r.ops, recordedOp{User: id.User, Groups: slices.Clone(id.Groups), Op: op, Kind: kind})
}

func (r *opRecorder) reset() {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ops = nil
}

func (r *opRecorder) snapshot() []recordedOp {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.ops)
}

func (r *opRecorder) has(user, op, kind string) bool {
	for _, o := range r.snapshot() {
		if o.User == user && o.Op == op && o.Kind == kind {
			return true
		}
	}
	return false
}

// Seed wrappers for special test fixtures.
type takenNamespace string

type operatorSecretSeed struct {
	Project     string
	Environment string
	Name        string
	Data        map[string][]byte
}

type componentOutputsSeed struct {
	Project     string
	Environment string
	Component   string
	Data        map[string][]byte
}

type pluginTokenSeed struct {
	Plugin string
	Token  string
}

type nonMoonrakeBindingSeed struct {
	Binding spec.RoleBinding
}

type fakeState struct {
	mu sync.Mutex

	rec *opRecorder
	az  *fakeAuthorizer

	projects          map[string]spec.Project
	envs              map[string]spec.Environment
	components        map[string]spec.Component
	instances         map[string]spec.Instance
	plugins           map[string]spec.Plugin
	tasks             map[string]spec.Task
	changesets        map[string]spec.Changeset
	changesetSecrets  map[string]map[string]string
	changesetRV       int64
	sealingKey        seal.KeyPair
	sealingRing       *seal.KeyRing
	sealedBuckets     map[string]map[string]string
	sealedMeta        map[string]map[string]time.Time
	secretStores      map[string]spec.SecretStore
	secrets           map[string]spec.Secret
	operatorSecrets   map[string]bool
	componentOutputs  map[string]map[string][]byte
	pluginTokens      map[string]string
	systemSecrets     map[string]map[string][]byte
	clusterRegistries map[string]spec.Registry
	projectRegistries map[string]spec.Registry
	takenNamespaces   map[string]bool

	failCreate map[string]error
	failUpdate map[string]error
	failDelete map[string]error
	outputsErr error

	onCreateComponent       func(comp spec.Component)
	onBeforeChangesetUpsert func(cs spec.Changeset)

	lastUpdatedPlugin map[string]spec.Plugin
	instWatchers      map[string][]chan driver.WatchEvent[spec.Instance]
	changesetWatchers map[string][]chan driver.WatchEvent[spec.Changeset]
}

func newFakeState(policy testPolicy, items ...any) *fakeState {
	kp, _ := seal.GenerateKeyPair("test-k1")
	ring, _ := seal.NewKeyRing("test-k1", []seal.KeyPair{kp})
	rec := &opRecorder{}
	s := &fakeState{
		rec:               rec,
		projects:          make(map[string]spec.Project),
		envs:              make(map[string]spec.Environment),
		components:        make(map[string]spec.Component),
		instances:         make(map[string]spec.Instance),
		plugins:           make(map[string]spec.Plugin),
		tasks:             make(map[string]spec.Task),
		changesets:        make(map[string]spec.Changeset),
		changesetSecrets:  make(map[string]map[string]string),
		sealingKey:        kp,
		sealingRing:       ring,
		sealedBuckets:     make(map[string]map[string]string),
		sealedMeta:        make(map[string]map[string]time.Time),
		secretStores:      make(map[string]spec.SecretStore),
		secrets:           make(map[string]spec.Secret),
		operatorSecrets:   make(map[string]bool),
		componentOutputs:  make(map[string]map[string][]byte),
		pluginTokens:      make(map[string]string),
		systemSecrets:     make(map[string]map[string][]byte),
		clusterRegistries: make(map[string]spec.Registry),
		projectRegistries: make(map[string]spec.Registry),
		takenNamespaces:   make(map[string]bool),
		failCreate:        make(map[string]error),
		failUpdate:        make(map[string]error),
		failDelete:        make(map[string]error),
		lastUpdatedPlugin: make(map[string]spec.Plugin),
		instWatchers:      make(map[string][]chan driver.WatchEvent[spec.Instance]),
		changesetWatchers: make(map[string][]chan driver.WatchEvent[spec.Changeset]),
	}
	s.az = &fakeAuthorizer{
		state:              s,
		policy:             policy,
		rec:                rec,
		forbiddenEnvScopes: make(map[string]bool),
	}
	for _, item := range items {
		s.seed(item)
	}
	return s
}

func (s *fakeState) seed(item any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch v := item.(type) {
	case spec.Project:
		s.projects[v.Name] = v
	case *spec.Project:
		if v != nil {
			s.projects[v.Name] = *v
		}
	case spec.Environment:
		s.envs[envKey(v.Project, v.Name)] = v
	case *spec.Environment:
		if v != nil {
			s.envs[envKey(v.Project, v.Name)] = *v
		}
	case spec.Component:
		s.components[compKey(v.Project, v.Name)] = v
	case *spec.Component:
		if v != nil {
			s.components[compKey(v.Project, v.Name)] = *v
		}
	case spec.Instance:
		s.instances[instKey(v.Project, v.Environment, v.Name)] = v
	case spec.SecretStore:
		s.secretStores[v.Name] = v
	case *spec.SecretStore:
		if v != nil {
			s.secretStores[v.Name] = *v
		}
	case *spec.Instance:
		if v != nil {
			s.instances[instKey(v.Project, v.Environment, v.Name)] = *v
		}
	case spec.Plugin:
		s.plugins[v.Name] = v
	case *spec.Plugin:
		if v != nil {
			s.plugins[v.Name] = *v
		}
	case spec.Task:
		s.tasks[instKey(v.Project, v.Environment, v.Name)] = v
	case *spec.Task:
		if v != nil {
			s.tasks[instKey(v.Project, v.Environment, v.Name)] = *v
		}
	case spec.Changeset:
		s.changesets[envKey(v.Project, v.Environment)] = cloneChangeset(v)
	case *spec.Changeset:
		if v != nil {
			s.changesets[envKey(v.Project, v.Environment)] = cloneChangeset(*v)
		}
	case spec.Secret:
		s.secrets[instKey(v.Project, v.Environment, v.Name)] = v
	case *spec.Secret:
		if v != nil {
			s.secrets[instKey(v.Project, v.Environment, v.Name)] = *v
		}
	case operatorSecretSeed:
		k := instKey(v.Project, v.Environment, v.Name)
		s.secrets[k] = spec.Secret{Name: v.Name, Project: v.Project, Environment: v.Environment, Data: v.Data}
		s.operatorSecrets[k] = true
	case componentOutputsSeed:
		s.componentOutputs[instKey(v.Project, v.Environment, v.Component)] = v.Data
	case pluginTokenSeed:
		s.pluginTokens[v.Plugin] = v.Token
	case spec.Registry:
		if v.Scope == spec.RegistryScopeProject || v.Project != "" {
			v.Scope = spec.RegistryScopeProject
			s.projectRegistries[compKey(v.Project, v.Name)] = v
		} else {
			v.Scope = spec.RegistryScopeCluster
			s.clusterRegistries[v.Name] = v
		}
	case takenNamespace:
		s.takenNamespaces[string(v)] = true
	case spec.RoleBinding:
		s.az.bindings = append(s.az.bindings, v)
	case nonMoonrakeBindingSeed:
		s.az.nonMoonrakeBindings = append(s.az.nonMoonrakeBindings, v.Binding)
	}
}

func envKey(project, env string) string        { return project + "/" + env }
func compKey(project, comp string) string      { return project + "/" + comp }
func instKey(project, env, name string) string { return project + "/" + env + "/" + name }

func (s *fakeState) checkUser(ctx context.Context, op, kind string) error {
	id, ok := spec.IdentityFromContext(ctx)
	if !ok {
		return nil
	}
	if strings.HasPrefix(id.User, "system:") {
		return fmt.Errorf("%w: system identity %q is not allowed", driver.ErrForbidden, id.User)
	}
	for _, g := range id.Groups {
		if strings.HasPrefix(g, "system:") {
			return fmt.Errorf("%w: system group %q is not allowed", driver.ErrForbidden, g)
		}
	}
	s.rec.add(id, op, kind)
	return nil
}

func (s *fakeState) snapshot() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	dump := struct {
		Projects          map[string]spec.Project
		Envs              map[string]spec.Environment
		Components        map[string]spec.Component
		Instances         map[string]spec.Instance
		Plugins           map[string]spec.Plugin
		Tasks             map[string]spec.Task
		Changesets        map[string]spec.Changeset
		ChangesetSecrets  map[string]map[string]string
		SecretStores      map[string]spec.SecretStore
		Secrets           map[string]spec.Secret
		ClusterRegistries map[string]spec.Registry
		ProjectRegistries map[string]spec.Registry
		Bindings          []spec.RoleBinding
	}{
		Projects:          s.projects,
		Envs:              s.envs,
		Components:        s.components,
		Instances:         s.instances,
		Plugins:           s.plugins,
		Tasks:             s.tasks,
		Changesets:        s.changesets,
		ChangesetSecrets:  s.changesetSecrets,
		SecretStores:      s.secretStores,
		Secrets:           s.secrets,
		ClusterRegistries: s.clusterRegistries,
		ProjectRegistries: s.projectRegistries,
		Bindings:          s.az.bindings,
	}
	b, _ := json.Marshal(dump)
	return string(b)
}

func (s *fakeState) Projects() driver.ProjectStore         { return &fakeProjectStore{s} }
func (s *fakeState) Environments() driver.EnvironmentStore { return &fakeEnvStore{s} }
func (s *fakeState) Components() driver.ComponentStore     { return &fakeCompStore{s} }
func (s *fakeState) Instances() driver.InstanceStore       { return &fakeInstStore{s} }
func (s *fakeState) Plugins() driver.PluginStore           { return &fakePluginStore{s} }
func (s *fakeState) Tasks() driver.TaskStore               { return &fakeTaskStore{s} }
func (s *fakeState) Changesets() driver.ChangesetStore     { return &fakeChangesetStore{s} }
func (s *fakeState) Secrets() driver.SecretStore                 { return &fakeSecretStore{s} }
func (s *fakeState) SecretStores() driver.SecretStoreConfigStore { return &fakeSecretStoreConfigStore{s} }
func (s *fakeState) SystemSecrets() driver.SystemSecretStore     { return &fakeSystemSecretStore{s} }
func (s *fakeState) Registries() driver.RegistryStore      { return &fakeRegistryStore{s} }
func (s *fakeState) Access() driver.Authorizer             { return s.az }

// --- Projects ---

type fakeProjectStore struct{ s *fakeState }

func (p *fakeProjectStore) Get(_ context.Context, name string) (spec.Project, error) {
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	obj, ok := p.s.projects[name]
	if !ok {
		return spec.Project{}, fmt.Errorf("%w: project %q not found", driver.ErrNotFound, name)
	}
	return obj, nil
}

func (p *fakeProjectStore) List(_ context.Context) ([]spec.Project, error) {
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	out := make([]spec.Project, 0, len(p.s.projects))
	for _, v := range p.s.projects {
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (p *fakeProjectStore) Create(ctx context.Context, proj spec.Project) (spec.Project, error) {
	if err := p.s.checkUser(ctx, "create", "project"); err != nil {
		return spec.Project{}, err
	}
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	if err := p.s.failCreate["project"]; err != nil {
		return spec.Project{}, err
	}
	if _, exists := p.s.projects[proj.Name]; exists {
		return spec.Project{}, fmt.Errorf("%w: project %q already exists", driver.ErrAlreadyExists, proj.Name)
	}
	if p.s.takenNamespaces[proj.Name] {
		return spec.Project{}, fmt.Errorf("%w: namespace %q already exists", driver.ErrConflict, proj.Name)
	}
	if proj.CreatedAt.IsZero() {
		proj.CreatedAt = time.Now().UTC()
	}
	p.s.projects[proj.Name] = proj
	return proj, nil
}

func (p *fakeProjectStore) Update(ctx context.Context, proj spec.Project) (spec.Project, error) {
	if err := p.s.checkUser(ctx, "update", "project"); err != nil {
		return spec.Project{}, err
	}
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	if err := p.s.failUpdate["project"]; err != nil {
		return spec.Project{}, err
	}
	if _, exists := p.s.projects[proj.Name]; !exists {
		return spec.Project{}, fmt.Errorf("%w: project %q not found", driver.ErrNotFound, proj.Name)
	}
	p.s.projects[proj.Name] = proj
	return proj, nil
}

func (p *fakeProjectStore) UpdateStatus(ctx context.Context, proj spec.Project) (spec.Project, error) {
	return p.Update(ctx, proj)
}

func (p *fakeProjectStore) Delete(ctx context.Context, name string) error {
	if err := p.s.checkUser(ctx, "delete", "project"); err != nil {
		return err
	}
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	if _, exists := p.s.projects[name]; !exists {
		return fmt.Errorf("%w: project %q not found", driver.ErrNotFound, name)
	}
	delete(p.s.projects, name)
	return nil
}

func (p *fakeProjectStore) Watch(ctx context.Context) (<-chan driver.WatchEvent[spec.Project], error) {
	ch := make(chan driver.WatchEvent[spec.Project])
	go func() { <-ctx.Done(); close(ch) }()
	return ch, nil
}

// --- Environments ---

type fakeEnvStore struct{ s *fakeState }

func (e *fakeEnvStore) Get(_ context.Context, project, name string) (spec.Environment, error) {
	e.s.mu.Lock()
	defer e.s.mu.Unlock()
	obj, ok := e.s.envs[envKey(project, name)]
	if !ok {
		return spec.Environment{}, fmt.Errorf("%w: environment %q not found", driver.ErrNotFound, name)
	}
	return obj, nil
}

func (e *fakeEnvStore) List(_ context.Context, project string) ([]spec.Environment, error) {
	e.s.mu.Lock()
	defer e.s.mu.Unlock()
	out := make([]spec.Environment, 0)
	for _, v := range e.s.envs {
		if v.Project == project {
			out = append(out, v)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (e *fakeEnvStore) Create(ctx context.Context, env spec.Environment) (spec.Environment, error) {
	if err := e.s.checkUser(ctx, "create", "environment"); err != nil {
		return spec.Environment{}, err
	}
	e.s.mu.Lock()
	defer e.s.mu.Unlock()
	if err := e.s.failCreate["environment"]; err != nil {
		return spec.Environment{}, err
	}
	k := envKey(env.Project, env.Name)
	if _, exists := e.s.envs[k]; exists {
		return spec.Environment{}, fmt.Errorf("%w: environment %q already exists", driver.ErrAlreadyExists, env.Name)
	}
	if e.s.takenNamespaces[env.Project+"-"+env.Name] {
		return spec.Environment{}, fmt.Errorf("%w: namespace %q already exists", driver.ErrConflict, env.Project+"-"+env.Name)
	}
	if env.CreatedAt.IsZero() {
		env.CreatedAt = time.Now().UTC()
	}
	e.s.envs[k] = env
	return env, nil
}

func (e *fakeEnvStore) Update(ctx context.Context, env spec.Environment) (spec.Environment, error) {
	if err := e.s.checkUser(ctx, "update", "environment"); err != nil {
		return spec.Environment{}, err
	}
	e.s.mu.Lock()
	defer e.s.mu.Unlock()
	if err := e.s.failUpdate["environment"]; err != nil {
		return spec.Environment{}, err
	}
	k := envKey(env.Project, env.Name)
	if _, exists := e.s.envs[k]; !exists {
		return spec.Environment{}, fmt.Errorf("%w: environment %q not found", driver.ErrNotFound, env.Name)
	}
	e.s.envs[k] = env
	return env, nil
}

func (e *fakeEnvStore) UpdateStatus(ctx context.Context, env spec.Environment) (spec.Environment, error) {
	return e.Update(ctx, env)
}

func (e *fakeEnvStore) Delete(ctx context.Context, project, name string) error {
	if err := e.s.checkUser(ctx, "delete", "environment"); err != nil {
		return err
	}
	e.s.mu.Lock()
	defer e.s.mu.Unlock()
	k := envKey(project, name)
	if _, exists := e.s.envs[k]; !exists {
		return fmt.Errorf("%w: environment %q not found", driver.ErrNotFound, name)
	}
	delete(e.s.envs, k)
	return nil
}

func (e *fakeEnvStore) Watch(ctx context.Context, _ string) (<-chan driver.WatchEvent[spec.Environment], error) {
	ch := make(chan driver.WatchEvent[spec.Environment])
	go func() { <-ctx.Done(); close(ch) }()
	return ch, nil
}

// --- Components ---

type fakeCompStore struct{ s *fakeState }

func (c *fakeCompStore) Get(_ context.Context, project, name string) (spec.Component, error) {
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	obj, ok := c.s.components[compKey(project, name)]
	if !ok {
		return spec.Component{}, fmt.Errorf("%w: component %q not found", driver.ErrNotFound, name)
	}
	return obj, nil
}

func (c *fakeCompStore) List(_ context.Context, project string) ([]spec.Component, error) {
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	out := make([]spec.Component, 0)
	for _, v := range c.s.components {
		if v.Project == project {
			out = append(out, v)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (c *fakeCompStore) Create(ctx context.Context, comp spec.Component) (spec.Component, error) {
	if err := c.s.checkUser(ctx, "create", "component"); err != nil {
		return spec.Component{}, err
	}
	c.s.mu.Lock()
	if err := c.s.failCreate["component"]; err != nil {
		c.s.mu.Unlock()
		return spec.Component{}, err
	}
	k := compKey(comp.Project, comp.Name)
	if _, exists := c.s.components[k]; exists {
		c.s.mu.Unlock()
		return spec.Component{}, fmt.Errorf("%w: component %q already exists", driver.ErrAlreadyExists, comp.Name)
	}
	if comp.CreatedAt.IsZero() {
		comp.CreatedAt = time.Now().UTC()
	}
	c.s.components[k] = comp
	cb := c.s.onCreateComponent
	c.s.mu.Unlock()
	if cb != nil {
		cb(comp)
	}
	return comp, nil
}

func (c *fakeCompStore) Update(ctx context.Context, comp spec.Component) (spec.Component, error) {
	if err := c.s.checkUser(ctx, "update", "component"); err != nil {
		return spec.Component{}, err
	}
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	if err := c.s.failUpdate["component"]; err != nil {
		return spec.Component{}, err
	}
	k := compKey(comp.Project, comp.Name)
	if _, exists := c.s.components[k]; !exists {
		return spec.Component{}, fmt.Errorf("%w: component %q not found", driver.ErrNotFound, comp.Name)
	}
	c.s.components[k] = comp
	return comp, nil
}

func (c *fakeCompStore) UpdateStatus(ctx context.Context, comp spec.Component) (spec.Component, error) {
	return c.Update(ctx, comp)
}

func (c *fakeCompStore) Delete(ctx context.Context, project, name string) error {
	if err := c.s.checkUser(ctx, "delete", "component"); err != nil {
		return err
	}
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	if err := c.s.failDelete["component"]; err != nil {
		return err
	}
	k := compKey(project, name)
	if _, exists := c.s.components[k]; !exists {
		return fmt.Errorf("%w: component %q not found", driver.ErrNotFound, name)
	}
	delete(c.s.components, k)
	return nil
}

func (c *fakeCompStore) Watch(ctx context.Context, _ string) (<-chan driver.WatchEvent[spec.Component], error) {
	ch := make(chan driver.WatchEvent[spec.Component])
	go func() { <-ctx.Done(); close(ch) }()
	return ch, nil
}

// --- Instances ---

type fakeInstStore struct{ s *fakeState }

func (i *fakeInstStore) Get(ctx context.Context, project, env, name string) (spec.Instance, error) {
	if err := i.s.checkUser(ctx, "get", "instance"); err != nil {
		return spec.Instance{}, err
	}
	i.s.mu.Lock()
	defer i.s.mu.Unlock()
	obj, ok := i.s.instances[instKey(project, env, name)]
	if !ok {
		return spec.Instance{}, fmt.Errorf("%w: instance %q not found", driver.ErrNotFound, name)
	}
	return obj, nil
}

func (i *fakeInstStore) List(ctx context.Context, project, env string) ([]spec.Instance, error) {
	if err := i.s.checkUser(ctx, "list", "instance"); err != nil {
		return nil, err
	}
	i.s.mu.Lock()
	defer i.s.mu.Unlock()
	out := make([]spec.Instance, 0)
	for _, v := range i.s.instances {
		if v.Project == project && v.Environment == env {
			out = append(out, v)
		}
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Name < out[b].Name })
	return out, nil
}

func (i *fakeInstStore) Create(ctx context.Context, inst spec.Instance) (spec.Instance, error) {
	if err := i.s.checkUser(ctx, "create", "instance"); err != nil {
		return spec.Instance{}, err
	}
	i.s.mu.Lock()
	defer i.s.mu.Unlock()
	k := instKey(inst.Project, inst.Environment, inst.Name)
	if _, exists := i.s.instances[k]; exists {
		return spec.Instance{}, fmt.Errorf("%w: instance %q already exists", driver.ErrAlreadyExists, inst.Name)
	}
	i.s.instances[k] = inst
	i.broadcastLocked(inst.Project, inst.Environment, driver.WatchAdded, inst)
	return inst, nil
}

func (i *fakeInstStore) Update(ctx context.Context, inst spec.Instance) (spec.Instance, error) {
	if err := i.s.checkUser(ctx, "update", "instance"); err != nil {
		return spec.Instance{}, err
	}
	i.s.mu.Lock()
	defer i.s.mu.Unlock()
	if err := i.s.failUpdate["instance"]; err != nil {
		return spec.Instance{}, err
	}
	k := instKey(inst.Project, inst.Environment, inst.Name)
	if _, exists := i.s.instances[k]; !exists {
		return spec.Instance{}, fmt.Errorf("%w: instance %q not found", driver.ErrNotFound, inst.Name)
	}
	i.s.instances[k] = inst
	i.broadcastLocked(inst.Project, inst.Environment, driver.WatchModified, inst)
	return inst, nil
}

func (i *fakeInstStore) UpdateStatus(ctx context.Context, inst spec.Instance) (spec.Instance, error) {
	return i.Update(ctx, inst)
}

func (i *fakeInstStore) Delete(ctx context.Context, project, env, name string) error {
	if err := i.s.checkUser(ctx, "delete", "instance"); err != nil {
		return err
	}
	i.s.mu.Lock()
	defer i.s.mu.Unlock()
	k := instKey(project, env, name)
	obj, exists := i.s.instances[k]
	if !exists {
		return fmt.Errorf("%w: instance %q not found", driver.ErrNotFound, name)
	}
	delete(i.s.instances, k)
	i.broadcastLocked(project, env, driver.WatchDeleted, obj)
	return nil
}

func (i *fakeInstStore) Watch(ctx context.Context, project, env string) (<-chan driver.WatchEvent[spec.Instance], error) {
	if err := i.s.checkUser(ctx, "watch", "instance"); err != nil {
		return nil, err
	}
	ch := make(chan driver.WatchEvent[spec.Instance], 16)
	ek := envKey(project, env)
	i.s.mu.Lock()
	i.s.instWatchers[ek] = append(i.s.instWatchers[ek], ch)
	i.s.mu.Unlock()
	go func() {
		<-ctx.Done()
		i.s.mu.Lock()
		list := i.s.instWatchers[ek]
		for idx, w := range list {
			if w == ch {
				i.s.instWatchers[ek] = append(list[:idx], list[idx+1:]...)
				break
			}
		}
		i.s.mu.Unlock()
		close(ch)
	}()
	return ch, nil
}

func (i *fakeInstStore) broadcastLocked(project, env string, typ driver.WatchEventType, inst spec.Instance) {
	for _, ch := range i.s.instWatchers[envKey(project, env)] {
		select {
		case ch <- driver.WatchEvent[spec.Instance]{Type: typ, Object: inst}:
		default:
		}
	}
}

// --- Plugins ---

type fakePluginStore struct{ s *fakeState }

func (p *fakePluginStore) Get(_ context.Context, name string) (spec.Plugin, error) {
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	obj, ok := p.s.plugins[name]
	if !ok {
		return spec.Plugin{}, fmt.Errorf("%w: plugin %q not found", driver.ErrNotFound, name)
	}
	return obj, nil
}

func (p *fakePluginStore) List(_ context.Context) ([]spec.Plugin, error) {
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	out := make([]spec.Plugin, 0, len(p.s.plugins))
	for _, v := range p.s.plugins {
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (p *fakePluginStore) Create(ctx context.Context, plugin spec.Plugin) (spec.Plugin, error) {
	if err := p.s.checkUser(ctx, "create", "plugin"); err != nil {
		return spec.Plugin{}, err
	}
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	if _, exists := p.s.plugins[plugin.Name]; exists {
		return spec.Plugin{}, fmt.Errorf("%w: plugin %q already exists", driver.ErrAlreadyExists, plugin.Name)
	}
	if plugin.CreatedAt.IsZero() {
		plugin.CreatedAt = time.Now().UTC()
	}
	p.s.plugins[plugin.Name] = plugin
	p.s.lastUpdatedPlugin[plugin.Name] = plugin
	return plugin, nil
}

func (p *fakePluginStore) Update(ctx context.Context, plugin spec.Plugin) (spec.Plugin, error) {
	if err := p.s.checkUser(ctx, "update", "plugin"); err != nil {
		return spec.Plugin{}, err
	}
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	if _, exists := p.s.plugins[plugin.Name]; !exists {
		return spec.Plugin{}, fmt.Errorf("%w: plugin %q not found", driver.ErrNotFound, plugin.Name)
	}
	p.s.plugins[plugin.Name] = plugin
	p.s.lastUpdatedPlugin[plugin.Name] = plugin
	return plugin, nil
}

func (p *fakePluginStore) UpdateStatus(ctx context.Context, plugin spec.Plugin) (spec.Plugin, error) {
	return p.Update(ctx, plugin)
}

func (p *fakePluginStore) Delete(ctx context.Context, name string) error {
	if err := p.s.checkUser(ctx, "delete", "plugin"); err != nil {
		return err
	}
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	if _, exists := p.s.plugins[name]; !exists {
		return fmt.Errorf("%w: plugin %q not found", driver.ErrNotFound, name)
	}
	delete(p.s.plugins, name)
	return nil
}

func (p *fakePluginStore) Watch(ctx context.Context) (<-chan driver.WatchEvent[spec.Plugin], error) {
	ch := make(chan driver.WatchEvent[spec.Plugin])
	go func() { <-ctx.Done(); close(ch) }()
	return ch, nil
}

// --- Tasks ---

type fakeTaskStore struct{ s *fakeState }

func (t *fakeTaskStore) Get(ctx context.Context, project, env, name string) (spec.Task, error) {
	if err := t.s.checkUser(ctx, "get", "task"); err != nil {
		return spec.Task{}, err
	}
	t.s.mu.Lock()
	defer t.s.mu.Unlock()
	obj, ok := t.s.tasks[instKey(project, env, name)]
	if !ok {
		return spec.Task{}, fmt.Errorf("%w: task %q not found", driver.ErrNotFound, name)
	}
	return obj, nil
}

func (t *fakeTaskStore) List(ctx context.Context, project, env string) ([]spec.Task, error) {
	if err := t.s.checkUser(ctx, "list", "task"); err != nil {
		return nil, err
	}
	t.s.mu.Lock()
	defer t.s.mu.Unlock()
	out := make([]spec.Task, 0)
	for _, v := range t.s.tasks {
		if v.Project == project && v.Environment == env {
			out = append(out, v)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (t *fakeTaskStore) Create(ctx context.Context, task spec.Task) (spec.Task, error) {
	if err := t.s.checkUser(ctx, "create", "task"); err != nil {
		return spec.Task{}, err
	}
	t.s.mu.Lock()
	defer t.s.mu.Unlock()
	k := instKey(task.Project, task.Environment, task.Name)
	if _, exists := t.s.tasks[k]; exists {
		return spec.Task{}, fmt.Errorf("%w: task %q already exists", driver.ErrAlreadyExists, task.Name)
	}
	if task.CreatedAt.IsZero() {
		task.CreatedAt = time.Now().UTC()
	}
	t.s.tasks[k] = task
	return task, nil
}

func (t *fakeTaskStore) UpdateStatus(ctx context.Context, task spec.Task) (spec.Task, error) {
	if err := t.s.checkUser(ctx, "update", "task"); err != nil {
		return spec.Task{}, err
	}
	t.s.mu.Lock()
	defer t.s.mu.Unlock()
	k := instKey(task.Project, task.Environment, task.Name)
	if _, exists := t.s.tasks[k]; !exists {
		return spec.Task{}, fmt.Errorf("%w: task %q not found", driver.ErrNotFound, task.Name)
	}
	t.s.tasks[k] = task
	return task, nil
}

func (t *fakeTaskStore) Delete(ctx context.Context, project, env, name string) error {
	if err := t.s.checkUser(ctx, "delete", "task"); err != nil {
		return err
	}
	t.s.mu.Lock()
	defer t.s.mu.Unlock()
	k := instKey(project, env, name)
	if _, exists := t.s.tasks[k]; !exists {
		return fmt.Errorf("%w: task %q not found", driver.ErrNotFound, name)
	}
	delete(t.s.tasks, k)
	return nil
}

func (t *fakeTaskStore) Watch(ctx context.Context, _, _ string) (<-chan driver.WatchEvent[spec.Task], error) {
	ch := make(chan driver.WatchEvent[spec.Task])
	go func() { <-ctx.Done(); close(ch) }()
	return ch, nil
}

// --- Changesets ---

type fakeChangesetStore struct{ s *fakeState }

func cloneChangeset(cs spec.Changeset) spec.Changeset {
	out := cs
	if cs.Changes != nil {
		out.Changes = make([]spec.StagedChange, len(cs.Changes))
		for i, ch := range cs.Changes {
			if ch.Patch != nil {
				ch.Patch = append(json.RawMessage(nil), ch.Patch...)
			}
			out.Changes[i] = ch
		}
	}
	return out
}

func cloneStagedSecrets(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	maps.Copy(out, in)
	return out
}

func (c *fakeChangesetStore) Get(ctx context.Context, project, env string) (spec.Changeset, error) {
	if err := c.s.checkUser(ctx, "get", "changeset"); err != nil {
		return spec.Changeset{}, err
	}
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	obj, ok := c.s.changesets[envKey(project, env)]
	if !ok {
		return spec.Changeset{}, fmt.Errorf("%w: changeset not found", driver.ErrNotFound)
	}
	return cloneChangeset(obj), nil
}

func (c *fakeChangesetStore) Upsert(
	ctx context.Context,
	cs spec.Changeset,
	stagedSecrets map[string]string,
) (spec.Changeset, error) {
	ek := envKey(cs.Project, cs.Environment)
	c.s.mu.Lock()
	cb := c.s.onBeforeChangesetUpsert
	_, existed := c.s.changesets[ek]
	c.s.mu.Unlock()
	if cb != nil {
		cb(cs)
	}

	op := "create"
	if existed {
		op = "update"
	}
	if err := c.s.checkUser(ctx, op, "changeset"); err != nil {
		return spec.Changeset{}, err
	}

	c.s.mu.Lock()
	defer c.s.mu.Unlock()

	existing, exists := c.s.changesets[ek]
	if exists {
		if err := c.s.failUpdate["changeset"]; err != nil {
			return spec.Changeset{}, err
		}
		if cs.ResourceVersion != "" && existing.ResourceVersion != cs.ResourceVersion {
			return spec.Changeset{}, fmt.Errorf("%w: changeset resourceVersion mismatch", driver.ErrConflict)
		}
		cs.CreatedAt = existing.CreatedAt
	} else {
		if err := c.s.failCreate["changeset"]; err != nil {
			return spec.Changeset{}, err
		}
		if cs.ResourceVersion != "" {
			return spec.Changeset{}, fmt.Errorf("%w: changeset no longer exists", driver.ErrConflict)
		}
		if cs.CreatedAt.IsZero() {
			cs.CreatedAt = time.Now().UTC()
		}
	}

	c.s.changesetRV++
	cs.Name = spec.PendingChangesetName
	cs.ResourceVersion = strconv.FormatInt(c.s.changesetRV, 10)
	if cs.UpdatedAt.IsZero() {
		cs.UpdatedAt = time.Now().UTC()
	}

	stored := cloneChangeset(cs)
	c.s.changesets[ek] = stored

	if stagedSecrets != nil {
		if len(stagedSecrets) == 0 {
			delete(c.s.changesetSecrets, ek)
		} else {
			c.s.changesetSecrets[ek] = cloneStagedSecrets(stagedSecrets)
		}
	}

	evType := driver.WatchAdded
	if exists {
		evType = driver.WatchModified
	}
	c.broadcastLocked(cs.Project, cs.Environment, evType, cloneChangeset(stored))
	return cloneChangeset(stored), nil
}

func (c *fakeChangesetStore) GetStagedSecrets(ctx context.Context, project, env string) (map[string]string, error) {
	if err := c.s.checkUser(ctx, "get", "changeset-secret"); err != nil {
		return nil, err
	}
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	secMap, ok := c.s.changesetSecrets[envKey(project, env)]
	if !ok {
		return map[string]string{}, nil
	}
	return cloneStagedSecrets(secMap), nil
}

func (c *fakeChangesetStore) Delete(ctx context.Context, project, env string) error {
	if err := c.s.checkUser(ctx, "delete", "changeset"); err != nil {
		return err
	}
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	if err := c.s.failDelete["changeset"]; err != nil {
		return err
	}
	ek := envKey(project, env)
	delete(c.s.changesetSecrets, ek)
	obj, exists := c.s.changesets[ek]
	if !exists {
		return fmt.Errorf("%w: changeset not found", driver.ErrNotFound)
	}
	delete(c.s.changesets, ek)
	c.broadcastLocked(project, env, driver.WatchDeleted, cloneChangeset(obj))
	return nil
}

func (c *fakeChangesetStore) Watch(ctx context.Context, project, env string) (<-chan driver.WatchEvent[spec.Changeset], error) {
	if err := c.s.checkUser(ctx, "watch", "changeset"); err != nil {
		return nil, err
	}
	ch := make(chan driver.WatchEvent[spec.Changeset], 16)
	ek := envKey(project, env)
	c.s.mu.Lock()
	c.s.changesetWatchers[ek] = append(c.s.changesetWatchers[ek], ch)
	c.s.mu.Unlock()
	go func() {
		<-ctx.Done()
		c.s.mu.Lock()
		list := c.s.changesetWatchers[ek]
		for idx, w := range list {
			if w == ch {
				c.s.changesetWatchers[ek] = append(list[:idx], list[idx+1:]...)
				break
			}
		}
		c.s.mu.Unlock()
		close(ch)
	}()
	return ch, nil
}

func (c *fakeChangesetStore) broadcastLocked(project, env string, typ driver.WatchEventType, cs spec.Changeset) {
	for _, ch := range c.s.changesetWatchers[envKey(project, env)] {
		select {
		case ch <- driver.WatchEvent[spec.Changeset]{Type: typ, Object: cs}:
		default:
		}
	}
}

// --- Secrets ---

type fakeSecretStore struct{ s *fakeState }
type fakeSystemSecretStore struct{ s *fakeState }

var (
	_ driver.SecretStore       = (*fakeSecretStore)(nil)
	_ driver.SealedSecretStore = (*fakeSecretStore)(nil)
	_ driver.SystemSecretStore = (*fakeSystemSecretStore)(nil)
)

func secretBucketID(scope driver.SecretScope) string {
	return scope.EffectiveStore() + ":" + scope.Path()
}

func (sec *fakeSecretStore) Capabilities(_ context.Context, scope driver.SecretScope) (driver.SecretStoreCapabilities, error) {
	if err := scope.Validate(); err != nil {
		return driver.SecretStoreCapabilities{}, err
	}
	return driver.SecretStoreCapabilities{Writable: true, ClientSealing: true}, nil
}

func (sec *fakeSecretStore) GetPublicKey(_ context.Context, scope driver.SecretScope) (spec.SealingKey, error) {
	if scope.Level != "" {
		if err := scope.Validate(); err != nil {
			return spec.SealingKey{}, err
		}
	}
	pub := sec.s.sealingKey.PublicKey()
	return spec.SealingKey{
		KeyID:     pub.KeyID,
		Algorithm: pub.Algorithm,
		PublicKey: pub.EncodeBase64(),
	}, nil
}

func (sec *fakeSecretStore) ListKeys(ctx context.Context, scope driver.SecretScope) ([]spec.SecretKeyMeta, error) {
	if err := scope.Validate(); err != nil {
		return nil, err
	}
	if err := sec.s.checkUser(ctx, "list", "secret"); err != nil {
		return nil, err
	}
	sec.s.mu.Lock()
	defer sec.s.mu.Unlock()
	bucket := sec.s.sealedBuckets[secretBucketID(scope)]
	meta := sec.s.sealedMeta[secretBucketID(scope)]
	out := make([]spec.SecretKeyMeta, 0, len(bucket))
	for k := range bucket {
		out = append(out, spec.SecretKeyMeta{Key: k, UpdatedAt: meta[k]})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out, nil
}

func (sec *fakeSecretStore) SetSealedKeys(ctx context.Context, scope driver.SecretScope, sealed map[string]string) error {
	if err := scope.Validate(); err != nil {
		return err
	}
	if err := sec.s.checkUser(ctx, "update", "secret"); err != nil {
		return err
	}
	sec.s.mu.Lock()
	defer sec.s.mu.Unlock()
	if err := sec.s.failUpdate["secret"]; err != nil {
		return err
	}
	id := secretBucketID(scope)
	if sec.s.sealedBuckets[id] == nil {
		sec.s.sealedBuckets[id] = map[string]string{}
		sec.s.sealedMeta[id] = map[string]time.Time{}
	}
	now := time.Now().UTC()
	for k, ct := range sealed {
		if _, err := seal.ParseEnvelope(ct); err != nil {
			return fmt.Errorf("%w: %v", driver.ErrInvalid, err)
		}
		sec.s.sealedBuckets[id][k] = ct
		sec.s.sealedMeta[id][k] = now
	}
	return nil
}

func (sec *fakeSecretStore) SetKeys(ctx context.Context, scope driver.SecretScope, values map[string]string) error {
	if err := scope.Validate(); err != nil {
		return err
	}
	sealed := make(map[string]string, len(values))
	for k, v := range values {
		ct, err := seal.Seal(sec.s.sealingKey.PublicKey(), scope.AAD(k), []byte(v))
		if err != nil {
			return err
		}
		sealed[k] = ct
	}
	return sec.SetSealedKeys(ctx, scope, sealed)
}

func (sec *fakeSecretStore) DeleteKeys(ctx context.Context, scope driver.SecretScope, keys []string) error {
	if err := scope.Validate(); err != nil {
		return err
	}
	if err := sec.s.checkUser(ctx, "delete", "secret"); err != nil {
		return err
	}
	sec.s.mu.Lock()
	defer sec.s.mu.Unlock()
	if err := sec.s.failDelete["secret"]; err != nil {
		return err
	}
	id := secretBucketID(scope)
	for _, k := range keys {
		delete(sec.s.sealedBuckets[id], k)
		delete(sec.s.sealedMeta[id], k)
	}
	return nil
}

func (sec *fakeSystemSecretStore) GetComponentOutputs(_ context.Context, project, env, component string) (map[string][]byte, error) {
	sec.s.mu.Lock()
	defer sec.s.mu.Unlock()
	if sec.s.outputsErr != nil {
		return nil, sec.s.outputsErr
	}
	data := sec.s.componentOutputs[instKey(project, env, component)]
	if len(data) == 0 {
		return nil, nil
	}
	out := make(map[string][]byte, len(data))
	for k, v := range data {
		out[k] = slices.Clone(v)
	}
	return out, nil
}

func (sec *fakeSystemSecretStore) GetPluginToken(_ context.Context, plugin string) (string, error) {
	sec.s.mu.Lock()
	defer sec.s.mu.Unlock()
	tok, ok := sec.s.pluginTokens[plugin]
	if !ok {
		return "", fmt.Errorf("%w: plugin token %q not found", driver.ErrNotFound, plugin)
	}
	return tok, nil
}

func (sec *fakeSystemSecretStore) GetWebhookSecret(_ context.Context, project string, ref spec.SecretKeyRef) ([]byte, error) {
	sec.s.mu.Lock()
	defer sec.s.mu.Unlock()
	obj, ok := sec.s.secrets[instKey(project, "", ref.Name)]
	if !ok {
		return nil, driver.ErrNotFound
	}
	val, ok := obj.Data[ref.Key]
	if !ok || len(val) == 0 {
		return nil, driver.ErrNotFound
	}
	return slices.Clone(val), nil
}

func (sec *fakeSystemSecretStore) LoadOrCreateSystemSecret(_ context.Context, name string, generate func() (map[string][]byte, error)) (map[string][]byte, error) {
	sec.s.mu.Lock()
	defer sec.s.mu.Unlock()
	if data, ok := sec.s.systemSecrets[name]; ok {
		return maps.Clone(data), nil
	}
	data, err := generate()
	if err != nil {
		return nil, err
	}
	sec.s.systemSecrets[name] = maps.Clone(data)
	return maps.Clone(data), nil
}

// --- Registries ---

type fakeRegistryStore struct{ s *fakeState }

func buildDockerConfigJSON(server, username, password string) []byte {
	cfg := map[string]any{
		"auths": map[string]any{
			server: map[string]any{
				"username": username,
				"password": password,
				"auth":     base64.StdEncoding.EncodeToString([]byte(username + ":" + password)),
			},
		},
	}
	b, _ := json.Marshal(cfg)
	return b
}

func (r *fakeRegistryStore) GetCluster(ctx context.Context, name string) (spec.Registry, error) {
	if err := r.s.checkUser(ctx, "get", "registry"); err != nil {
		return spec.Registry{}, err
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	reg, ok := r.s.clusterRegistries[name]
	if !ok {
		return spec.Registry{}, fmt.Errorf("%w: registry %q not found", driver.ErrNotFound, name)
	}
	return reg, nil
}

func (r *fakeRegistryStore) ListCluster(ctx context.Context) ([]spec.Registry, error) {
	if err := r.s.checkUser(ctx, "list", "registry"); err != nil {
		return nil, err
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	out := make([]spec.Registry, 0, len(r.s.clusterRegistries))
	for _, v := range r.s.clusterRegistries {
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (r *fakeRegistryStore) UpsertCluster(ctx context.Context, reg spec.Registry) (spec.Registry, error) {
	r.s.mu.Lock()
	_, exists := r.s.clusterRegistries[reg.Name]
	r.s.mu.Unlock()
	op := "create"
	if exists {
		op = "update"
	}
	if err := r.s.checkUser(ctx, op, "registry"); err != nil {
		return spec.Registry{}, err
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	reg.Scope = spec.RegistryScopeCluster
	if len(reg.DockerConfigJSON) == 0 && reg.Server != "" {
		reg.DockerConfigJSON = buildDockerConfigJSON(reg.Server, reg.Username, reg.Password)
	}
	reg.Password = ""
	if reg.CreatedAt.IsZero() {
		reg.CreatedAt = time.Now().UTC()
	}
	r.s.clusterRegistries[reg.Name] = reg
	return reg, nil
}

func (r *fakeRegistryStore) DeleteCluster(ctx context.Context, name string) error {
	if err := r.s.checkUser(ctx, "delete", "registry"); err != nil {
		return err
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	if _, ok := r.s.clusterRegistries[name]; !ok {
		return fmt.Errorf("%w: registry %q not found", driver.ErrNotFound, name)
	}
	delete(r.s.clusterRegistries, name)
	return nil
}

func (r *fakeRegistryStore) GetProject(ctx context.Context, project, name string) (spec.Registry, error) {
	if err := r.s.checkUser(ctx, "get", "registry"); err != nil {
		return spec.Registry{}, err
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	reg, ok := r.s.projectRegistries[compKey(project, name)]
	if !ok {
		return spec.Registry{}, fmt.Errorf("%w: registry %q not found", driver.ErrNotFound, name)
	}
	return reg, nil
}

func (r *fakeRegistryStore) ListProject(ctx context.Context, project string) ([]spec.Registry, error) {
	if err := r.s.checkUser(ctx, "list", "registry"); err != nil {
		return nil, err
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	out := make([]spec.Registry, 0)
	for _, v := range r.s.projectRegistries {
		if v.Project == project {
			out = append(out, v)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (r *fakeRegistryStore) UpsertProject(ctx context.Context, project string, reg spec.Registry) (spec.Registry, error) {
	k := compKey(project, reg.Name)
	r.s.mu.Lock()
	_, exists := r.s.projectRegistries[k]
	r.s.mu.Unlock()
	op := "create"
	if exists {
		op = "update"
	}
	if err := r.s.checkUser(ctx, op, "registry"); err != nil {
		return spec.Registry{}, err
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	reg.Scope = spec.RegistryScopeProject
	reg.Project = project
	if len(reg.DockerConfigJSON) == 0 && reg.Server != "" {
		reg.DockerConfigJSON = buildDockerConfigJSON(reg.Server, reg.Username, reg.Password)
	}
	reg.Password = ""
	if reg.CreatedAt.IsZero() {
		reg.CreatedAt = time.Now().UTC()
	}
	r.s.projectRegistries[k] = reg
	return reg, nil
}

func (r *fakeRegistryStore) DeleteProject(ctx context.Context, project, name string) error {
	if err := r.s.checkUser(ctx, "delete", "registry"); err != nil {
		return err
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	k := compKey(project, name)
	if _, ok := r.s.projectRegistries[k]; !ok {
		return fmt.Errorf("%w: registry %q not found", driver.ErrNotFound, name)
	}
	delete(r.s.projectRegistries, k)
	return nil
}

// --- Authorizer ---

type fakeAuthorizer struct {
	mu                  sync.Mutex
	state               *fakeState
	policy              testPolicy
	rec                 *opRecorder
	bindings            []spec.RoleBinding
	nonMoonrakeBindings []spec.RoleBinding
	forbiddenEnvScopes  map[string]bool
	onCan               func(ctx context.Context, perm driver.Permission)
}

var _ driver.Authorizer = (*fakeAuthorizer)(nil)

func (a *fakeAuthorizer) Can(ctx context.Context, perm driver.Permission) (bool, error) {
	if a.onCan != nil {
		a.onCan(ctx, perm)
	}
	id, ok := spec.IdentityFromContext(ctx)
	if !ok {
		return false, driver.ErrUnauthorized
	}
	return a.policy.allows(id, perm), nil
}

func (a *fakeAuthorizer) CanBatch(ctx context.Context, perms []driver.Permission) ([]bool, error) {
	out := make([]bool, len(perms))
	for i, p := range perms {
		ok, err := a.Can(ctx, p)
		if err != nil {
			return nil, err
		}
		out[i] = ok
	}
	return out, nil
}

func (a *fakeAuthorizer) ListBindings(ctx context.Context, scope driver.Scope) ([]spec.RoleBinding, error) {
	if err := a.state.checkUser(ctx, "list", "bindings"); err != nil {
		return nil, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()

	if scope.Level == driver.ScopeEnvironment && a.forbiddenEnvScopes[envKey(scope.Project, scope.Environment)] {
		return nil, fmt.Errorf("%w: forbidden to list bindings in %s/%s", driver.ErrForbidden, scope.Project, scope.Environment)
	}

	out := make([]spec.RoleBinding, 0)
	for _, b := range a.bindings {
		switch scope.Level {
		case driver.ScopeCluster:
			if b.Scope == "cluster" {
				out = append(out, b)
			}
		case driver.ScopeProject:
			if b.Scope == "project" && b.Project == scope.Project {
				out = append(out, b)
			}
		case driver.ScopeEnvironment:
			if b.Scope == "environment" && b.Project == scope.Project && b.Environment == scope.Environment {
				out = append(out, b)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (a *fakeAuthorizer) CreateBinding(ctx context.Context, scope driver.Scope, binding spec.RoleBinding) (spec.RoleBinding, error) {
	if err := a.state.checkUser(ctx, "create", "bindings"); err != nil {
		return spec.RoleBinding{}, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()

	binding.Scope = string(scope.Level)
	binding.Project = scope.Project
	binding.Environment = scope.Environment
	if binding.Name == "" {
		if binding.Action != nil {
			binding.Name = fmt.Sprintf("moonrake-action-%s-%s-%d", binding.Action.Plugin, binding.Action.Action, len(a.bindings)+1)
		} else {
			binding.Name = fmt.Sprintf("%s-%d", binding.RoleName, len(a.bindings)+1)
		}
	}
	if binding.Action != nil {
		binding.RoleKind = "Role"
		if binding.RoleName == "" {
			binding.RoleName = binding.Name
		}
	} else if binding.RoleKind == "" {
		binding.RoleKind = "ClusterRole"
	}

	for _, existing := range a.bindings {
		if existing.Scope == binding.Scope && existing.Project == binding.Project &&
			existing.Environment == binding.Environment && existing.Name == binding.Name {
			return spec.RoleBinding{}, fmt.Errorf("%w: binding %q already exists", driver.ErrAlreadyExists, binding.Name)
		}
	}
	for _, existing := range a.nonMoonrakeBindings {
		if existing.Scope == binding.Scope && existing.Project == binding.Project &&
			existing.Environment == binding.Environment && existing.Name == binding.Name {
			return spec.RoleBinding{}, fmt.Errorf("%w: binding %q already exists", driver.ErrAlreadyExists, binding.Name)
		}
	}
	a.bindings = append(a.bindings, binding)
	return binding, nil
}

func (a *fakeAuthorizer) DeleteBinding(ctx context.Context, scope driver.Scope, name string) error {
	if err := a.state.checkUser(ctx, "delete", "bindings"); err != nil {
		return err
	}
	a.mu.Lock()
	defer a.mu.Unlock()

	for _, nm := range a.nonMoonrakeBindings {
		if matchesBindingScope(nm, scope) && nm.Name == name {
			return fmt.Errorf("%w: binding %q is not managed by Moonrake", driver.ErrInvalid, name)
		}
	}
	for i, b := range a.bindings {
		if matchesBindingScope(b, scope) && b.Name == name {
			if b.Propagated {
				return fmt.Errorf("%w: Inherited bindings must be removed from the project", driver.ErrInvalid)
			}
			a.bindings = append(a.bindings[:i], a.bindings[i+1:]...)
			return nil
		}
	}
	return fmt.Errorf("%w: binding %q not found", driver.ErrNotFound, name)
}

func matchesBindingScope(b spec.RoleBinding, scope driver.Scope) bool {
	switch scope.Level {
	case driver.ScopeCluster:
		return b.Scope == "cluster"
	case driver.ScopeProject:
		return b.Scope == "project" && b.Project == scope.Project
	case driver.ScopeEnvironment:
		return b.Scope == "environment" && b.Project == scope.Project && b.Environment == scope.Environment
	default:
		return false
	}
}

// --- Runtime + RuntimeSettings ---

type fakeRuntime struct {
	mu sync.Mutex

	rec *opRecorder

	logLines    []spec.LogLine
	events      []spec.Event
	eventStream []spec.Event
	logsErr     error
	eventsErr   error

	authSettings  spec.RuntimeAuthSettings
	testResult    spec.RuntimeAuthTestResult
	testErr       error
	updateErr     error
	authWrites    int
	lastTestToken string
	onTestAuth    func(ctx context.Context, opts spec.RuntimeAuthTestOptions) (spec.RuntimeAuthTestResult, error)
	onUpdateAuth  func(ctx context.Context, cfg spec.RuntimeAuthSettings) error
}

var (
	_ driver.Runtime         = (*fakeRuntime)(nil)
	_ driver.RuntimeSettings = (*fakeRuntime)(nil)
)

func newFakeRuntime(rec *opRecorder) *fakeRuntime {
	return &fakeRuntime{
		rec: rec,
		authSettings: spec.RuntimeAuthSettings{
			Mode:                   "impersonation",
			ImpersonationAvailable: true,
		},
	}
}

func (r *fakeRuntime) Name() string { return "fake" }

func (r *fakeRuntime) ServiceHost(target driver.Target) string {
	return fmt.Sprintf("%s.%s-%s.svc.cluster.local", target.Component, target.Project, target.Environment)
}

func (r *fakeRuntime) TailLogs(ctx context.Context, _ driver.Target, _ spec.LogOptions) ([]spec.LogLine, error) {
	if id, ok := spec.IdentityFromContext(ctx); ok {
		r.rec.add(id, "list", "logs")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.logsErr != nil {
		return nil, r.logsErr
	}
	return slices.Clone(r.logLines), nil
}

func (r *fakeRuntime) StreamLogs(ctx context.Context, _ driver.Target, _ spec.LogOptions) (<-chan spec.LogLine, error) {
	ch := make(chan spec.LogLine)
	go func() { <-ctx.Done(); close(ch) }()
	return ch, nil
}

func (r *fakeRuntime) ListEvents(ctx context.Context, _ driver.Target) ([]spec.Event, error) {
	if id, ok := spec.IdentityFromContext(ctx); ok {
		r.rec.add(id, "list", "events")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.eventsErr != nil {
		return nil, r.eventsErr
	}
	return slices.Clone(r.events), nil
}

func (r *fakeRuntime) StreamEvents(ctx context.Context, _ driver.Target) (<-chan spec.Event, error) {
	if id, ok := spec.IdentityFromContext(ctx); ok {
		r.rec.add(id, "watch", "events")
	}
	r.mu.Lock()
	if r.eventsErr != nil {
		err := r.eventsErr
		r.mu.Unlock()
		return nil, err
	}
	stream := slices.Clone(r.eventStream)
	r.mu.Unlock()

	ch := make(chan spec.Event, len(stream)+1)
	go func() {
		defer close(ch)
		for _, ev := range stream {
			select {
			case ch <- ev:
			case <-ctx.Done():
				return
			}
		}
		<-ctx.Done()
	}()
	return ch, nil
}

func (r *fakeRuntime) GetAuthSettings(_ context.Context) (spec.RuntimeAuthSettings, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.authSettings, nil
}

func (r *fakeRuntime) SecretStoreProviders(_ context.Context) []spec.SecretStoreProviderSummary {
	return []spec.SecretStoreProviderSummary{
		{
			ID:            "kubernetes",
			DisplayName:   "Kubernetes Vault",
			Delivery:      "k8s-secret",
			Writable:      true,
			ClientSealing: true,
			Available:     true,
		},
		{
			ID:                "vault",
			DisplayName:       "HashiCorp Vault",
			Delivery:          "csi",
			Writable:          false,
			ClientSealing:     false,
			Available:         false,
			UnavailableReason: "Not installed on this runtime",
		},
	}
}

type fakeSecretStoreConfigStore struct{ s *fakeState }

func (f *fakeSecretStoreConfigStore) Get(_ context.Context, name string) (spec.SecretStore, error) {
	f.s.mu.Lock()
	defer f.s.mu.Unlock()
	obj, ok := f.s.secretStores[name]
	if !ok {
		return spec.SecretStore{}, fmt.Errorf("%w: secret store %q not found", driver.ErrNotFound, name)
	}
	return obj, nil
}

func (f *fakeSecretStoreConfigStore) List(_ context.Context) ([]spec.SecretStore, error) {
	f.s.mu.Lock()
	defer f.s.mu.Unlock()
	out := make([]spec.SecretStore, 0, len(f.s.secretStores))
	for _, v := range f.s.secretStores {
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (f *fakeSecretStoreConfigStore) Create(ctx context.Context, st spec.SecretStore) (spec.SecretStore, error) {
	if err := f.s.checkUser(ctx, "create", "secretstore"); err != nil {
		return spec.SecretStore{}, err
	}
	f.s.mu.Lock()
	defer f.s.mu.Unlock()
	if _, exists := f.s.secretStores[st.Name]; exists {
		return spec.SecretStore{}, fmt.Errorf("%w: secret store %q already exists", driver.ErrAlreadyExists, st.Name)
	}
	if st.CreatedAt.IsZero() {
		st.CreatedAt = time.Now().UTC()
	}
	st.ResourceVersion = "1"
	f.s.secretStores[st.Name] = st
	return st, nil
}

func (f *fakeSecretStoreConfigStore) Update(ctx context.Context, st spec.SecretStore) (spec.SecretStore, error) {
	if err := f.s.checkUser(ctx, "update", "secretstore"); err != nil {
		return spec.SecretStore{}, err
	}
	f.s.mu.Lock()
	defer f.s.mu.Unlock()
	if _, ok := f.s.secretStores[st.Name]; !ok {
		return spec.SecretStore{}, fmt.Errorf("%w: secret store %q not found", driver.ErrNotFound, st.Name)
	}
	f.s.secretStores[st.Name] = st
	return st, nil
}

func (f *fakeSecretStoreConfigStore) UpdateStatus(ctx context.Context, st spec.SecretStore) (spec.SecretStore, error) {
	return f.Update(ctx, st)
}

func (f *fakeSecretStoreConfigStore) Delete(ctx context.Context, name string) error {
	if err := f.s.checkUser(ctx, "delete", "secretstore"); err != nil {
		return err
	}
	f.s.mu.Lock()
	defer f.s.mu.Unlock()
	if _, ok := f.s.secretStores[name]; !ok {
		return fmt.Errorf("%w: secret store %q not found", driver.ErrNotFound, name)
	}
	delete(f.s.secretStores, name)
	return nil
}

func (f *fakeSecretStoreConfigStore) Watch(ctx context.Context) (<-chan driver.WatchEvent[spec.SecretStore], error) {
	ch := make(chan driver.WatchEvent[spec.SecretStore])
	go func() {
		<-ctx.Done()
		close(ch)
	}()
	return ch, nil
}

func (r *fakeRuntime) TestAuthSettings(ctx context.Context, opts spec.RuntimeAuthTestOptions) (spec.RuntimeAuthTestResult, error) {
	tok, _ := spec.BearerTokenFromContext(ctx)
	r.mu.Lock()
	r.lastTestToken = tok
	fn := r.onTestAuth
	res := r.testResult
	err := r.testErr
	r.mu.Unlock()
	if fn != nil {
		return fn(ctx, opts)
	}
	return res, err
}

func (r *fakeRuntime) UpdateAuthSettings(ctx context.Context, cfg spec.RuntimeAuthSettings) error {
	if id, ok := spec.IdentityFromContext(ctx); ok {
		r.rec.add(id, "update", "settings")
	}
	r.mu.Lock()
	fn := r.onUpdateAuth
	r.mu.Unlock()
	if fn != nil {
		return fn(ctx, cfg)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.updateErr != nil {
		return r.updateErr
	}
	r.authWrites++
	r.authSettings.Mode = cfg.Mode
	return nil
}

// bareFakeRuntime implements only driver.Runtime (not driver.RuntimeSettings).
type bareFakeRuntime struct {
	rt *fakeRuntime
}

func (b bareFakeRuntime) Name() string                       { return b.rt.Name() }
func (b bareFakeRuntime) ServiceHost(t driver.Target) string { return b.rt.ServiceHost(t) }
func (b bareFakeRuntime) TailLogs(ctx context.Context, target driver.Target, opts spec.LogOptions) ([]spec.LogLine, error) {
	return b.rt.TailLogs(ctx, target, opts)
}
func (b bareFakeRuntime) StreamLogs(ctx context.Context, target driver.Target, opts spec.LogOptions) (<-chan spec.LogLine, error) {
	return b.rt.StreamLogs(ctx, target, opts)
}
func (b bareFakeRuntime) ListEvents(ctx context.Context, target driver.Target) ([]spec.Event, error) {
	return b.rt.ListEvents(ctx, target)
}
func (b bareFakeRuntime) StreamEvents(ctx context.Context, target driver.Target) (<-chan spec.Event, error) {
	return b.rt.StreamEvents(ctx, target)
}

var _ driver.Runtime = bareFakeRuntime{}

var errSimulatedInternal = errors.New("simulated internal error")
