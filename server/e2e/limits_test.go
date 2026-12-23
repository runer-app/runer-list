package e2e_test

import (
	"context"
	"strconv"
	"testing"
	"time"

	"runer-api/internal/auth"
	"runer-api/internal/limits"
	"runer-api/internal/server"
	"runer-api/internal/testclient"

	"github.com/stretchr/testify/require"
)

// limitedServer is a server of its own over the shared database, with opts
// on top of the tests' defaults (a zero plan field is the Free value).
func limitedServer(t *testing.T, opts server.Options) string {
	t.Helper()
	_, pool := newTestServer(t, auth.DefaultChallengeTTL)
	opts.Limits = testLimits
	ts := startServerWith(pool, opts)
	t.Cleanup(ts.Close)
	return ts.URL
}

func signedUp(t *testing.T, ctx context.Context, baseURL string) *testclient.Client {
	t.Helper()
	c := newClient(t, baseURL)
	require.NoError(t, c.Signup(ctx, []byte("bundle")))
	return c
}

func requireLimit(t *testing.T, err error, code string, limit int) {
	t.Helper()
	var apiErr *testclient.APIError
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, 403, apiErr.Status)
	require.Equal(t, code, apiErr.Code)
	require.Equal(t, limit, apiErr.Limit)
}

func newGenesis(owner *testclient.Client) testclient.GroupEntry {
	return testclient.GroupEntry{V: 1, Type: "create", Author: b64pub(owner), Ts: time.Now().UnixMilli()}
}

// Lists per account counts the lists an account owns, not its Inbox and not
// the ones it joined; deleting one makes room.
func TestListsPerAccountLimit(t *testing.T) {
	baseURL := limitedServer(t, server.Options{Plan: limits.Plan{ListsPerAccount: 2, PeoplePerList: 5}})
	ctx := context.Background()
	alice, bob := signedUp(t, ctx, baseURL), signedUp(t, ctx, baseURL)

	bobs := createList(t, ctx, bob)
	addMember(t, ctx, bob, bobs, alice) // joined, not owned: doesn't count

	first := createList(t, ctx, alice)
	createList(t, ctx, alice)
	_, err := alice.CreateGroup(ctx, newGenesis(alice))
	requireLimit(t, err, "list_limit", 2)

	require.NoError(t, alice.DeleteGroup(ctx, first.ID))
	createList(t, ctx, alice)
}

// Concurrent creates can't both take the last place.
func TestListsPerAccountLimitHoldsUnderConcurrency(t *testing.T) {
	baseURL := limitedServer(t, server.Options{Plan: limits.Plan{ListsPerAccount: 3}})
	ctx := context.Background()
	alice := signedUp(t, ctx, baseURL)

	errs := make(chan error, 10)
	base := time.Now().UnixMilli()
	for i := range 10 {
		go func() {
			g := newGenesis(alice)
			g.Ts = base - int64(i) // a list's id is its genesis's hash: ten distinct lists
			_, err := alice.CreateGroup(ctx, g)
			errs <- err
		}()
	}
	created := 0
	for range 10 {
		if err := <-errs; err == nil {
			created++
		} else {
			requireLimit(t, err, "list_limit", 3)
		}
	}
	require.Equal(t, 3, created)
}

// On Free a list holds one person besides the owner, and an open invite
// holds that place: the owner hits the limit when inviting or adding, the
// invitee never at the join. Removing someone makes room again.
func TestPeoplePerListLimit(t *testing.T) {
	baseURL := limitedServer(t, server.Options{})
	ctx := context.Background()
	alice, bob, carol := signedUp(t, ctx, baseURL), signedUp(t, ctx, baseURL), signedUp(t, ctx, baseURL)
	l := createList(t, ctx, alice)

	inv, l := openLinkInvite(t, ctx, alice, l)

	_, err := alice.AppendLog(ctx, l.ID, addEntry(l, alice, carol))
	requireLimit(t, err, "member_limit", 1)
	_, err = alice.AppendLog(ctx, l.ID, testclient.GroupEntry{
		V: 1, Group: l.ID, Seq: l.HeadSeq + 1, Prev: l.HeadHash, Type: "invite",
		Author: b64pub(alice), Epoch: l.Epoch, Invite: b64raw(carol.Identity.SignPub),
		Expires: time.Now().Add(time.Hour).UnixMilli(), Ts: time.Now().UnixMilli(),
	})
	requireLimit(t, err, "member_limit", 1)
	_, err = alice.CreateLinkInvite(ctx, l.ID, "second-package", []byte("pkg"), time.Now().Add(time.Hour), inv.pub)
	requireLimit(t, err, "member_limit", 1)

	l, err = bob.AcceptInvite(ctx, inv.inviteID, joinEntry(t, ctx, bob, inv, inv.priv))
	require.NoError(t, err, "the invite held Bob's place")

	_, err = alice.AppendLog(ctx, l.ID, addEntry(l, alice, carol))
	requireLimit(t, err, "member_limit", 1)
	_, inviteID, _ := testInviteSecret(t)
	_, err = alice.CreateInvite(ctx, l.ID, inviteID, []byte("pkg"), time.Now().Add(time.Hour))
	requireLimit(t, err, "member_limit", 1)

	l = removeFromGroup(t, ctx, alice, l, bob)
	addMember(t, ctx, alice, l, carol)
}

