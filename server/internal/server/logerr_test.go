package server

import (
	"errors"
	"fmt"
	"net"
	"os"
	"syscall"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWithoutAddrs(t *testing.T) {
	failed := &net.OpError{
		Op: "write", Net: "tcp",
		Source: &net.TCPAddr{IP: net.ParseIP("10.0.0.2"), Port: 8080},
		Addr:   &net.TCPAddr{IP: net.ParseIP("203.0.113.5"), Port: 51234},
		Err:    os.NewSyscallError("write", syscall.EPIPE),
	}
	require.Contains(t, failed.Error(), "203.0.113.5")

	got := withoutAddrs(fmt.Errorf("respond: %w", failed))
	require.Equal(t, "write tcp: write: broken pipe", got.Error())
	require.ErrorIs(t, got, syscall.EPIPE)

	other := errors.New("not found")
	require.Equal(t, other, withoutAddrs(other))
	require.NoError(t, withoutAddrs(nil))
}
