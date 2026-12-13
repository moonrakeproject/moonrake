package oci

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/google/go-containerregistry/pkg/name"
)

// DefaultSupportedAPIVersion is the @moonrake/plugin API version supported
// when Puller.SupportedAPIVersion is not set.
const DefaultSupportedAPIVersion = "1.0"

// Sentinel errors returned by package oci.
var (
	// ErrInvalidReference indicates a malformed, untagged, or mutable (:latest)
	// OCI reference.
	ErrInvalidReference = errors.New("invalid OCI reference")

	// ErrIncompatibleAPI indicates a plugin's pluginApiVersion is invalid or
	// incompatible with the supported plugin API version.
	ErrIncompatibleAPI = errors.New("incompatible plugin API version")

	// ErrPathTraversal indicates an archive entry or requested UI asset path
	// attempted to escape its extraction directory or used a disallowed file type.
	ErrPathTraversal = errors.New("path traversal detected")

	// ErrLayerTooLarge indicates an artifact blob or extracted archive exceeded
	// the configured size limit.
	ErrLayerTooLarge = errors.New("artifact layer exceeds size limit")
)

// ValidateRef validates raw as a pinned OCI reference. Empty references,
// malformed references, untagged references (which implicitly resolve to
// :latest), and explicit :latest tags are rejected.
func ValidateRef(raw string, opts ...name.Option) (name.Reference, error) {
	if raw == "" || strings.TrimSpace(raw) != raw || strings.ContainsAny(raw, " \t\r\n") {
		return nil, fmt.Errorf("%w: reference %q must be non-empty without whitespace", ErrInvalidReference, raw)
	}

	if strings.Contains(raw, "@") {
		ref, err := name.ParseReference(raw, opts...)
		if err != nil {
			return nil, fmt.Errorf("%w: %w", ErrInvalidReference, err)
		}
		if _, ok := ref.(name.Digest); !ok {
			return nil, fmt.Errorf("%w: %q is not a valid digest reference", ErrInvalidReference, raw)
		}
		return ref, nil
	}

	lastSlash := strings.LastIndex(raw, "/")
	lastColon := strings.LastIndex(raw, ":")
	if lastColon <= lastSlash {
		return nil, fmt.Errorf("%w: %q must specify an explicit version tag or @sha256 digest", ErrInvalidReference, raw)
	}

	tag := raw[lastColon+1:]
	if tag == "" || tag == "latest" {
		return nil, fmt.Errorf("%w: %q must not use the mutable :latest tag", ErrInvalidReference, raw)
	}

	ref, err := name.ParseReference(raw, opts...)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidReference, err)
	}

	tagRef, ok := ref.(name.Tag)
	if !ok {
		return nil, fmt.Errorf("%w: %q did not resolve to a tagged reference", ErrInvalidReference, raw)
	}
	if tagRef.TagStr() == "latest" {
		return nil, fmt.Errorf("%w: %q must not use the mutable :latest tag", ErrInvalidReference, raw)
	}

	return tagRef, nil
}

// RefWithDigest returns a digest-pinned OCI reference (<repository>@<digest>)
// derived from rawRef and an immutable sha256 digest. When digest is empty,
// rawRef is returned unchanged.
func RefWithDigest(rawRef, digest string) (string, error) {
	rawRef = strings.TrimSpace(rawRef)
	digest = strings.TrimSpace(digest)
	if digest == "" {
		return rawRef, nil
	}
	if _, err := parseSHA256Hex(digest); err != nil {
		return "", fmt.Errorf("%w: %w", ErrInvalidReference, err)
	}
	base := rawRef
	if at := strings.IndexByte(base, '@'); at >= 0 {
		base = base[:at]
	}
	lastSlash := strings.LastIndexByte(base, '/')
	lastColon := strings.LastIndexByte(base, ':')
	if lastColon > lastSlash {
		base = base[:lastColon]
	}
	if base == "" {
		return "", fmt.Errorf("%w: empty repository in %q", ErrInvalidReference, rawRef)
	}
	return base + "@" + digest, nil
}

