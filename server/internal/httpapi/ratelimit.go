package httpapi

import (
	"math"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

// Rate is a token bucket: Burst attempts at once, then one more per Every.
type Rate struct {
	Burst int
	Every time.Duration
}

// RatePair limits an endpoint class per email and per client IP.
type RatePair struct {
	Email Rate
	IP    Rate
}

// maxBuckets bounds the limiter's memory. When it is reached and nothing can
// be evicted, new keys are refused (fail closed).
const maxBuckets = 200_000

type bucket struct {
	tokens float64
	last   time.Time
	fullAt time.Time // when the bucket is full again and can be forgotten
}

// rateLimiter is an in-memory, per-process limiter. State is lost on restart,
// which only ever makes it more lenient for a moment.
type rateLimiter struct {
	mu        sync.Mutex
	now       func() time.Time
	buckets   map[string]*bucket
	lastSweep time.Time
}

func newRateLimiter(now func() time.Time) *rateLimiter {
	return &rateLimiter{now: now, buckets: map[string]*bucket{}, lastSweep: now()}
}

// allow takes one token for key. When refused it reports how long to wait.
func (l *rateLimiter) allow(key string, rate Rate) (bool, time.Duration) {
	if rate.Burst <= 0 || rate.Every <= 0 {
		return true, 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if now.Sub(l.lastSweep) >= time.Minute || len(l.buckets) >= maxBuckets {
		for k, b := range l.buckets {
			if !now.Before(b.fullAt) {
				delete(l.buckets, k)
			}
		}
		l.lastSweep = now
	}

	b := l.buckets[key]
	if b == nil {
		if len(l.buckets) >= maxBuckets {
			return false, time.Minute
		}
		b = &bucket{tokens: float64(rate.Burst), last: now}
		l.buckets[key] = b
	} else if elapsed := now.Sub(b.last); elapsed > 0 {
		b.tokens = math.Min(float64(rate.Burst), b.tokens+float64(elapsed)/float64(rate.Every))
		b.last = now
	}

	if b.tokens < 1 {
		return false, time.Duration((1 - b.tokens) * float64(rate.Every))
	}
	b.tokens--
	b.fullAt = now.Add(time.Duration((float64(rate.Burst) - b.tokens) * float64(rate.Every)))
	return true, 0
}

func rateLimited(wait time.Duration) *apiError {
	secs := int(math.Ceil(wait.Seconds()))
	if secs < 1 {
		secs = 1
	}
	return &apiError{status: http.StatusTooManyRequests, code: "rate_limited", message: "too many attempts; retry later", retryAfter: secs}
}

// limitIP applies the per-IP limit of an endpoint class.
func (a *api) limitIP(r *http.Request, class string, rate Rate) error {
	if ok, wait := a.rl.allow(class+"|ip|"+a.clientIP(r), rate); !ok {
		return rateLimited(wait)
	}
	return nil
}

// limitEmail applies the per-email limit of an endpoint class.
func (a *api) limitEmail(class, email string, rate Rate) error {
	if ok, wait := a.rl.allow(class+"|email|"+email, rate); !ok {
		return rateLimited(wait)
	}
	return nil
}

// clientIP is the address used for rate limiting. X-Forwarded-For is only
// honoured when the operator declared a trusted proxy, and then only its last
// entry: the one appended by that proxy, which a client cannot forge. IPv6
// clients are grouped by /64.
func (a *api) clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if a.trustProxy {
		if xff := r.Header.Values("X-Forwarded-For"); len(xff) > 0 {
			parts := strings.Split(xff[len(xff)-1], ",")
			last := strings.TrimSpace(parts[len(parts)-1])
			if _, err := netip.ParseAddr(last); err == nil {
				host = last
			}
		}
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}
	addr = addr.Unmap().WithZone("")
	if addr.Is6() {
		if p, err := addr.Prefix(64); err == nil {
			return p.Masked().Addr().String()
		}
	}
	return addr.String()
}
