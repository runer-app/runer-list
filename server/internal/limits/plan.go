package limits

import (
	"errors"
	"fmt"
)

// Plan is what one account may hold (docs/self-hosting.md: Configuration).
// Every account is on the same plan.
type Plan struct {
	// ListsPerAccount counts the lists an account owns, its Inbox aside.
	ListsPerAccount int
	// PeoplePerList counts a list's members besides its owner, plus its
	// open invites.
	PeoplePerList int
}

// DefaultPlan is the Free plan.
var DefaultPlan = Plan{ListsPerAccount: 50, PeoplePerList: 1}

var (
	ErrListLimit   = errors.New("lists per account limit reached")
	ErrMemberLimit = errors.New("people per list limit reached")
)

// Reached is a refusal by a plan limit: one of the sentinels above, and the
// limit's value, which the client shows.
type Reached struct {
	Err   error
	Limit int
}

func (r *Reached) Error() string { return fmt.Sprintf("%v (%d)", r.Err, r.Limit) }
func (r *Reached) Unwrap() error { return r.Err }
