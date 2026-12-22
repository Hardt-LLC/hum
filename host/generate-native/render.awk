# Both entry points pass validated ASCII identifiers. Defaults/SQL are data,
# never template substitutions or shell code.
function prepare(list,    bytes,i,parts) {
    n = split(list, fields, " "); text = 0; names = ""; filters = ""; bytes = 64; encoded = ""
    for (i = 1; i <= n; i++) {
        split(fields[i], parts, ":")
        name[i] = parts[1]; type[i] = parts[2]; parent[i] = parts[3]
        names = names (i == 1 ? "" : ", ") "\"" name[i] "\""
        if (type[i] == "ref") filters = filters ", \"" name[i] "\""
        bytes += (length(name[i]) > 3 ? length(name[i]) : 3) + 6 + (type[i] == "text" ? 1200 : 16)
        if (type[i] == "text") {
            encoded = encoded ", \"json." name[i] "\""
            text = 1
        }
    }
    # Bound lookahead plus a fully populated joined parent below 64 KiB.
    if (filters != "") bytes += 15100
    page = int(60000 / bytes) - 1
    if (page > 64) page = 64
}
# Insert expressions verbatim: awk replacement strings reinterpret & and backslashes.
function inject(line, marker, value,    at) {
    at = index(line, marker)
    return at ? substr(line, 1, at - 1) value substr(line, at + length(marker)) : line
}
function expand(line, i,    f,t,col,check,readfield,todb,tojson,schema,lo,wire,display) {
    f = name[i]; t = type[i]; col = "field_" f
    if (t == "text") {
        check = "length(" col ") BETWEEN 1 AND 200 AND " col " = CAST(" col " AS TEXT)"
        readfield = "f.text(\"" f "\", 200)?.to_string()"
        tojson = "Json::String(self." f ")"; schema = "String"
    } else if (t == "bool") {
        check = col " IN (0,1)"
        readfield = "f.boolean(\"" f "\")?"
        tojson = "Json::Bool(self." f " == 1)"; schema = "Boolean"
    } else {
        lo = (t == "ref" ? "1" : "-2147483648")
        check = col " BETWEEN " lo " AND 2147483647 AND " col " = CAST(" col " AS INTEGER)"
        readfield = "f.i64(\"" f "\", " lo ", 2147483647)?"
        tojson = "Json::i64(self." f ")"; schema = "Integer(" lo ", 2147483647)"
    }
    todb = t == "bool" ? "if self." f " { 1 } else { 0 }" : "self." f
    gsub(/@FIELD@/, f, line); gsub(/@COL@/, "COL_" toupper(f), line)
    gsub(/@KIND@/, t, line); gsub(/@PARENT@/, parent[i], line)
    gsub(/@AFFINITY@/, t == "text" ? "TEXT" : "INTEGER", line)
    gsub(/@CHECK@/, check, line); gsub(/@COMMA@/, i < n ? "," : "", line)
    gsub(/@COLTYPE@/, t == "text" ? "Text" : "Integer", line)
    gsub(/@COLFN@/, t == "text" ? "text" : "integer", line)
    gsub(/@ROWTYPE@/, t == "text" ? "String" : "i64", line)
    gsub(/@DRAFTTYPE@/, t == "text" ? "String" : t == "bool" ? "bool" : "i64", line)
    gsub(/@READ@/, readfield, line); gsub(/@TODB@/, todb, line); gsub(/@JSON@/, tojson, line)
    gsub(/@VALUE@/, "row." f (t == "text" ? ".as_str()" : ""), line); gsub(/@SCHEMA@/, schema, line)
    if (admin) {
        wire = t == "text" ? "row." f ".as_str()" : t == "bool" ? "if row." f " == 1 { \"true\" } else { \"false\" }" : "&row." f ".to_string()"
        display = "ui.text(" wire ");"
        if (t == "ref") display = "ui.el(A).href(&format!(\"/admin/" parent[i] "/{}\", row." f ")).text(&format!(\"" parent[i] " #{}\", row." f "));"
        line = inject(line, "@DISPLAY@", display)
        line = inject(line, "@WIRE@", wire)
        line = inject(line, "@FORMREAD@", t == "text" ? "desk::text(&f, \"" f "\", \"json." f "\")?" : readfield)
    }
    return line
}
function render(line,    refs,i) {
    if (sub(/^@admin /, "", line) && !admin) return
    if (sub(/^@single /, "", line) && multi) return
    if (sub(/^@filtered /, "", line) && filters == "") return
    gsub(/@ENCODED@/, encoded, line)
    gsub(/@RESOURCE@/, resource, line); gsub(/@NAMES@/, names, line); gsub(/@PAGE@/, page, line)
    gsub(/@VIS@/, multi ? "pub(super) " : "", line); gsub(/@FILTERS@/, filters, line)
    gsub(/@TEXT_IMPORT@/, text ? ", Text" : "", line)
    gsub(/@TEXT_RULE@/, text ? " Text must have 1 to 200 characters after trimming." : "", line)
    refs = sub(/^@ref /, "", line)
    if (refs || sub(/^@each /, "", line)) {
        for (i = 1; i <= n; i++) if (!refs || type[i] == "ref") print indent expand(line, i)
    } else print (line == "" ? "" : indent line)
}
function module(file,    line,status) {
    while ((status = (getline line < file)) > 0) {
        if (line ~ /^fn main\(/) break
        render(line)
    }
    close(file)
    if (status < 0) exit 1
}
BEGIN { if (!multi) prepare(declarations) }
multi && $1 == "@record" {
    resource = $2; sub(/^@record [a-z0-9_]+ /, ""); prepare($0)
    print "\nmod model_" resource " {"; indent = "    "
    module(templates "/main.rt.in")
    if (admin) module(templates "/admin.rt.in")
    print "}"
    next
}
multi { print; next }
{ render($0) }
