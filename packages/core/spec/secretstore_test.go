package spec

import "testing"

func TestSecretStoreAccessMatching(t *testing.T) {
	t.Parallel()

	empty := SecretStoreAccess{}
	if !empty.IsEmpty() {
		t.Fatal("empty access should report IsEmpty() == true")
	}
	if empty.MatchesProject("billing", map[string]string{"team": "payments"}) {
		t.Fatal("empty access must fail closed and match no projects")
	}
	if empty.MatchesEnvironment("billing", map[string]string{"team": "payments"}, map[string]string{"tier": "prod"}) {
		t.Fatal("empty access must fail closed and match no environments")
	}

	all := SecretStoreAccess{AllProjects: true}
	if !all.MatchesProject("anything", nil) {
		t.Fatal("allProjects should match any non-empty project")
	}
	if all.MatchesProject("", nil) {
		t.Fatal("empty project name must never match")
	}
	if !all.MatchesEnvironment("anything", nil, nil) {
		t.Fatal("allProjects without env selector should match any env")
	}

	allProdOnly := SecretStoreAccess{
		AllProjects:         true,
		EnvironmentSelector: map[string]string{"tier": "production"},
	}
	if !allProdOnly.MatchesEnvironment("web", nil, map[string]string{"tier": "production", "region": "eu"}) {
		t.Fatal("should match env with tier=production")
	}
	if allProdOnly.MatchesEnvironment("web", nil, map[string]string{"tier": "staging"}) {
		t.Fatal("should not match env with tier=staging")
	}

	byLabels := SecretStoreAccess{
		Projects:        []string{"pinned-app"},
		ProjectSelector: map[string]string{"team": "payments", "pci": "true"},
	}
	if !byLabels.MatchesProject("pinned-app", nil) {
		t.Fatal("explicit project list should match")
	}
	if !byLabels.MatchesProject("checkout", map[string]string{"team": "payments", "pci": "true", "extra": "1"}) {
		t.Fatal("matching all projectSelector labels should match")
	}
	if byLabels.MatchesProject("checkout", map[string]string{"team": "payments"}) {
		t.Fatal("partial projectSelector labels must not match")
	}
	if byLabels.MatchesProject("other", nil) {
		t.Fatal("unlisted project without matching labels must not match")
	}
}

func TestSecretStoreSpecIsWritable(t *testing.T) {
	t.Parallel()

	if !(SecretStoreSpec{Provider: "kubernetes"}).IsWritable() {
		t.Fatal("kubernetes provider should default to writable=true")
	}
	if (SecretStoreSpec{Provider: "vault"}).IsWritable() {
		t.Fatal("external provider should default to writable=false when nil")
	}
	f := false
	if (SecretStoreSpec{Provider: "kubernetes", Writable: &f}).IsWritable() {
		t.Fatal("explicit writable=false should be respected")
	}
	tr := true
	if !(SecretStoreSpec{Provider: "vault", Writable: &tr}).IsWritable() {
		t.Fatal("explicit writable=true should be respected")
	}
}
