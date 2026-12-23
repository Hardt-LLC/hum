module hum/edge

go 1.25.0

require (
	github.com/aws/aws-sdk-go-v2 v1.51.2
	github.com/coreos/go-oidc/v3 v3.22.0
	github.com/go-jose/go-jose/v4 v4.1.8
	golang.org/x/crypto v0.55.0
	golang.org/x/oauth2 v0.36.0
	golang.org/x/sys v0.47.0
	hum/cli v0.0.0
)

require github.com/aws/smithy-go v1.32.0 // indirect

replace hum/cli => ../cli

replace hum/sqlite => ../../deploy/sqlite
