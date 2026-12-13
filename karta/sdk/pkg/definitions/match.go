// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package definitions

import (
	"errors"
	"slices"
	"strings"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/version"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
)

// Match finds the definitions whose Kind a token names, without discovery, so a
// type whose CRD is absent still resolves.
func (r *Resolver) Match(token string) []Definition {
	qualified, groupKind := schema.ParseKindArg(token)

	matches := r.ByRootKind(groupKind.Kind)
	if groupKind.Group == "" {
		return matches
	}

	narrowed := make([]Definition, 0, len(matches))
	for _, match := range matches {
		switch gvk := catalog.RootKey(match.Karta); {
		case qualified != nil && strings.EqualFold(gvk.Group, qualified.Group) &&
			strings.EqualFold(gvk.Version, qualified.Version):
			narrowed = append(narrowed, match)
		case strings.EqualFold(gvk.Group, groupKind.Group):
			narrowed = append(narrowed, match)
		}
	}
	return narrowed
}

// ResolveAnyVersion returns the definitions covering gvk, falling back to its
// group and kind so a manifest at an uncovered version still resolves.
func (r *Resolver) ResolveAnyVersion(gvk schema.GroupVersionKind) ([]Definition, error) {
	def, err := r.Resolve(gvk)
	switch {
	case err == nil:
		return []Definition{def}, nil
	case errors.Is(err, ErrAmbiguous):
		return nil, err
	}

	var matches []Definition
	for _, match := range r.ByRootKind(gvk.Kind) {
		if strings.EqualFold(catalog.RootKey(match.Karta).Group, gvk.Group) {
			matches = append(matches, match)
		}
	}
	return matches, nil
}

// CoveredVersions returns each covered kind once, with its covered versions
// most stable first.
func (r *Resolver) CoveredVersions() (map[schema.GroupKind][]string, []schema.GroupKind) {
	versions := map[schema.GroupKind][]string{}
	var kinds []schema.GroupKind
	for _, def := range r.definitions {
		gvk, ok := mappable(def)
		if !ok {
			continue
		}
		gk := gvk.GroupKind()
		if _, seen := versions[gk]; !seen {
			kinds = append(kinds, gk)
		}
		if !slices.Contains(versions[gk], gvk.Version) {
			versions[gk] = append(versions[gk], gvk.Version)
		}
	}
	for _, gk := range kinds {
		slices.SortFunc(versions[gk], func(a, b string) int {
			return version.CompareKubeAwareVersionStrings(b, a)
		})
	}
	return versions, kinds
}
