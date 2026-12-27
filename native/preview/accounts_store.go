package preview

import (
	"context"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"
)

const (
	accountLifetime   = time.Hour
	accountIterations = 600_000 // PBKDF2-HMAC-SHA-256
	maxLocalSessions  = 32
	maxLocalAccounts  = 4096
)

type passwordAccount struct {
	salt      [16]byte
	digest    [sha256.Size]byte
	principal string
}

type accountSession struct {
	username, principal string
	expires             time.Time
}

type accountWindow struct {
	until time.Time
	used  int
}

type accountQuota map[string]accountWindow

// Called under the store lock. A full table must not allow an unexpired
// window to be evicted by a caller choosing fresh usernames.
func (q accountQuota) retry(key string, limit int, now time.Time) time.Duration {
	window, ok := q[key]
	if !ok && len(q) >= maxLocalAccounts {
		for k, v := range q {
			if !now.Before(v.until) {
				delete(q, k)
			}
		}
		if len(q) >= maxLocalAccounts {
			return time.Minute
		}
	}
	if !now.Before(window.until) {
		window = accountWindow{until: now.Add(time.Minute)}
	}
	if window.used >= limit {
		return window.until.Sub(now)
	}
	window.used++
	q[key] = window
	return 0
}

// Accounts holds the password accounts and sessions of one disposable preview.
// It never reads release credentials or persists credentials across restarts.
type Accounts struct {
	host, loopback string
	now            func() time.Time
	mu             sync.Mutex
	users          map[string]passwordAccount
	sessions       map[[sha256.Size]byte]accountSession
	attempts       accountQuota
	requests       accountQuota
	hashing        int
	forms          chan struct{}
	dummySalt      [16]byte // Unknown users still perform the full password derivation.
}

// NewAccounts binds cookies to the dedicated hum-PORT.localhost:PORT host.
func NewAccounts(host string) *Accounts {
	name, port, err := net.SplitHostPort(host)
	n, portErr := strconv.Atoi(port)
	if err != nil || portErr != nil || n < 1 || n > 65535 || port != strconv.Itoa(n) || name != "hum-"+port+".localhost" {
		panic("preview accounts require a dedicated loopback hostname")
	}
	a := &Accounts{
		host: host, loopback: "127.0.0.1:" + port, now: time.Now,
		users: make(map[string]passwordAccount), sessions: make(map[[sha256.Size]byte]accountSession),
		attempts: make(accountQuota), requests: make(accountQuota), forms: make(chan struct{}, 32),
	}
	rand.Read(a.dummySalt[:])
	return a
}

type accountContextKey struct{}

type accountBinding struct {
	store *Accounts
	key   [sha256.Size]byte
}

// Principal returns the authenticated, opaque Triage account ID, or an empty
// string. Recheck after waiting for a worker: a logout can revoke a queued call.
func Principal(r *http.Request) string {
	b, ok := r.Context().Value(accountContextKey{}).(accountBinding)
	if !ok {
		return ""
	}
	return b.current().principal
}

func (b accountBinding) request(r *http.Request) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), accountContextKey{}, b))
}

func (b accountBinding) current() accountSession {
	a := b.store
	a.mu.Lock()
	defer a.mu.Unlock()
	s, ok := a.sessions[b.key]
	if ok && !a.now().Before(s.expires) {
		delete(a.sessions, b.key)
		return accountSession{}
	}
	return s
}

func (a *Accounts) requestRetry(principal string) time.Duration {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.requests.retry(principal, 240, a.now())
}

func (b accountBinding) revoke() bool {
	a := b.store
	a.mu.Lock()
	defer a.mu.Unlock()
	s, ok := a.sessions[b.key]
	delete(a.sessions, b.key)
	return ok && a.now().Before(s.expires)
}

type accountFailure struct {
	status  int
	message string
}

var (
	accountDenied = accountFailure{401, "Check your username and password."}
	accountBusy   = accountFailure{429, "Too many attempts. Try again in one minute."}
)

// Derive outside the lock, with both per-name and concurrent work bounded.
// Checking capacity, account insertion, rotation and issuance then form one
// transaction: a refused signup cannot squat a name or revive a revoked login.
func (a *Accounts) authenticate(action, username, password string, old accountBinding, replace bool) (string, accountFailure) {
	a.mu.Lock()
	if a.hashing >= 2 || a.attempts.retry(username, 8, a.now()) != 0 {
		a.mu.Unlock()
		return "", accountBusy
	}
	a.hashing++
	row, exists := a.users[username]
	a.mu.Unlock()

	salt := row.salt
	if action == "signup" {
		rand.Read(salt[:])
	} else if !exists {
		salt = a.dummySalt
	}
	digest, err := pbkdf2.Key(sha256.New, password, salt[:], accountIterations, sha256.Size)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.hashing--
	if err != nil {
		return "", accountFailure{503, "Account store unavailable."}
	}
	if action == "login" && (subtle.ConstantTimeCompare(digest, row.digest[:]) != 1 || !exists) {
		return "", accountDenied
	}
	now := a.now()
	perUser := 0
	for key, session := range a.sessions {
		if !now.Before(session.expires) {
			delete(a.sessions, key)
		} else if session.username == username && (!replace || old.key != key) {
			perUser++
		}
	}
	if replace {
		if _, live := a.sessions[old.key]; !live {
			return "", accountDenied
		}
	}
	if perUser >= maxLocalSessions {
		return "", accountFailure{429, "Too many sessions for this account."}
	}
	if !replace && len(a.sessions) >= maxLocalSessions {
		return "", accountFailure{503, "Session limit reached."}
	}
	if action == "signup" {
		if _, taken := a.users[username]; taken {
			return "", accountFailure{409, "That username is taken. Choose another or sign in."}
		}
		if len(a.users) >= maxLocalAccounts {
			return "", accountFailure{503, "Account limit reached."}
		}
		var subject [16]byte
		rand.Read(subject[:])
		row = passwordAccount{salt: salt, digest: [sha256.Size]byte(digest), principal: "local." + hex.EncodeToString(subject[:]) + "." + username}
		a.users[username] = row
	}
	var token [32]byte
	rand.Read(token[:])
	value := base64.RawURLEncoding.EncodeToString(token[:])
	if replace {
		delete(a.sessions, old.key)
	}
	a.sessions[sha256.Sum256([]byte(value))] = accountSession{username, row.principal, now.Add(accountLifetime)}
	return value, accountFailure{}
}