// Approve-first packages count as open invites too, so an owner can't pile
// them up; revoking one makes room.
func TestPeoplePerListLimitCountsInvitePackages(t *testing.T) {
	baseURL := limitedServer(t, server.Options{})
	ctx := context.Background()
	alice := signedUp(t, ctx, baseURL)
	l := createList(t, ctx, alice)

	_, first, _ := testInviteSecret(t)
	_, err := alice.CreateInvite(ctx, l.ID, first, []byte("pkg"), time.Now().Add(time.Hour))
	require.NoError(t, err)
	_, second, _ := testInviteSecret(t)
	_, err = alice.CreateInvite(ctx, l.ID, second, []byte("pkg"), time.Now().Add(time.Hour))
	requireLimit(t, err, "member_limit", 1)

	require.NoError(t, alice.RevokeInvite(ctx, first))
	_, err = alice.CreateInvite(ctx, l.ID, second, []byte("pkg"), time.Now().Add(time.Hour))
	require.NoError(t, err)
}

// A list over the limit when it starts (made under a higher one) keeps
// working: its members sync, leave and are removed, its invites can be
// closed and its key rotated. Only adding someone is refused, a join
// through an invite it already had included.
func TestListOverTheLimitKeepsWorking(t *testing.T) {
	_, pool := newTestServer(t, auth.DefaultChallengeTTL)
	ctx := context.Background()
	before := startServerWith(pool, server.Options{Limits: testLimits, Plan: limits.Plan{PeoplePerList: 5}})
	t.Cleanup(before.Close)

	alice, bob, carol := signedUp(t, ctx, before.URL), signedUp(t, ctx, before.URL), signedUp(t, ctx, before.URL)
	dave := signedUp(t, ctx, before.URL)
	l := createList(t, ctx, alice)
	l = addMember(t, ctx, alice, l, bob)
	l = addMember(t, ctx, alice, l, carol)
	inv, l := openLinkInvite(t, ctx, alice, l)
	before.Close()

	// The same database under the Free plan.
	after := startServerWith(pool, server.Options{Limits: testLimits})
	t.Cleanup(after.Close)
	for _, c := range []*testclient.Client{alice, bob, carol, dave} {
		c.BaseURL = after.URL
	}

	_, err := dave.AcceptInvite(ctx, inv.inviteID, joinEntry(t, ctx, dave, inv, inv.priv))
	requireLimit(t, err, "member_limit", 1)

	for i, c := range []*testclient.Client{alice, bob, carol} {
		conn := dialSynced(t, ctx, c, l.ID)
		cid := "u" + strconv.Itoa(i)
		require.NoError(t, conn.SendUpdate(ctx, cid, c.UpdateHeader(l.ID, l.Epoch, ""), "Y3Q"))
		_, err := conn.RecvUntil(ctx, isAck(cid))
		require.NoError(t, err)
	}

	l, err = alice.AppendLog(ctx, l.ID, testclient.GroupEntry{
		V: 1, Group: l.ID, Seq: l.HeadSeq + 1, Prev: l.HeadHash, Type: "uninvite",
		Author: b64pub(alice), Epoch: l.Epoch, Invite: b64raw(inv.pub), Ts: time.Now().UnixMilli(),
	})
	require.NoError(t, err)
	l, err = alice.AppendLog(ctx, l.ID, testclient.GroupEntry{
		V: 1, Group: l.ID, Seq: l.HeadSeq + 1, Prev: l.HeadHash, Type: "rotate",
		Author: b64pub(alice), Epoch: l.Epoch + 1,
		Envelopes: []testclient.GroupEnvelope{
			{Recipient: b64pub(alice), HPKECiphertext: testclient.Ciphertext}, {Recipient: b64pub(bob), HPKECiphertext: testclient.Ciphertext},
			{Recipient: b64pub(carol), HPKECiphertext: testclient.Ciphertext},
		},
		KeyChain: "a2M", Ts: time.Now().UnixMilli(),
	})
	require.NoError(t, err)
	l, err = carol.AppendLog(ctx, l.ID, testclient.GroupEntry{
		V: 1, Group: l.ID, Seq: l.HeadSeq + 1, Prev: l.HeadHash, Type: "leave",
		Author: b64pub(carol), Subject: b64pub(carol), Epoch: l.Epoch, Ts: time.Now().UnixMilli(),
	})
	require.NoError(t, err)

	// Still at the limit with Bob: nobody new.
	_, err = alice.AppendLog(ctx, l.ID, addEntry(l, alice, dave))
	requireLimit(t, err, "member_limit", 1)
	l = removeFromGroup(t, ctx, alice, l, bob)
	addMember(t, ctx, alice, l, dave)
}

