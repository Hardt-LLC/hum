package preview

import "hum/check"

// These instructions are part of the CLI, never taken from response data,
// sample files, error strings, or a handler's description of its own policy.
type condition check.Finding

var (
	inventory = condition{Code: "route_inventory", Message: "The inbox route table is missing or invalid.",
		Fix: "Restore required routes and check for duplicate or invalid method and pattern pairs before testing access."}
	samplesProblem = condition{Code: "preview_samples", Message: "The preview samples do not match the registered routes.",
		Fix: "Check JSON syntax, sample parameters and exact method and pattern keys. Use synthetic data and preserve the approved audience; expectations do not grant access."}
	stateProblem = condition{Code: "preview_state", Message: "The preview did not reach the required state.",
		Fix: "Check the failed step's response shape, sign-in and workspace setup using disposable data. Keep authentication enabled."}
	workerProblem = condition{Code: "preview_worker", Message: "The disposable worker did not return a usable result.",
		Fix: "Check that the app starts and returns a valid response in the selected preview. Do not use an old executable or a live database."}
	counterProblem = condition{Code: "counter_home", Message: "The counter home page did not return HTTP 200.",
		Fix: "Check GET / and its handler in app/src/main.rt. Keep the home page reachable in the disposable counter."}
	handlerProblem = condition{Code: "handler_mismatch", Message: "The sample did not reach the registered handler.",
		Fix: "Check route precedence, the method and sample parameters against the registered pattern. Keep request tracing enabled."}
	roleProblem = condition{Code: "role_mismatch", Message: "The expected workspace role was not established.",
		Fix: "Check invitation acceptance and role changes for the correct account and workspace before evaluating grants."}
	privateResponse = condition{Code: "private_response", Message: "The response exposed data outside the caller's scope.",
		Fix: "Scope reads to the authenticated workspace and return only fields this role may see, including in errors and nested objects."}
	workspaceScope = condition{Code: "workspace_scope", Message: "A write crossed the workspace boundary.",
		Fix: "Apply the verified workspace scope before every write, including related records. Propagate scope failures and roll back the transaction."}
	deniedWrite = condition{Code: "denied_write", Message: "A rejected operation affected stored data.",
		Fix: "Check membership and the exact method and route before any mutation. Roll back all effects on denial; changing the status alone is insufficient."}
	writeEffect = condition{Code: "write_effect", Message: "The authorized operation did not make the expected change.",
		Fix: "Check the sample input, revision and handler for the intended record in the authorized workspace. Keep the scope check enabled."}
	unexpectedAccess = condition{Code: "unexpected_access", Message: "A protected request returned a successful response instead of the required denial.",
		Fix: "Restore sign-in and workspace membership checks before the handler. Restrict workspace_access to approved method and pattern pairs with an owner-only default. Do not relax expectations."}
	accessDenied = condition{Code: "access_denied", Message: "A request expected to succeed was denied.",
		Fix: "Compare the tested role and exact method and pattern with the approved policy, workspace_access and preview.json. Confirm intent before changing any grant or expectation."}
	statusMismatch = condition{Code: "status_mismatch", Message: "The response did not match the expected HTTP status.",
		Fix: "Check the handler, input and exact denial or redirect for this caller. Do not change access rules to mask a response error."}
)

type checkFailure struct {
	finding  check.Finding
	reason   string
	expected []int
	actual   int
}

// Only fixed diagnostic text and HTTP status numbers may enter the report.
func (f *condition) require(ok bool, safeReason string) {
	if !ok {
		panic(checkFailure{finding: check.Finding(*f), reason: safeReason})
	}
}

func requireCheck(ok bool, safeReason string) { stateProblem.require(ok, safeReason) }

func (f *condition) failure(step string) Report {
	return Report{Failed: step, Findings: []check.Finding{check.Finding(*f)}}
}

func (c *checker) statusProblem(expected []int, actual int) condition {
	if c.active == nil {
		return statusMismatch
	}
	// Distinguish a successful response to a denied request from a wrong
	// denial status, a server failure, or an unrelated redirect.
	denied := expected[0] == 401 || expected[0] == 403 || expected[0] == 404 || c.actor == "signed_out"
	if denied && actual >= 200 && actual < 300 {
		return unexpectedAccess
	}
	if !denied && (actual == 401 || actual == 403) {
		return accessDenied
	}
	return statusMismatch
}