// CheckAPICompatible verifies that pluginAPIVersion is compatible with
// supportedRange (for example, any 1.x version is compatible with supported
// "1.0", "1.x", or "^1.0", while "2.0" or invalid versions return an error
// wrapping ErrIncompatibleAPI).
func CheckAPICompatible(pluginAPIVersion, supportedRange string) error {
	supportedMajor, supportedMinor, wildcardMinor, err := parseSupportedRange(supportedRange)
	if err != nil {
		return err
	}

	pluginMajor, pluginMinor, err := parseMajorMinor(pluginAPIVersion)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrIncompatibleAPI, err)
	}

	if pluginMajor != supportedMajor {
		return fmt.Errorf(
			"%w: plugin targets %q, Moonrake supports %q",
			ErrIncompatibleAPI,
			pluginAPIVersion,
			supportedRange,
		)
	}

	// For 0.x API versions, minor releases may be breaking unless a wildcard
	// range such as "0.x" was explicitly configured.
	if supportedMajor == 0 && !wildcardMinor && pluginMinor != supportedMinor {
		return fmt.Errorf(
			"%w: plugin targets %q, Moonrake supports %q",
			ErrIncompatibleAPI,
			pluginAPIVersion,
			supportedRange,
		)
	}

	return nil
}

func parseSupportedRange(raw string) (major, minor int, wildcardMinor bool, err error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, 0, false, fmt.Errorf("invalid supported API range %q", raw)
	}
	s = strings.TrimPrefix(s, "^")
	s = strings.TrimPrefix(s, "v")

	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return 0, 0, false, fmt.Errorf("invalid supported API range %q", raw)
	}

	major, err = parseNonNegInt(parts[0])
	if err != nil {
		return 0, 0, false, fmt.Errorf("invalid supported API range %q", raw)
	}

	if len(parts) == 2 && (parts[1] == "x" || parts[1] == "X" || parts[1] == "*") {
		return major, 0, true, nil
	}

	minor, err = parseNonNegInt(parts[1])
	if err != nil {
		return 0, 0, false, fmt.Errorf("invalid supported API range %q", raw)
	}

	if len(parts) == 3 {
		if parts[2] != "x" && parts[2] != "X" && parts[2] != "*" {
			if _, err = parseNonNegInt(parts[2]); err != nil {
				return 0, 0, false, fmt.Errorf("invalid supported API range %q", raw)
			}
		}
	}

	return major, minor, false, nil
}

func parseMajorMinor(raw string) (major, minor int, err error) {
	s := strings.TrimSpace(raw)
	if s == "" || s != raw {
		return 0, 0, fmt.Errorf("invalid plugin API version %q", raw)
	}
	s = strings.TrimPrefix(s, "v")

	// Strip optional build metadata (+...) then optional prerelease (-...).
	if core, build, hasBuild := strings.Cut(s, "+"); hasBuild {
		if build == "" {
			return 0, 0, fmt.Errorf("invalid plugin API version %q", raw)
		}
		s = core
	}
	if core, pre, hasPre := strings.Cut(s, "-"); hasPre {
		if pre == "" {
			return 0, 0, fmt.Errorf("invalid plugin API version %q", raw)
		}
		s = core
	}

	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return 0, 0, fmt.Errorf("invalid plugin API version %q", raw)
	}

	major, err = parseNonNegInt(parts[0])
	if err != nil {
		return 0, 0, fmt.Errorf("invalid plugin API version %q", raw)
	}
	minor, err = parseNonNegInt(parts[1])
	if err != nil {
		return 0, 0, fmt.Errorf("invalid plugin API version %q", raw)
	}
	if len(parts) == 3 {
		if _, err = parseNonNegInt(parts[2]); err != nil {
			return 0, 0, fmt.Errorf("invalid plugin API version %q", raw)
		}
	}

	return major, minor, nil
}

func parseNonNegInt(s string) (int, error) {
	if s == "" {
		return 0, fmt.Errorf("empty number")
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, fmt.Errorf("non-digit character in %q", s)
		}
	}
	return strconv.Atoi(s)
}