// The sync write budget is per account, shared by its connections, on top
// of each connection's own; another account has its own.
func TestSyncWriteRatePerAccount(t *testing.T) {
	baseURL := limitedServer(t, server.Options{SyncWritesPerAccountPerMinute: 3})
	ctx := context.Background()
	alice, alice2 := twoSessions(t, ctx, baseURL)
	bob := signedUp(t, ctx, baseURL)
	l := createList(t, ctx, alice)
	bobs := createList(t, ctx, bob)

	one, two := dialSynced(t, ctx, alice, l.ID), dialSynced(t, ctx, alice2, l.ID)
	write := func(conn *testclient.SyncConn, c *testclient.Client, list testclient.GroupView, cid string) map[string]any {
		require.NoError(t, conn.SendUpdate(ctx, cid, c.UpdateHeader(list.ID, list.Epoch, ""), "Y3Q"))
		f, err := conn.RecvUntil(ctx, func(f map[string]any) bool { return f["cid"] == cid })
		require.NoError(t, err)
		return f
	}
	require.Equal(t, "ack", write(one, alice, l, "a")["t"])
	require.Equal(t, "ack", write(two, alice2, l, "b")["t"])
	require.Equal(t, "ack", write(one, alice, l, "c")["t"])

	refused := write(two, alice2, l, "d")
	require.Equal(t, "error", refused["t"])
	require.Equal(t, "rate-limited", refused["code"])
	refused = write(one, alice, l, "e")
	require.Equal(t, "rate-limited", refused["code"])

	require.Equal(t, "ack", write(dialSynced(t, ctx, bob, bobs.ID), bob, bobs, "f")["t"])
}

// Every 429 says when to retry.
func TestRateLimitsSayWhenToRetry(t *testing.T) {
	baseURL := limitedServer(t, server.Options{})
	ctx := context.Background()
	c := newClient(t, baseURL)
	c.SetIP("10.9.9.9")
	var err error
	for range auth.DefaultLimits.ChallengesPerIPPerMinute + 1 {
		if _, err = c.Challenge(ctx); err != nil {
			break
		}
	}
	var apiErr *testclient.APIError
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, 429, apiErr.Status)
	require.Equal(t, "rate_limited", apiErr.Code)
	secs, convErr := strconv.Atoi(apiErr.RetryAfter)
	require.NoError(t, convErr)
	require.Equal(t, 1, secs, "120 a minute refills one in half a second, rounded up")
}

// The log append budget is per account and covers its lists together: past
// the burst an append is refused with when to retry, and appends nothing.
// Another member's budget is their own, so a member who floods the log can
// still be removed.
func TestLogAppendRatePerAccount(t *testing.T) {
	baseURL := limitedServer(t, server.Options{})
	ctx := context.Background()
	alice, bob := signedUp(t, ctx, baseURL), signedUp(t, ctx, baseURL)
	l := createList(t, ctx, alice)
	l = addMember(t, ctx, alice, l, bob)

	// Bob rotates until he is refused. The budget refills while he does, so
	// it takes a little more than the burst.
	const burst = 300
	appended := 0
	var err error
	for err == nil {
		require.Less(t, appended, 3*burst, "never refused")
		var next testclient.GroupView
		next, err = bob.AppendLog(ctx, l.ID, testclient.GroupEntry{
			V: 1, Group: l.ID, Seq: l.HeadSeq + 1, Prev: l.HeadHash, Type: "rotate",
			Author: b64pub(bob), Epoch: l.Epoch + 1,
			Envelopes: []testclient.GroupEnvelope{
				{Recipient: b64pub(alice), HPKECiphertext: testclient.Ciphertext}, {Recipient: b64pub(bob), HPKECiphertext: testclient.Ciphertext},
			},
			KeyChain: "a2M", Ts: time.Now().UnixMilli(),
		})
		if err == nil {
			l = next
			appended++
		}
	}
	requireAPIError(t, err, "rate_limited")
	require.GreaterOrEqual(t, appended, burst)

	lists := sharedLists(t, ctx, alice)
	require.Len(t, lists, 1)
	require.Equal(t, l.HeadSeq, lists[0].HeadSeq, "a refused append leaves the log alone")
	removeFromGroup(t, ctx, alice, l, bob)
}
