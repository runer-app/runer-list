package server

import (
	"encoding/json"
	"os"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// The constants must be what protocol/version.json says; the release script reads the file.
func TestProtocolLevelsMatchVersionFile(t *testing.T) {
	raw, err := os.ReadFile("../../../protocol/version.json")
	require.NoError(t, err)
	var v struct{ Server, ServerMin int }
	require.NoError(t, json.Unmarshal(raw, &v))
	require.Equal(t, ProtocolLevel, v.Server)
	require.Equal(t, MinProtocolLevel, v.ServerMin)
}

func TestVersion(t *testing.T) {
	require.Contains(t, version(), "dev")
	Version = "1.2.3"
	defer func() { Version = "" }()
	require.Equal(t, "1.2.3", version())
}

// The release build stamps Version by its import path; a rename must not
// silently turn every release into "dev".
func TestReleaseBuildStampsVersion(t *testing.T) {
	fn := runtime.FuncForPC(reflect.ValueOf(version).Pointer()).Name() // runer-api/internal/server.version
	pkg := fn[:strings.LastIndex(fn, ".")]
	dockerfile, err := os.ReadFile("../../Dockerfile")
	require.NoError(t, err)
	require.Contains(t, string(dockerfile), "-X "+pkg+".Version=$VERSION")
	workflow, err := os.ReadFile("../../../.github/workflows/server-release.yml")
	require.NoError(t, err)
	require.Contains(t, string(workflow), "VERSION=${{ steps.meta.outputs.version }}")
}
