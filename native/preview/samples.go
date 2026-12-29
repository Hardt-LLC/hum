package preview

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"unicode/utf8"
)

type object = map[string]any

var invalidSamples = errors.New("invalid preview samples")

// Walk from the filesystem root or trusted working directory without accepting
// a linked component. Pin each observed directory before resolving the next.
func sampleRoot(pkg string) (*os.Root, error) {
	if pkg == "" {
		return nil, invalidSamples
	}
	base := "."
	if filepath.IsAbs(pkg) {
		base = "/"
	}
	root, err := os.OpenRoot(base)
	if err != nil {
		return nil, invalidSamples
	}
	for part := range strings.SplitSeq(pkg, "/") {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			root.Close()
			return nil, invalidSamples
		}
		info, err := root.Lstat(part)
		if err != nil || !info.IsDir() {
			root.Close()
			return nil, invalidSamples
		}
		next, err := root.OpenRoot(part)
		root.Close()
		if err != nil {
			return nil, invalidSamples
		}
		opened, err := next.Stat(".")
		if err != nil || !os.SameFile(info, opened) {
			next.Close()
			return nil, invalidSamples
		}
		root = next
	}
	return root, nil
}

const sampleLimit = 65536

// Inspect and read the same regular file under the pinned directory.
// Nonblocking open also covers a FIFO substituted during open.
func readSamples(pkg string) (object, error) {
	root, err := sampleRoot(pkg)
	if err != nil {
		return nil, invalidSamples
	}
	defer root.Close()
	const name = "preview.json"
	info, err := root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return object{}, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() > sampleLimit {
		return nil, invalidSamples
	}
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, invalidSamples
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || !opened.Mode().IsRegular() {
		return nil, invalidSamples
	}
	text, err := io.ReadAll(io.LimitReader(f, sampleLimit+1))
	if err != nil || len(text) > sampleLimit {
		return nil, invalidSamples
	}
	return sampleObject(text)
}

func sampleObject(text []byte) (object, error) {
	if !utf8.Valid(text) || !validEscapes(text) {
		return nil, invalidSamples
	}
	dec := json.NewDecoder(bytes.NewReader(bytes.TrimPrefix(text, []byte("\xef\xbb\xbf"))))
	v, err := sampleValue(dec, 0)
	m, ok := v.(object)
	if !ok || err != nil {
		return nil, invalidSamples
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, invalidSamples
	}
	return m, nil
}

// encoding/json would otherwise silently replace an unpaired surrogate.
func validEscapes(s []byte) bool {
	for i := 0; i < len(s); i++ {
		if s[i] != '\\' {
			continue
		}
		i++
		if i >= len(s) || s[i] != 'u' {
			continue
		}
		if i+4 >= len(s) {
			return false
		}
		n, err := strconv.ParseUint(string(s[i+1:i+5]), 16, 16)
		if err != nil {
			return false
		}
		i += 4
		if n < 0xd800 || n > 0xdfff {
			continue
		}
		if n > 0xdbff || i+6 >= len(s) || s[i+1] != '\\' || s[i+2] != 'u' {
			return false
		}
		n, err = strconv.ParseUint(string(s[i+3:i+7]), 16, 16)
		if err != nil || n < 0xdc00 || n > 0xdfff {
			return false
		}
		i += 6
	}
	return true
}

// Samples are data-only objects. Decode keys before detecting duplicates;
// counting raw spellings or decoding into a map first loses this evidence.
func sampleValue(d *json.Decoder, depth int) (any, error) {
	if depth > 32 {
		return nil, invalidSamples
	}
	t, err := d.Token()
	if err != nil {
		return nil, invalidSamples
	}
	if t == json.Delim('[') {
		// No sample field accepts an array. Consume it without coercion; keep
		// the type so binding can report the offending registered route.
		for d.More() {
			if _, err := sampleValue(d, depth+1); err != nil {
				return nil, err
			}
		}
		end, err := d.Token()
		if err != nil || end != json.Delim(']') {
			return nil, invalidSamples
		}
		return []any{}, nil
	}
	if t != json.Delim('{') {
		return t, nil
	}
	m := object{}
	for d.More() {
		key, err := d.Token()
		k, ok := key.(string)
		if err != nil || !ok {
			return nil, invalidSamples
		}
		if _, seen := m[k]; seen {
			return nil, invalidSamples
		}
		v, err := sampleValue(d, depth+1)
		if err != nil {
			return nil, err
		}
		m[k] = v
	}
	end, err := d.Token()
	if err != nil || end != json.Delim('}') {
		return nil, invalidSamples
	}
	return m, nil
}

var (
	reservedID = regexp.MustCompile(`(?i)^(?:(?:team|workspace|issue)(?:_?id)?|session)$`)
	credWord   = regexp.MustCompile(`^(?:password|passwd|pwd|passphrase|passcode|passwordhash|passworddigest|hashedpassword|passwordsalt|tokens?|accesstoken|refreshtoken|authtoken|idtoken|resettoken|sessiontoken|tokenhash|jwt|bearer|csrf|xsrf|otp|totp|onetimecode|onetimepassword|secrets?|secretkey|clientsecret|credentials?|apikey|accesskey|authkey|privatekey|signingkey|sessionkey|sessionid|authorization|cookies?|setcookie)$`)
	components = regexp.MustCompile(`[A-Za-z]+`)
	credValue  = regexp.MustCompile(`(?im)(?:^|[^a-z0-9_])bearer[ \t]+[a-z0-9._~+/\-]+=*[ \t]*\r?$|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----`)
	credURL    = regexp.MustCompile(`://[^\s:/?#@]*:[^\s/?#@]+@[^\s/?#@]`)
	credJWT    = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`)
	paramValue = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$`)
	fieldName  = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	badPattern = regexp.MustCompile(`[?#%\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]`)
)

