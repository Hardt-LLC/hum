module hum/cli

go 1.25.0

require (
	golang.org/x/sys v0.47.0
	hum/check v0.0.0
	hum/packages v0.0.0
	hum/preview v0.0.0
	hum/sqlite v0.0.0
)

replace hum/check => ../check

replace hum/packages => ../packages

replace hum/preview => ../preview

replace hum/sqlite => ../../deploy/sqlite
