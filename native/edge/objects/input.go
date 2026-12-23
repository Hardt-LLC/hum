package objects

import (
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxEnvelope = 16 << 10

func safeName(s string) bool {
	return len(s) > 0 && len(s) <= 255 && utf8.ValidString(s) && s != "." && s != ".." && strings.TrimSpace(s) == s && !strings.ContainsAny(s, `/\`) && strings.IndexFunc(s, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) < 0
}

func mediaType(value string) (string, map[string]string, error) {
	if value == "" {
		return binaryType, nil, nil
	}
	mt, params, err := mime.ParseMediaType(value)
	a, b, ok := strings.Cut(mt, "/")
	if err != nil || len(mt) > 127 || !ok || a == "" || b == "" || strings.Contains(mt, "*") {
		return "", nil, unsupported
	}
	return mt, params, nil
}

type counted struct {
	io.Reader
	bytes int64
}

func (r *counted) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	r.bytes += int64(n)
	return n, err
}

type input struct {
	name, contentType string
	wire              counted
	body              io.Reader
	form              *multipart.Reader
	envelope          *io.LimitedReader
	declared          int64
}

func readInput(w http.ResponseWriter, r *http.Request) (*input, error) {
	if len(r.Header.Values("Content-Type")) > 1 || len(r.Header.Values("Content-Disposition")) > 1 || len(r.Header.Values("Content-Encoding")) != 0 {
		return nil, unsupported
	}
	mt, params, err := mediaType(r.Header.Get("Content-Type"))
	if err != nil {
		return nil, err
	}
	form := mt == "multipart/form-data"
	budget := int64(maxPayload)
	if form {
		budget += maxEnvelope
	}
	if r.ContentLength > budget {
		return nil, tooLarge
	}
	in := &input{name: "upload.bin", contentType: mt, declared: r.ContentLength, wire: counted{Reader: http.MaxBytesReader(w, r.Body, budget)}}
	in.body = &in.wire
	if !form {
		if strings.HasPrefix(mt, "multipart/") {
			return nil, unsupported
		}
		if cd := r.Header.Get("Content-Disposition"); cd != "" {
			kind, p, e := mime.ParseMediaType(cd)
			if e != nil || kind != "attachment" || !safeName(p["filename"]) {
				return nil, badInput
			}
			in.name = p["filename"]
		}
		return in, nil
	}
	boundary := params["boundary"]
	if len(boundary) == 0 || len(boundary) > 70 || strings.TrimSpace(boundary) != boundary || strings.IndexFunc(boundary, func(c rune) bool { return c < 32 || c > 126 }) >= 0 {
		return nil, badInput
	}
	// NextRawPart otherwise allows up to 10 MiB of headers. Bound its first
	// read separately, then let the part's payload stream through the same reader.
	in.envelope = &io.LimitedReader{R: &in.wire, N: maxEnvelope}
	in.form = multipart.NewReader(in.envelope, boundary)
	p, err := in.form.NextRawPart()
	if err != nil {
		return nil, inputError(err)
	}
	cd := p.Header.Values("Content-Disposition")
	if len(cd) != 1 || len(p.Header.Values("Content-Type")) > 1 {
		return nil, badInput
	}
	for h := range p.Header {
		if h != "Content-Type" && h != "Content-Disposition" {
			return nil, badInput
		}
	}
	kind, values, err := mime.ParseMediaType(cd[0])
	if err != nil || kind != "form-data" || values["name"] != "file" || !safeName(values["filename"]) {
		return nil, badInput
	}
	in.name = values["filename"]
	in.contentType, _, err = mediaType(p.Header.Get("Content-Type"))
	if err != nil {
		return nil, err
	}
	in.envelope.N = budget + 1
	in.body = p
	return in, nil
}
func inputError(err error) error {
	var limit *http.MaxBytesError
	if errors.As(err, &limit) {
		return tooLarge
	}
	return badInput
}

type clientBody struct{ io.Reader }

func (b clientBody) Read(p []byte) (int, error) {
	n, err := b.Reader.Read(p)
	if err != nil && err != io.EOF {
		err = inputError(err)
	}
	return n, err
}
func (in *input) copyTo(dst io.Writer) (int64, error) {
	n, err := io.Copy(dst, io.LimitReader(clientBody{in.body}, maxPayload+1))
	if n > maxPayload {
		return 0, tooLarge
	}
	if err != nil {
		return 0, err
	}
	if in.form != nil {
		in.envelope.N = maxEnvelope
		if _, err = in.form.NextRawPart(); err != io.EOF {
			return 0, inputError(err)
		}
		// MIME permits an epilogue. Consume it under the same wire budget so
		// early final boundaries cannot hide a truncated or oversized request.
		if _, err = io.Copy(io.Discard, &in.wire); err != nil {
			return 0, inputError(err)
		}
		if in.wire.bytes-n > maxEnvelope {
			return 0, tooLarge
		}
	}
	if in.declared >= 0 && in.wire.bytes != in.declared {
		return 0, badInput
	}
	return n, nil
}
