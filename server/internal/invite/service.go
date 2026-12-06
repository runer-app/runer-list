// Package invite implements the invite-link join flow (E2EE §6). The
// server never sees the invite secret `s` — it stores and relays opaque
// bytes (package, enc_display_name, mac) and enforces only what it can:
// owner-only creation, single-use, expiry, revocation, and a per-invite
// rate limit.
package invite

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"time"

	"runer-api/internal/grouplog"
	"runer-api/internal/limits"
	"runer-api/internal/store"
)

const maxExpiry = 7 * 24 * time.Hour

// LogAppender appends a validated entry to a list's log (grouplog.Service).
type LogAppender interface {
	AppendEntry(ctx context.Context, callerAccountID, groupID string, raw, sig []byte) (store.Group, error)
}

type Service struct {
	invites       *store.Invites
	groups        *store.Groups
	log           LogAppender
	peoplePerList int
}

// The join limit per invite (Self-hosting: Limits): a burst of 10, then 10
// a day, shared by every server instance (store.Invites.TakeJoinToken).
const (
	joinBurst     = 10
	joinPerSecond = 10.0 / 86400
)

func NewService(invites *store.Invites, groups *store.Groups, log LogAppender, peoplePerList int) *Service {
	return &Service{invites: invites, groups: groups, log: log, peoplePerList: peoplePerList}
}

// takeJoinToken spends one of the invite's join attempts. Checked once the
// invite is known to exist, so the budget only ever holds real invites.
func (s *Service) takeJoinToken(ctx context.Context, inviteID string) error {
	ok, err := s.invites.TakeJoinToken(ctx, inviteID, joinPerSecond, joinBurst)
	if err != nil {
		return err
	}
	if !ok {
		// The bucket is in the database, which doesn't say when it refills:
		// the time one token takes is when the next attempt surely fits.
		return &limits.Limited{RetryAfter: time.Duration(float64(time.Second) / joinPerSecond)}
	}
	return nil
}

// requireOwner is the shared access check (live list, current member)
// plus the owner role.
func (s *Service) requireOwner(ctx context.Context, groupID, accountID string) error {
	_, role, err := s.groups.Access(ctx, groupID, accountID)
	if errors.Is(err, store.ErrForbidden) || (err == nil && role != "owner") {
		return ErrForbidden
	}
	return err
}

// CreateInvite stores an owner-created invite to a list. id and pkg are
// opaque, client-derived/encrypted values (E2EE §6); the server only
// enforces the expiry ceiling and owner authorization. For a link invite,
// invitePub names the key an open `invite` entry in the list's log opened.
func (s *Service) CreateInvite(ctx context.Context, groupID, callerAccountID, id string, pkg []byte, expiresAt time.Time, invitePub []byte) (store.Invite, error) {
	if err := s.requireOwner(ctx, groupID, callerAccountID); err != nil {
		return store.Invite{}, err
	}
	if expiresAt.After(time.Now().Add(maxExpiry)) {
		return store.Invite{}, ErrExpiryTooFar
	}
	inv, err := s.invites.Create(ctx, id, groupID, callerAccountID, pkg, expiresAt, invitePub, s.peoplePerList)
	if errors.Is(err, store.ErrForbidden) {
		return store.Invite{}, ErrForbidden // list deleted since requireOwner
	}
	if errors.Is(err, store.ErrInviteNotUsable) {
		return store.Invite{}, ErrNoLogInvite
	}
	return inv, err
}

// GetPackage returns the invite's opaque package. Available to anyone who
// holds the invite id (that's the whole trust model — see E2EE §6),
// except once revoked or past expiry: those stop leaking package
// bytes at all. Consumed alone does not block reading it back; the single-
// use gate is Join, not this.
func (s *Service) GetPackage(ctx context.Context, id string) ([]byte, error) {
	inv, err := s.invites.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	if inv.RevokedAt != nil || time.Now().After(inv.ExpiresAt) {
		return nil, ErrNotUsable
	}
	// A link invite's package holds the list key: once joined, nobody else
	// gets it.
	if inv.InvitePub != nil && inv.ConsumedAt != nil {
		return nil, ErrNotUsable
	}
	return inv.Package, nil
}

