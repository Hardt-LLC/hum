package preview

import (
	"encoding/json"
	"html"
	"io"
	"net/url"
	"regexp"
	"strings"
)

// Reserve this prefix for invented staff-only values. A value copied into an
// innocent-looking field, page or redirect must still trip the sample check.
const privateMarker = "hum-private-"
const noteName = `(?:internal|private|staff|admin)(?:[ _-]*only)?[ _-]*(?:note|memo)s?`

var (
	address   = regexp.MustCompile(`[\pL\pN_.+%-]+@[\pL\pN][\pL\pN-]*(?:\.[\pL\pN][\pL\pN-]*)+`)
	noteKey   = regexp.MustCompile(`(?i)^` + noteName + `$`)
	noteLabel = regexp.MustCompile(`(?i)\b` + noteName + `["']?\s*[:=]`)

	privateEmail = condition{Code: "private_email", Message: "A non-administrative response exposed an email address.",
		Fix: "Return an account ID or a display name instead. Check nested fields, links and redirects. Do not print the address or widen access."}
	privateNote = condition{Code: "private_note", Message: "A response exposed a staff note or a marked private sample.",
		Fix: "Remove staff-only values from the query, response and redirects for this caller. Keep the private marker in test data and do not echo its value."}
	privacyUnchecked = condition{Code: "privacy_unchecked", Message: "The preview could not inspect a JSON response.",
		Fix: "Return one valid JSON value with at most 64 nested containers. Correct the response before publishing."}
)

func inspectText(text string) {
	if strings.Contains(text, "&") {
		text = html.UnescapeString(text)
	}
	if strings.Contains(text, "%") {
		if decoded, err := url.PathUnescape(text); err == nil {
			text = decoded
		}
	}
	if strings.Contains(text, "@") && address.MatchString(text) {
		privateEmail.require(false, privateEmail.Message)
	}
	if strings.Contains(text, privateMarker) || strings.ContainsAny(text, ":=") && noteLabel.MatchString(text) {
		privateNote.require(false, privateNote.Message)
	}
}

// Read every occurrence, including repeated keys that decoding into a map
// would discard. Never include parser errors, object keys or values in a report.
func responseToken(d *json.Decoder) any {
	token, err := d.Token()
	privacyUnchecked.require(err == nil, privacyUnchecked.Message)
	return token
}

func inspectValue(d *json.Decoder, depth int, note bool) {
	switch value := responseToken(d).(type) {
	case json.Delim:
		privacyUnchecked.require(depth < 64, privacyUnchecked.Message)
		for d.More() {
			childNote := note
			if value == '{' {
				key, ok := responseToken(d).(string)
				privacyUnchecked.require(ok, privacyUnchecked.Message)
				inspectText(key)
				childNote = note || noteKey.MatchString(key)
			}
			inspectValue(d, depth+1, childNote)
		}
		responseToken(d) // Decoder enforces matching delimiters.
	case string:
		privateNote.require(!note || strings.TrimSpace(value) == "", privateNote.Message)
		inspectText(value)
	}
}

func (c *checker) checkPrivacy(r ProbeResult) {
	// Staff may legitimately see pending invitations and billing records in
	// their own workspace. No denial, including a manager's, gets this exemption.
	if r.Status < 400 && (c.actor == "owner" || c.actor == "manager") {
		return
	}
	inspectText(r.Header.Get("Location"))
	if r.Status == 204 {
		return
	}
	kind, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	body := strings.TrimSpace(r.Body)
	// A custom handler can also send pre-encoded JSON as plain text.
	if strings.EqualFold(kind, "application/json") || len(body) > 0 && (body[0] == '{' || body[0] == '[') && json.Valid([]byte(body)) {
		d := json.NewDecoder(strings.NewReader(body))
		d.UseNumber()
		inspectValue(d, 0, false)
		_, err := d.Token()
		privacyUnchecked.require(err == io.EOF, privacyUnchecked.Message)
		return
	}
	inspectText(body)
}
