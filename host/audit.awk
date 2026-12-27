# Source lint, not an authorization proof. Only static messages, safe relative
# paths (checked in audit.sh) and line numbers can enter either report.
function finding(code, line, message, fix) {
    if (reported[file, line, code]++) return
    if (json) {
        reports[++count] = sprintf("{\"code\":\"%s\",\"file\":\"%s\",\"line\":%d,\"message\":\"%s\",\"fix\":\"%s\"}", code, file, line, message, fix)
    } else {
        reports[++count] = sprintf("%s:%d [%s] %s\n  Fix: %s", file, line, code, message, fix)
    }
}
function stop(reason) {
    if (json) printf "{\"ok\":false,\"error\":\"%s:%d: %s\"}\n", file, lineNo, reason
    else printf "Audit stopped: %s:%d: %s\n", file, lineNo, reason
    exit 2
}

# Preserve line numbers across comments and multiline calls. A literal is
# one token prefixed with a quote, never executable syntax or a delimiter.
function push(t, line) { word[++n] = t; at[n] = line }
function scan(s,    p, prefix) {
    while (length(s)) {
        if (block) {
            if (!match(s, /\/\*|\*\//)) return
            block += substr(s, RSTART, 2) == "/*" ? 1 : -1
            s = substr(s, RSTART + 2)
        } else if (delim != "") {
            if (raw) p = index(s, delim)
            else {
                p = match(s, /\\.|"/)
                if (p && RLENGTH == 2) {
                    value = value substr(s, 1, p + 1)
                    s = substr(s, p + 2)
                    continue
                }
            }
            if (!p) { value = value s "\n"; return }
            push("\"" value substr(s, 1, p - 1), first)
            s = substr(s, p + length(delim))
            delim = ""
        } else if (sub(/^[[:space:]]+/, "", s)) continue
        else if (s ~ /^\/\//) return
        else if (sub(/^\/\*/, "", s)) block = 1
        else if (match(s, /^b?(r#*)?"/)) {
            prefix = substr(s, 1, RLENGTH - 1)
            s = substr(s, RLENGTH + 1)
            raw = index(prefix, "r") != 0
            sub(/^b?r?/, "", prefix)
            delim = "\"" prefix
            first = lineNo
            value = ""
        } else if (sub(/^b?'(\\.|[^'\\])'/, "", s)) push("'", lineNo)
        else {
            match(s, /^([[:alnum:]_]+|::|=>|==|.)/)
            push(substr(s, 1, RLENGTH), lineNo)
            s = substr(s, RLENGTH + 1)
        }
    }
}

# Match the same ASCII words and camel/acronym boundaries as the response
# encoder and preview samples. Do not mistake an ordinary substring for a key.
function credentialWord(w, prev, before) {
    return w ~ /^(password|passwd|pwd|passphrase|passcode|passwordhash|passworddigest|hashedpassword|passwordsalt|tokens?|accesstoken|refreshtoken|authtoken|idtoken|resettoken|sessiontoken|tokenhash|jwt|bearer|csrf|xsrf|otp|totp|onetimecode|onetimepassword|secrets?|secretkey|clientsecret|credentials?|apikey|accesskey|authkey|privatekey|signingkey|sessionkey|sessionid|authorization|cookies?|setcookie)$/ ||
        (w == "key" && prev ~ /^(api|access|auth|private|signing|session)$/) || (w == "id" && prev == "session") ||
        (w == "code" && (prev == "onetime" || (before == "one" && prev == "time")))
}
function credential(name,    component,i,start,w,prev,before) {
    while (match(name, /[a-zA-Z]+/)) {
        component = substr(name, RSTART, RLENGTH)
        name = substr(name, RSTART + RLENGTH)
        if (credentialWord(tolower(component), prev, before)) return 1
        start = 1
        for (i = 2; i <= length(component) + 1; i++) {
            if (i <= length(component) && !(substr(component,i,1) ~ /[A-Z]/ && (substr(component,i-1,1) ~ /[a-z]/ || substr(component,i+1,1) ~ /[a-z]/))) continue
            w = tolower(substr(component, start, i-start))
            if (credentialWord(w, prev, before)) return 1
            before = prev; prev = w; start = i
        }
    }
    return 0
}
function credentialValue(value,    lower) {
    lower = tolower(value)
    return lower ~ /(^|[^a-z0-9_])bearer[ \t]+[a-z0-9._~+\/-]+=*[ \t]*(\r|\n|$)/ ||
        lower ~ /-----begin ([a-z0-9]+ )*private key( block)?-----/ ||
        value ~ /:\/\/[^[:space:]:\/?#@]*:[^[:space:]\/?#@]+@[^[:space:]\/?#@]/ ||
        value ~ /(^|[^a-zA-Z0-9_])eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/
}
function literalAssignment(i,    j) {
    j = i + 1
    if (word[j] == "mut") j++
    if (!credential(word[j])) return 0
    j++
    if (word[j] == ":") while (j <= n && word[j] !~ /^(=|;|\{|\})$/) j++
    if (word[j] != "=") return 0
    j++
    if (word[j] == "String" && word[j+1] == "::" && word[j+2] == "from" && word[j+3] == "(") j += 4
    return word[j] ~ /^"./
}
function callEnd(open,    i, depth) {
    for (i = open; i <= n; i++) {
        if (word[i] == "(") depth++
        if (word[i] == ")" && --depth == 0) return i
    }
    return n + 1
}
function requestData(i) {
    return word[i] ~ /^(req|request)$/ && word[i+1] == "." && word[i+2] ~ /^(json|form|body|text|query)$/ && word[i+3] == "("
}
# A format string can capture a variable without another argument.
function capturesCredential(format,    name) {
    gsub(/\{\{/, "", format)
    while (match(format, /\{[[:alpha:]_][[:alnum:]_]*[:}]/)) {
        name = substr(format, RSTART+1, RLENGTH-2)
        format = substr(format, RSTART+RLENGTH)
        if (credential(name)) return 1
    }
    return 0
}
function checkLog(start,    j, end) {
    end = callEnd(start+2)
    for (j = start+3; j < end; j++) {
        if (requestData(j) || (word[j] ~ /^[[:alpha:]_]/ && credential(word[j])) ||
            (word[j] ~ /^"/ && capturesCredential(word[j]))) {
            finding("sensitive-log", at[start], "A log call includes request data or a credential.", "Log the request ID and status instead of inputs or secrets.")
            return
        }
    }
}
function checkReply(start,    j, end, k) {
    end = callEnd(start+3)
    for (j = start+4; j < end; j++) {
        if (word[j] == "." && word[j+1] == "encode" && word[j+2] == "(")
            finding("encoded-response", at[start], "Pre-encoded data bypasses JSON field filtering.", "Pass an explicit public object to Response::json or Response::json_for_form without calling encode().")
        if (word[j-1] == "," && requestData(j)) {
            k = callEnd(j+3) + 1
            while (word[k] == "." && word[k+1] ~ /^(clone|cloned|unwrap|expect|unwrap_or|unwrap_or_default|to_owned)$/ && word[k+2] == "(") k = callEnd(k+2) + 1
            if (k == end || word[k] == ",")
                finding("request-echo", at[start], "The reply echoes the request payload.", "Bind the input and return only the public fields this caller needs.")
        }
    }
}

# Check the starter's three distinct safeguards in their own functions. A
# scope set during invitation acceptance must not satisfy the read guard.
function inspect(    i,t,fn,depth,main,access,auth,guard,owner,scope) {
    for (i = 1; i <= n; i++) {
        t = word[i]
        if ((t ~ /^(let|const|static)$/ && literalAssignment(i)) ||
            (t ~ /^"/ && credentialValue(substr(t,2))))
            finding("hardcoded-credential", at[i], "A credential appears to be embedded in the source.", "Remove it, rotate any real value, and use a private runtime credential outside the project.")
        if (t ~ /^(e?print(ln)?|dbg)$/ && word[i+1] == "!" && word[i+2] == "(") checkLog(i)
        if (t == "Response" && word[i+1] == "::" && word[i+2] ~ /^(json|json_for_form|text|error)$/ && word[i+3] == "(") checkReply(i)
        if (t == "query" && word[i-1] == "." && word[i+1] == "(" &&
            tolower(word[i+2]) ~ /^"[[:space:]]*select[[:space:]]+((distinct|all)[[:space:]]+)?([[:alnum:]_]+\.)?\*/)
            finding("wildcard-select", at[i+2], "A query reads every column, including future private fields.", "Name only the columns this operation needs. Keep COUNT(*) for counts.")

        if (file != pkg "/src/main.rt") continue
        if (!depth && t == "fn") {
            fn = word[i+1]
            if (fn == "main") main = at[i]
            if (fn == "workspace_access") access = at[i]
            if (fn == "authorize_workspace") auth = at[i]
        }
        if (t == "{") depth++
        if (t == "}" && --depth == 0) fn = ""
        if (fn == "main" && depth == 1 && t == "provide_route" && word[i-1] == "." &&
            word[i+1] == "(" && word[i+2] == "\"workspace" && word[i+3] == "," && word[i+4] == "authorize_workspace") guard = 1
        if (fn == "workspace_access" && t == "_" && word[i+1] == "=>" &&
            word[i+2] == "Access" && word[i+3] == "::" && word[i+4] == "Owner") owner = 1
        if (fn == "authorize_workspace" && depth == 1 && t == "scope_workspace" && word[i-1] == "." &&
            word[i+1] == "(" && word[i+2] == "\"triage_workspaces" && word[callEnd(i+1)+1] == "?") scope = 1
    }
    if (file == pkg "/src/main.rt" && (triage || (access && auth))) {
        if (!guard) finding("triage-guard", main ? main : 1, "Missing Triage root workspace check.", "Restore provide_route with the workspace key and authorize_workspace on the root router.")
        if (!owner) finding("triage-owner", access ? access : 1, "New routes may no longer be owner-only.", "Restore the Access::Owner fallback in workspace_access. Grant only exact method and route pairs.")
        if (!scope) finding("triage-scope", auth ? auth : 1, "Missing Triage row scope in the membership check.", "Call db.scope_workspace for triage_workspaces with the verified workspace ID and propagate failure with ?.")
    }
}

BEGIN {
    for (f = 1; f < ARGC; f++) {
        file = ARGV[f]
        n = lineNo = 0
        split("", word); split("", at)
        while ((result = (getline text < file)) > 0) { lineNo++; scan(text) }
        close(file)
        if (result < 0) stop("Source could not be read.")
        if (block || delim != "") stop("Unterminated comment or string. Finish the source and rerun ./hum audit.")
        inspect()
    }
    if (json) {
        printf "{\"ok\":%s,\"package\":\"%s\",\"files\":%d,\"findings\":[", (count ? "false" : "true"), pkg, ARGC - 1
        for (i = 1; i <= count; i++) printf "%s%s", (i > 1 ? "," : ""), reports[i]
        print "]}"
    } else {
        for (i = 1; i <= count; i++) print reports[i]
        printf "Source audit: %s, %d file(s), %d finding(s). Runtime access not tested.\n", pkg, ARGC - 1, count
    }
    exit (count ? 1 : 0)
}