// linkInvite returns a usable link invite, the invitee's only credential
// before they are a member.
func (s *Service) linkInvite(ctx context.Context, inviteID string) (store.Invite, error) {
	inv, err := s.invites.Get(ctx, inviteID)
	if err != nil {
		return store.Invite{}, err
	}
	if inv.InvitePub == nil || !inv.Usable(time.Now()) {
		return store.Invite{}, ErrNotUsable
	}
	return inv, nil
}

// InviteLog returns the invite's list log from fromSeq, so the invitee
// can verify it from genesis and build a `join` on the current head
// (E2EE §6).
func (s *Service) InviteLog(ctx context.Context, inviteID string, fromSeq int64, limit int) ([]store.LogEntry, error) {
	inv, entries, err := s.invites.GetWithLog(ctx, inviteID, fromSeq, limit)
	if err != nil {
		return nil, err
	}
	if inv.InvitePub == nil || !inv.Usable(time.Now()) {
		return nil, ErrNotUsable
	}
	return entries, nil
}

// Accept appends the invitee's own `join` entry. The log rules decide
// whether it is valid; this only checks it is a join for THIS invite.
func (s *Service) Accept(ctx context.Context, inviteID, accountID string, raw, sig []byte) (store.Group, error) {
	inv, err := s.linkInvite(ctx, inviteID)
	if err != nil {
		return store.Group{}, err
	}
	if err := s.takeJoinToken(ctx, inviteID); err != nil {
		return store.Group{}, err
	}
	entry, err := grouplog.Parse(raw, sig)
	if err != nil {
		return store.Group{}, err
	}
	if entry.Type != grouplog.TypeJoin || !bytes.Equal(entry.Invite, inv.InvitePub) {
		return store.Group{}, fmt.Errorf("%w: not a join for this invite", grouplog.ErrMalformed)
	}
	return s.log.AppendEntry(ctx, accountID, inv.GroupID, raw, sig)
}

// Join records a join request. The caller's identity is whatever the
// session already has registered (from signup) — there is no reason to
// let the client resubmit identity keys the server can't verify anyway;
// the owner verifies the MAC against the SAME registered keys via
// ListJoinRequests.
func (s *Service) Join(ctx context.Context, inviteID, accountID string, encDisplayName, mac []byte) (store.JoinRequest, error) {
	inv, err := s.invites.Get(ctx, inviteID)
	if err != nil {
		return store.JoinRequest{}, err
	}
	if !inv.Usable(time.Now()) {
		return store.JoinRequest{}, ErrNotUsable
	}
	if err := s.takeJoinToken(ctx, inviteID); err != nil {
		return store.JoinRequest{}, err
	}

	jr, err := s.invites.CreateJoinRequest(ctx, inviteID, accountID, encDisplayName, mac)
	if errors.Is(err, store.ErrInviteNotUsable) {
		return store.JoinRequest{}, ErrNotUsable // revoked or group deleted since the check above
	}
	return jr, err
}

// ListJoinRequests returns join requests the owner can still approve, with
// each requester's registered identity keys — what the owner needs to
// verify the MAC and show a safety code (E2EE §6).
func (s *Service) ListJoinRequests(ctx context.Context, groupID, callerAccountID string) ([]store.PendingJoinRequest, error) {
	if err := s.requireOwner(ctx, groupID, callerAccountID); err != nil {
		return nil, err
	}
	return s.invites.ListJoinRequestsForGroup(ctx, groupID)
}

func (s *Service) Revoke(ctx context.Context, inviteID, callerAccountID string) error {
	inv, err := s.invites.Get(ctx, inviteID)
	if err != nil {
		return err
	}
	if err := s.requireOwner(ctx, inv.GroupID, callerAccountID); err != nil {
		return err
	}
	return s.invites.Revoke(ctx, inviteID, inv.GroupID)
}