func credentialPart(word, prev, before string) bool {
	if credWord.MatchString(word) || word == "id" && prev == "session" || word == "code" && (prev == "onetime" || prev == "time" && before == "one") {
		return true
	}
	if word == "key" {
		switch prev {
		case "api", "access", "auth", "private", "signing", "session":
			return true
		}
	}
	return false
}

func reservedField(key string) bool {
	if reservedID.MatchString(key) {
		return true
	}
	prev, before := "", ""
	for _, component := range components.FindAllString(key, -1) {
		if credentialPart(strings.ToLower(component), prev, before) {
			return true
		}
		// Split camel case, including acronym boundaries in e.g. myAPIKey.
		for i := 0; i < len(component); {
			j := i + 1
			for j < len(component) {
				upper := component[j] <= 'Z'
				if upper && (component[j-1] >= 'a' || j+1 < len(component) && component[j+1] >= 'a') {
					break
				}
				j++
			}
			word := strings.ToLower(component[i:j])
			if credentialPart(word, prev, before) {
				return true
			}
			before, prev, i = prev, word, j
		}
	}
	return false
}

func hasCredential(s string) bool {
	// JavaScript's multiline $ includes CR and Unicode line separators.
	if strings.ContainsAny(s, "\r\u2028\u2029") {
		s = strings.Map(func(r rune) rune {
			switch r {
			case '\r', '\u2028', '\u2029':
				return '\n'
			}
			return r
		}, s)
	}
	return credValue.MatchString(s) || credURL.MatchString(s) || credJWT.MatchString(s)
}

func safePattern(s string) bool {
	if !utf8.ValidString(s) || !strings.HasPrefix(s, "/") || strings.HasPrefix(s, "//") || badPattern.MatchString(s) {
		return false
	}
	for part := range strings.SplitSeq(s, "/") {
		if part == "." || part == ".." {
			return false
		}
	}
	return true
}

func encodeLiteral(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := range len(s) {
		c := s[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			if b.Len() != 0 {
				b.WriteByte(c)
			}
			continue
		}
		if b.Len() == 0 {
			b.Grow(len(s) + 2)
			b.WriteString(s[:i])
		}
		b.WriteByte('%')
		b.WriteByte(hex[c>>4])
		b.WriteByte(hex[c&15])
	}
	if b.Len() == 0 {
		return s
	}
	return b.String()
}

func workspacePath(pattern string, team, issue int64, fields object) (string, bool) {
	if !safePattern(pattern) {
		return "", false
	}
	parts := strings.Split(pattern, "/")
	seenTeam := false
	used := make(map[string]bool, len(fields))
	for i, p := range parts {
		switch {
		case p == ":team":
			parts[i] = strconv.FormatInt(team, 10)
			seenTeam = true
		case p == ":issue":
			parts[i] = strconv.FormatInt(issue, 10)
		case strings.HasPrefix(p, ":"):
			key := p[1:]
			v, ok := fields[key].(string)
			if key == "" || reservedField(key) || !ok || used[key] || !paramValue.MatchString(v) || hasCredential(v) {
				return "", false
			}
			used[key] = true
			parts[i] = v
		default:
			parts[i] = encodeLiteral(p)
		}
	}
	if !seenTeam || len(used) != len(fields) {
		return "", false
	}
	return strings.Join(parts, "/"), true
}

type sampleBody struct{ contentType, body string }

func safeInteger(v any) (int64, bool) {
	n, ok := v.(float64)
	if !ok || math.Abs(n) > (1<<53)-1 || math.Trunc(n) != n {
		return 0, false
	}
	return int64(n), true
}

func sampleWrite(pattern string, team, issue int64, value any) (string, sampleBody, bool) {
	m, ok := value.(object)
	if !ok {
		return "", sampleBody{}, false
	}
	var params object
	var body sampleBody
	for k, v := range m {
		switch k {
		case "params":
			params, ok = v.(object)
			if !ok {
				return "", sampleBody{}, false
			}
		case "form", "json":
			fields, ok := v.(object)
			if !ok || body.contentType != "" {
				return "", sampleBody{}, false
			}
			for key, val := range fields {
				if !fieldName.MatchString(key) || reservedField(key) {
					return "", sampleBody{}, false
				}
				if s, ok := val.(string); ok {
					if strings.IndexByte(s, 0) >= 0 || hasCredential(s) {
						return "", sampleBody{}, false
					}
					continue
				}
				if k == "form" {
					return "", sampleBody{}, false
				}
				switch val.(type) {
				case nil, bool:
				default:
					if _, ok := safeInteger(val); !ok {
						return "", sampleBody{}, false
					}
				}
			}
			body = encodeBody(fields, k == "form")
		default:
			return "", sampleBody{}, false
		}
	}
	target, ok := workspacePath(pattern, team, issue, params)
	return target, body, ok
}

func encodeBody(fields object, form bool) sampleBody {
	if !form {
		data, err := json.Marshal(fields)
		requireCheck(err == nil, "")
		return sampleBody{"application/json", string(data)}
	}
	values := make(url.Values, len(fields))
	for k, val := range fields {
		var s string
		switch v := val.(type) {
		case string:
			s = v
		case int:
			s = strconv.Itoa(v)
		default:
			requireCheck(false, "")
		}
		values.Set(k, s)
	}
	return sampleBody{"application/x-www-form-urlencoded", values.Encode()}
}
