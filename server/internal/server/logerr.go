package server

import (
	"errors"
	"fmt"
	"net"
)

// withoutAddrs is err as it may be logged. A network error names both ends
// of its connection, so a failed write of a response would put the client's
// IP in the log.
func withoutAddrs(err error) error {
	if op, ok := errors.AsType[*net.OpError](err); ok {
		return fmt.Errorf("%s %s: %w", op.Op, op.Net, op.Err)
	}
	return err
}
