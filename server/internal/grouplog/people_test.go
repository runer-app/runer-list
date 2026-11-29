package grouplog

import (
	"testing"
	"time"

	"runer-api/internal/limits"

	"github.com/stretchr/testify/require"
)

func TestCheckPeople(t *testing.T) {
	now := time.Now()
	open := InviteState{Open: true, Expires: now.Add(time.Hour)}
	expired := InviteState{Open: true, Expires: now.Add(-time.Second)}
	closed := InviteState{Open: false, Expires: now.Add(time.Hour)}

	state := func(members int, invites ...InviteState) State {
		s := State{Members: map[string]Role{"owner": RoleOwner}, Invites: map[string]InviteState{}}
		for i := range members {
			s.Members[string(rune('a'+i))] = RoleMember
		}
		for i, inv := range invites {
			s.Invites[string(rune('A'+i))] = inv
		}
		return s
	}

	for _, tc := range []struct {
		name  string
		typ   EntryType
		state State
		limit int
		ok    bool
	}{
		{"first invite", TypeInvite, state(0), 1, true},
		{"an open invite holds the place", TypeInvite, state(0, open), 1, false},
		{"an expired or closed invite doesn't", TypeInvite, state(0, expired, closed), 1, true},
		{"a member holds the place", TypeInvite, state(1), 1, false},
		{"adding counts open invites", TypeAdd, state(0, open), 1, false},
		{"adding the first", TypeAdd, state(0), 1, true},
		{"a join fills its invite's place", TypeJoin, state(0, open), 1, true},
		{"a join to a list already full", TypeJoin, state(1, open), 1, false},
		{"a higher limit", TypeAdd, state(1, open), 3, true},
		{"over the limit: removing still works", TypeRemove, state(3), 1, true},
		{"over the limit: leaving still works", TypeLeave, state(3), 1, true},
		{"over the limit: rotating still works", TypeRotate, state(3, open), 1, true},
		{"over the limit: uninviting still works", TypeUninvite, state(3, open), 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := checkPeople(Entry{Type: tc.typ}, tc.state, tc.limit, now)
			if tc.ok {
				require.NoError(t, err)
				return
			}
			var reached *limits.Reached
			require.ErrorAs(t, err, &reached)
			require.ErrorIs(t, err, limits.ErrMemberLimit)
			require.Equal(t, tc.limit, reached.Limit)
		})
	}
}
