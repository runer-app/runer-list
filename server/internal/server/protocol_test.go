package server

import (
	"encoding/json"
	"os"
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
