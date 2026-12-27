package toolchain

// Built by native/toolchain/kit from the checked Triage dependency graph.
// Pin the upload before decompression and the raw read-only disk before boot.
const (
	kitRelease = "v0.1.0-alpha.36"
	kitBytes   = 745673837
	kitDigest  = "2deb00583bf8117a899e9ca37efb21f54c94f4cc7abb4bad7164d0288f991d80"
	diskBytes  = 3471421440
	diskDigest = "a586f8d34d51d6b2dba29bdb55dba17e91a686109719f42f4503629ac4284942"

	// LibraryDigest is the hash of the sorted lib/hum SHA-256 manifest.
	LibraryDigest = "838bdf99dc214a6e388d5f22649d05c9a3671ce9a5ce177f193a8da2443e5f58"
)
