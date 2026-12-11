package authz_test

import (
	"context"
	"errors"
	"testing"
	"time"

	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/apimachinery/pkg/runtime"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz/authztest"
)

var alice = authz.Identity{User: "oidc:alice", Groups: []string{"oidc:dev", authz.GroupAuthenticated}}

func TestSARSendsTheQuestion(t *testing.T) {
	cs := k8sfake.NewClientset()
	var got authorizationv1.SubjectAccessReviewSpec
	cs.PrependReactor("create", "subjectaccessreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
		review := action.(k8stesting.CreateAction).GetObject().(*authorizationv1.SubjectAccessReview)
		got = review.Spec
		out := review.DeepCopy()
		out.Status.Allowed = true
		return true, out, nil
	})

	check := authz.Check{Verb: "update", Group: "moonrake.io", Resource: "serviceinstances", Subresource: "deploy", Namespace: "shop-production", Name: "web"}
	ok, err := authz.NewSAR(cs, 0).Allowed(context.Background(), alice, check)
	if err != nil || !ok {
		t.Fatalf("allowed = %v, %v", ok, err)
	}
	attrs := got.ResourceAttributes
	if got.User != "oidc:alice" || len(got.Groups) != 2 || attrs.Verb != "update" || attrs.Group != "moonrake.io" ||
		attrs.Resource != "serviceinstances" || attrs.Subresource != "deploy" || attrs.Namespace != "shop-production" || attrs.Name != "web" {
		t.Fatalf("review spec = %+v %+v", got, attrs)
	}
}

func TestSARCachesPerIdentity(t *testing.T) {
	cs := k8sfake.NewClientset()
	calls := authztest.Install(cs, authztest.Policy{{Subject: "oidc:dev", Verb: "get", Resource: "pods", Namespace: authztest.Any}})
	a := authz.NewSAR(cs, time.Minute)
	check := authz.Check{Verb: "get", Resource: "pods", Namespace: "x"}

	for range 3 {
		if ok, _ := a.Allowed(context.Background(), alice, check); !ok {
			t.Fatal("alice denied")
		}
	}
	if calls.Count() != 1 {
		t.Fatalf("reviews = %d, want 1 (cached)", calls.Count())
	}

	bob := authz.Identity{User: "oidc:alice", Groups: []string{authz.GroupAuthenticated}}
	if ok, _ := a.Allowed(context.Background(), bob, check); ok {
		t.Fatal("same user without the group was allowed from cache")
	}
	if calls.Count() != 2 {
		t.Fatalf("reviews = %d, want 2", calls.Count())
	}
}

func TestSARErrorDenies(t *testing.T) {
	cs := k8sfake.NewClientset()
	cs.PrependReactor("create", "subjectaccessreviews", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("api server down")
	})
	ok, err := authz.NewSAR(cs, time.Minute).Allowed(context.Background(), alice, authz.Check{Verb: "get", Resource: "pods"})
	if ok || err == nil {
		t.Fatalf("allowed = %v, err = %v; want denied with error", ok, err)
	}
}
