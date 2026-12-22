# Templates are trusted static files. The shell has already accepted only ASCII
# identifiers and the three literal field types; no input is evaluated as code.
BEGIN {
    n = split(declarations, fields, " ")
    bytes = 64
    for (i = 1; i <= n; i++) {
        split(fields[i], parts, ":")
        name[i] = parts[1]; type[i] = parts[2]
        names = names (i == 1 ? "" : ", ") "\"" name[i] "\""
        bytes += (length(name[i]) > 3 ? length(name[i]) : 3) + 6 + (type[i] == "text" ? 1200 : 16)
        if (type[i] == "text") text = 1
    }
    # Include one lookahead row; bound even six-byte JSON escapes below 64 KiB.
    page = int(60000 / bytes) - 1
    if (page > 64) page = 64
}
function expand(line, i,    f,t,col,check,readfield,todb,tojson,schema) {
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
        check = col " BETWEEN -2147483648 AND 2147483647 AND " col " = CAST(" col " AS INTEGER)"
        readfield = "f.i64(\"" f "\", -2147483648, 2147483647)?"
        tojson = "Json::i64(self." f ")"; schema = "Integer(-2147483648, 2147483647)"
    }
    todb = t == "bool" ? "if self." f " { 1 } else { 0 }" : "self." f
    gsub(/@FIELD@/, f, line); gsub(/@COL@/, "COL_" toupper(f), line)
    gsub(/@AFFINITY@/, t == "text" ? "TEXT" : "INTEGER", line)
    gsub(/@CHECK@/, check, line); gsub(/@COMMA@/, i < n ? "," : "", line)
    gsub(/@COLTYPE@/, t == "text" ? "Text" : "Integer", line)
    gsub(/@COLFN@/, t == "text" ? "text" : "integer", line)
    gsub(/@ROWTYPE@/, t == "text" ? "String" : "i64", line)
    gsub(/@DRAFTTYPE@/, t == "text" ? "String" : t == "bool" ? "bool" : "i64", line)
    gsub(/@READ@/, readfield, line); gsub(/@TODB@/, todb, line); gsub(/@JSON@/, tojson, line)
    gsub(/@VALUE@/, "row." f (t == "text" ? ".as_str()" : ""), line); gsub(/@SCHEMA@/, schema, line)
    return line
}
{
    gsub(/@RESOURCE@/, resource); gsub(/@NAMES@/, names); gsub(/@PAGE@/, page)
    gsub(/@TEXT_IMPORT@/, text ? ", Text" : "")
    gsub(/@TEXT_RULE@/, text ? " Text must have 1 to 200 characters after trimming." : "")
    if (sub(/^@each /, "")) { for (i = 1; i <= n; i++) print expand($0, i) }
    else print
}
