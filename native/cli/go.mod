module hum/cli

go 1.25.0

require (
	golang.org/x/sys v0.47.0
	hum/sqlite v0.0.0
)

replace hum/sqlite => ../../deploy/sqlite
