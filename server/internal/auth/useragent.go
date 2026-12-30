package auth

import "regexp"

var appUserAgentFormat = regexp.MustCompile(`^Runer/[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5} \((windows|linux|macos|ios|android)\)$`)

// appUserAgent is a login's User-Agent if it is exactly what the app sends
// (E2EE §3.4), else nil: whatever else a client says about itself isn't
// kept. Informational only: nothing may be decided on it.
func appUserAgent(s string) *string {
	if !appUserAgentFormat.MatchString(s) {
		return nil
	}
	return &s
}
