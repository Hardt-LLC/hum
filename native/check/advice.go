package check

import "strings"

// Match compiler headers only. Never include identifiers, inferred types,
// compiler notes or the contents of an expression in either output field.
func compilerFinding(header string) Finding {
	has := func(s string) bool { return strings.Contains(header, s) }
	var code, message, fix string
	switch {
	case has("doesn't implement") && has("Bind"):
		code, message, fix = "binding", "Handler input cannot be bound.", "Compare path, query and body fields with the handler input. Use ApiInput or implement Bind."
	case has("doesn't implement") && has("ApiValue"):
		code, message, fix = "api_value", "The response has no API representation.", "Use supported fields and an ApiObject response type."
	case has("no method"), has("doesn't have the method"):
		code, message, fix = "method", "The method is unavailable.", "Check the receiver type, method spelling and imported traits."
	case has("visible field"), has("a field here is private"), has("some fields are missing"):
		code, message, fix = "field", "A field is missing or private.", "Compare the fields and visibility with the struct or model declaration."
	case has("no file was read for this module"), has("can't read "):
		code, message, fix = "module", "A source module could not be loaded.", "Check the mod declaration, filename and permissions. Restore missing app sources."
	case has("in scope"), has("unresolved"), header == "name resolution error":
		code, message, fix = "name_resolution", "A name could not be resolved.", "Check spelling, imports, module visibility and BUILD.bazel dependencies."
	case has("live long enough"):
		code, message, fix = "lifetime", "A reference outlives its source.", "Keep the borrow inside the source lifetime or return owned data."
	case has("borrow"), has("moved"), has("can't be dropped"), header == "ownership error":
		code, message, fix = "ownership", "A value cannot be moved or borrowed here.", "End conflicting borrows and check the last use before moving or mutating the value."
	case has("proof"), has("precondition"), has("postcondition"), has("default_tactic"), has("its tactic"), has("goal ") && has(" is false"):
		code, message, fix = "proof", "A proof obligation failed.", "Check the contract and its callers. Supply the missing guard, invariant or proof; do not disable verification."
	case has("type annotation"):
		code, message, fix = "type_annotation", "Type inference needs more information.", "Annotate the binding or closure parameter with its intended type."
	case has("this call takes"):
		code, message, fix = "argument_count", "The call has the wrong number of arguments.", "Compare the number and order of arguments with the function declaration."
	case has("delimiter"), has("never closed"), has("no `;`"), header == "syntax error":
		code, message, fix = "syntax", "The source could not be parsed.", "Inspect the marked token and preceding declaration for an unmatched delimiter or missing separator."
	case has("expected `") && has("`, found `"), header == "type mismatch":
		code, message, fix = "type_mismatch", "An expression has the wrong type.", "Compare the expression with its parameter or return type, including references and ownership."
	case has("expected"), has("type"):
		code, message, fix = "syntax_or_type", "Unexpected syntax or type.", "Check the expression and preceding declaration against the expected syntax and type."
	default:
		code, message, fix = "compiler_error", "Rattle rejected the program.", "Inspect the reported declaration and its dependencies. Keep raw compiler output private."
	}
	return Finding{Code: code, Message: message, Fix: fix}
}
