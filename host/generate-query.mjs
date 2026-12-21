import { modelRole } from './generate-desk.mjs';

// Each input model has already been validated by generate.mjs. Runtime field
// names select from compiler-emitted columns; none become SQL fragments.
const pos = 'ApiSchema::Integer(1, 2147483647)';
const bounded = f => f.type === 'text' ? 'ApiSchema::String' : f.type === 'bool' ? 'ApiSchema::Boolean' :
  f.type === 'integer' ? 'ApiSchema::Integer(-2147483648, 2147483647)' : pos;
const integerLike = f => f.type === 'integer' || f.type === 'key';
const bounds = f => `${f.type === 'integer' ? -2147483648 : 1}, 2147483647`;
const readValue = (f,k) => f.type === 'text' ? `decode_text(&f, "${k}")?` :
  f.type === 'bool' ? `if f.boolean("${k}")? { 1 } else { 0 }` : `f.i64("${k}", ${bounds(f)})?`;
const optional = (k,expr) => `if f.has("${k}") { Some(${expr}) } else { None }`;
const queryFilters = fields => fields.flatMap(f => (integerLike(f) ? ['eq','min','max'] : ['eq'])
  .map(op => ({...f, op, key:`${op}_${f.name}`})));
const predicate = {eq:'eq',min:'ge',max:'le'};
const comparison = {eq:'=',min:'>=',max:'<='};
const names = a => a.map(s => JSON.stringify(s)).join(', ');

const filterNames = filters => filters.flatMap(f => f.type === 'text' ? [f.key, `hex_${f.name}`] : [f.key]);

// Generate these helpers once per project, not once for each model.
export function querySupport(text) {
  return `
// Length of the canonical form-encoded target after replacing any old cursor.
fn cursor_fits(req: &hum::Request, id: i64, value: Option<&str>) -> bool {
    let mut bytes = req.path().len() + "?after_id=".len() + id.to_string().len();
    if let Some(v) = value { bytes += "&after_value=".len() + v.len(); }
    for (key, raw) in req.query().fields() {
        if key == "after_id" || key == "after_value" { continue; }
        bytes += 2 + key.len();
        for b in raw.bytes() {
            bytes += if b.is_ascii_alphanumeric() || matches!(b, b'*' | b'-' | b'.' | b'_' | b' ') { 1 } else { 3 };
        }
    }
    bytes <= 4096
}
${text ? `
// The URL parser deliberately rejects decoded control characters. Encode the
// UTF-8 bytes of a text cursor, never the percent-escaped request spelling.
fn encode_text(value: &str) -> String {
    let digits = b"0123456789abcdef";
    let mut out = String::with_capacity(value.len() * 2);
    for b in value.bytes() {
        out.push(digits[(b / 16) as usize] as char);
        out.push(digits[(b % 16) as usize] as char);
    }
    out
}
fn decode_text(f: &Fields<'_>, key: &'static str) -> Result<String, Invalid> {
    let raw = f.string(key)?;
    let invalid = || Invalid::new(key, "Expected up to 200 characters as hexadecimal UTF-8");
    if raw.len() > 1600 || raw.len() % 2 != 0 { return Err(invalid()); }
    let mut bytes = Vec::with_capacity(raw.len() / 2);
    let mut chars = raw.chars();
    while let Some(high) = chars.next() {
        let a = high.to_digit(16).ok_or_else(invalid)?;
        let b = chars.next().and_then(|c| c.to_digit(16)).ok_or_else(invalid)?;
        bytes.push((a * 16 + b) as u8);
    }
    let text = String::from_utf8(bytes).map_err(|_| invalid())?;
    if text.is_empty() || text.trim() != text.as_str() || text.contains('\\0') || text.chars().nth(200).is_some() {
        return Err(invalid());
    }
    Ok(text)
}
fn text_filter<'a>(f: &Fields<'a>, plain: &'static str, hex: &'static str) -> Result<Option<std::borrow::CowStr<'a>>, Invalid> {
    if f.has(hex) {
        if f.has(plain) { return Err(Invalid::new(plain, "Choose only one text representation")); }
        Ok(Some(decode_text(f, hex)?.into()))
    } else if f.has(plain) { Ok(Some(f.text(plain, 200)?.into())) } else { Ok(None) }
}
` : ''}`;
}

function filteredQueries({table}, fields, filters) {
  const lifetime = fields.some(f => f.type === 'text') ? "<'a>" : '';
  const fLife = lifetime || "<'_>";
  const measures = fields.filter(integerLike);
  // Generated columns are NOT NULL, including later backfilled fields. With
  // no bound filter, comparing a column to itself preserves every row. This
  // uses just one bind per predicate (up to 42) on both supported databases.
  const where = filters.map(f => `${f.sql} ${comparison[f.op]} COALESCE(?, ${f.sql})`).join(' AND ');
  const measure = 'CASE CAST(? AS INTEGER) ' + measures.map((f,i) => `WHEN ${i} THEN ${f.sql}`).join(' ') + ' END';
  const sql = `SELECT COUNT(*) AS count, MIN(v) AS min, MAX(v) AS max, CAST(hum_sum(v) AS BIGINT) AS sum FROM (SELECT ${measure} AS v FROM ${table} WHERE ${where}) AS selected`;
  const allowed = filterNames(filters);
  return `struct QueryFilters${lifetime} {
${filters.map(f => `    ${f.key}: Option<${f.type === 'text' ? "std::borrow::CowStr<'a>" : 'i64'}>,`).join('\n')}
}
impl${lifetime} QueryFilters${lifetime} {
    fn read(f: &Fields${fLife}) -> Result<Self, Invalid> {
        Ok(Self {
${filters.map(f => `            ${f.key}: ${f.type === 'text' ? `text_filter(f, "${f.key}", "hex_${f.name}")?` : optional(f.key,readValue(f,f.key))},`).join('\n')}
        })
    }
    fn rows(&self) -> hum::query::Select<'_, Record> {
        let mut q = Record::select();
${filters.map(f => `        if let Some(v) = self.${f.key}${f.type === 'text' ? '.as_deref()' : ''} { q = q.filter(${f.col}.${predicate[f.op]}(v)); }`).join('\n')}
        q
    }
}

struct QuerySummary${lifetime} { filters: QueryFilters${lifetime}, measure: i64 }
impl<'a> Bind<'a> for QuerySummary${lifetime} {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&[${names([...allowed,'measure'])}])?;
        let measure = match if f.has("measure") { f.string("measure")? } else { "id" } {
${measures.map((f,i) => `            "${f.name}" => ${i},`).join('\n')}
            _ => return Err(Invalid::new("measure", "Expected an integer measure")),
        };
        Ok(Self { filters: QueryFilters::read(&f)?, measure })
    }
}
fn query_summary(db: &Database, input: QuerySummary${lifetime ? "<'_>" : ''}) -> HttpResult {
    let f = input.filters;
    let row = db.query("${sql}", vec![Json::i64(input.measure),
${filters.map(f => `        f.${f.key}.map(${f.type === 'text' ? '|v| Json::String(v.into_owned())' : 'Json::i64'}).unwrap_or(Json::Null),`).join('\n')}
    ])?.pop().ok_or_else(|| Response::error(500, "Missing aggregate result"))?;
    if row.get("count").and_then(Json::as_i64) != Some(0) && row.get("sum").and_then(Json::as_i64).is_none() {
        return Err(Response::error(500, "Aggregate exceeds the safe integer range"));
    }
    Ok(Response::json(200, row))
}
`;
}

// Emit both queries at the call site. A Select passed into a helper already
// has a lifetime, so it cannot borrow that helper's temporary seek predicates.
export function pageSelect(text, desk = false) {
  const [select, sort, after] = desk ? ['query', '&sort', 'after'] : ['input.filters.rows()', '&input.sort', 'input.after'];
  const declare = desk ? '' : 'let ';
  return `match ${sort} {
        QuerySort::Id => db.select(${select}.page(Keyset::Id(ID, ${after}), dir, take))?,
        QuerySort::Number(c, v, _) => db.select(${select}.page(Keyset::Pair(*c, ID, (*v).zip(${after})), dir, take))?,${text ? `
        QuerySort::TextKey(column, value, _) => {
            let c = *column;
            if let Some((v, id)) = value.as_deref().zip(${after}) {
                use hum::query::Predicate;
                ${declare}tie = [c.eq(v), match dir { Order::Asc => ID.gt(id), Order::Desc => ID.lt(id) }];
                ${declare}seek = [match dir { Order::Asc => c.gt(v), Order::Desc => c.lt(v) }, Predicate::all(&tie)];
                db.select(${select}.filter(Predicate::any(&seek)).order_by(c.column(), dir).then_by(ID.column(), dir).limit(take))?
            } else {
                db.select(${select}.order_by(c.column(), dir).then_by(ID.column(), dir).limit(take))?
            }
        },` : ''}
    }`;
}

export function sortCase(f) {
  return `"${f.name}" => QuerySort::${f.type === 'text' ? 'TextKey' : 'Number'}(${f.col}, ${optional('after_value',readValue(f,'after_value'))}, |r| ${f.type === 'bool' ? `(r.${f.name} == 1).to_string()` : f.type === 'text' ? `encode_text(&r.${f.name})` : `r.${f.name}.to_string()`}),`;
}

function sortedRows(fields, filters) {
  const text = fields.some(f => f.type === 'text'), life = text ? "<'a>" : '', anon = text ? "<'_>" : '';
  const namesList = names([...filterNames(filters),'sort','dir','size','after_id','after_value']);
  // Only materialize the serialized sort value for the last delivered row
  // when there is actually another page. The cursor never looks up an anchor.
  return `enum QuerySort {
    Id,
    Number(Integer, Option<i64>, fn(&Record) -> String),${text ? "\n    TextKey(Text, Option<String>, fn(&Record) -> String)," : ''}
}
struct QueryPage${life} { filters: QueryFilters${life}, sort: QuerySort, dir: Order, size: u32, after: Option<i64> }
impl<'a> Bind<'a> for QueryPage${life} {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&[${namesList}])?;
        let name = if f.has("sort") { f.string("sort")? } else { "id" };
        let dir = match if f.has("dir") { f.string("dir")? } else { "asc" } {
            "asc" => Order::Asc, "desc" => Order::Desc,
            _ => return Err(Invalid::new("dir", "Expected asc or desc")),
        };
        let after = ${optional('after_id', 'f.i64("after_id", 1, 2147483647)?')};
        let filters = QueryFilters::read(&f)?;
        // With an equality constraint all matching sort keys tie. Seek on ID
        // alone instead of requiring a second copy of a potentially long value.
        let sort = match name {
            "id" => QuerySort::Id,
${fields.slice(1).map(f => `            "${f.name}" if filters.eq_${f.name}.is_some() => QuerySort::Id,
            ${sortCase(f)}`).join('\n')}
            _ => return Err(Invalid::new("sort", "Unknown sort field")),
        };
        if f.has("after_value") != (after.is_some() && !matches!(&sort, QuerySort::Id)) {
            return Err(Invalid::new("after_value", "Provide the complete cursor for the selected sort"));
        }
        let size = if f.has("size") { f.u32("size", 1, MAX_PAGE)? } else { MAX_PAGE.min(20) };
        Ok(Self { filters, sort, dir, size, after })
    }
}
fn query_rows(db: &Database, input: QueryPage${anon}, req: &hum::Request) -> HttpResult {
    let dir = input.dir;
    let take = input.size + 1;
    let mut rows = ${pageSelect(text)};
    let next = if rows.len() > input.size as usize {
        rows.pop();
        let last = &rows[input.size as usize - 1];
        let mut cursor = vec![("after_id", Json::i64(last.id))];
        let value = match input.sort {
            QuerySort::Id => None,
            QuerySort::Number(_, _, render)${text ? ' | QuerySort::TextKey(_, _, render)' : ''} => Some(render(last)),
        };
        if !cursor_fits(req, last.id, value.as_deref()) {
            return Err(Response::error(400, "Shorten the filters to leave space for the next cursor"));
        }
        if let Some(v) = value { cursor.push(("after_value", Json::String(v))); }
        Json::object(cursor)
    } else { Json::Null };
    Ok(Response::json(200, Json::object(vec![("items", Json::Array(rows.into_iter().map(Record::json).collect())), ("next", next)])))
}
`;
}

// The number of routes stays constant per collection. Both components of a
// reverse relationship are matched, including when two fields name one parent.
function relations(model, children, desk) {
  const {refs} = model;
  return (children.length ? `
// The joined decoder verifies both records in one read transaction. The
// child model is supplied by its own module and need not be publicly exposed.
pub(super) fn query_related<M: Model>(db: &Database, relation: hum::query::Relation, child_id: Integer, id: i64) -> HttpResult {
    let parent = db.select(relation.models::<M, Record>().filter(child_id.eq(id)).limit(1))?
        .pop().and_then(|(_, row)| row).ok_or_else(missing)?;
    Ok(Response::json(200, parent.json()))
}
struct QueryChildPath<'a> { id: i64, child: &'a str, field: &'a str }
impl<'a> Bind<'a> for QueryChildPath<'a> {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        Ok(Self { id: f.i64("id", 1, 2147483647)?, child: f.string("child")?, field: f.string("field")? })
    }
}
struct QueryChildPage { after: Option<i64>, size: Option<u32> }
impl<'a> Bind<'a> for QueryChildPage {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&["after", "size"])?;
        Ok(Self { after: ${optional('after','f.i64("after", 1, 2147483647)?')}, size: ${optional('size','f.u32("size", 1, 64)?')} })
    }
}
fn query_down(db: &Database, path: QueryChildPath<'_>, page: QueryChildPage${desk ? ', req: &hum::Request' : ''}) -> HttpResult {
    let (fetch, column): (fn(&Database, Integer, i64, Option<i64>, Option<u32>) -> HttpResult, Integer) = match (path.child, path.field) {
${children.map(([child,f]) => `        ("${child.name}", "${f.name}") => ${desk ? `{ if !req.has_role("${modelRole(child)}") { return Err(Response::error(403, "Forbidden")); } ` : ''}(super::${child.module}::query_children, super::${child.module}::${f.col})${desk ? ' }' : ''},`).join('\n')}
        _ => return Err(Response::error(404, "Unknown child relationship")),
    };
    if !exists(db, ROWS, ID, path.id)? { return Err(missing()); }
    fetch(db, column, path.id, page.after, page.size)
}
` : '') + (refs.length ? `
pub(super) fn query_children(db: &Database, foreign: Integer, parent: i64, after: Option<i64>, size: Option<u32>) -> HttpResult {
    let size = size.unwrap_or(MAX_PAGE.min(20));
    if size > MAX_PAGE { return Err(Response::error(400, "Page size exceeds the child collection limit")); }
    let mut rows = db.select(Record::select().filter(foreign.eq(parent)).page(Keyset::Id(ID, after), Order::Asc, size + 1))?;
    let next = if rows.len() > size as usize { rows.pop(); Json::i64(rows[size as usize - 1].id) } else { Json::Null };
    Ok(Response::json(200, Json::object(vec![("items", Json::Array(rows.into_iter().map(Record::json).collect())), ("next_after", next)])))
}
struct QueryParentPath<'a> { id: i64, field: &'a str }
impl<'a> Bind<'a> for QueryParentPath<'a> {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        Ok(Self { id: f.i64("id", 1, 2147483647)?, field: f.string("field")? })
    }
}
struct NoQuery;
impl<'a> Bind<'a> for NoQuery {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> { f.only(&[])?; Ok(Self) }
}
fn query_up(db: &Database, path: QueryParentPath<'_>, _: NoQuery${desk ? ', req: &hum::Request' : ''}) -> HttpResult {
    match path.field {
${refs.map(f => `        "${f.name}" => ${desk ? `{ if !req.has_role("${modelRole(f.parent)}") { return Err(Response::error(403, "Forbidden")); } ` : ''}super::${f.parent.module}::query_related::<Record>(db,
            ROWS.inner_join(super::${f.parent.module}::ROWS, ${f.col}.matches(super::${f.parent.module}::ID)), ID, path.id)${desk ? ' }' : ''},`).join('\n')}
        _ => Err(Response::error(404, "Unknown parent relationship")),
    }
}
` : '');
}

// A relation search projects only the child's columns. Parent text participates in
// predicates, never in the result size, and no parent IDs are materialized first.
export function searchableRefs(model, models) {
  return model.refs.map(f => [f, models.find(m => m.name === f.parent.name)])
    .filter(([,parent]) => parent.fields.some(f => f.type === 'text'));
}

function relatedSearch(model, links, desk) {
  const text = model.fields.filter(f => f.type === 'text');
  const fields = model.fields.map(f => ({...f,key:'eq_'+f.name}));
  const reads = fields.filter(f => f.type !== 'text').map(f =>
    `        if f.has("${f.key}") && !f.string("${f.key}")?.is_empty() { exact.push(${f.col}.eq(${readValue(f,f.key)})); }`);
  return `
struct RelatedInput<'a> {
    parent: &'a str, ${text.length ? "child: &'a str, " : ''}exact: Vec<hum::query::Predicate<'static>>, after: Option<i64>, size: u32,
${text.map(f => `    eq_${f.name}: Option<std::borrow::CowStr<'a>>,`).join('\n')}
}
impl<'a> Bind<'a> for RelatedInput<'a> {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&[${names(['parent_q', ...(text.length ? ['q'] : []), ...filterNames(fields),'after_id','size'])}])?;
        let mut exact = Vec::new();
${reads.join('\n')}
        let term = |key| { if f.has(key) && !f.string(key)?.trim().is_empty() { f.text(key, 200) } else { Ok("") } };
        Ok(Self { parent:term("parent_q")?, ${text.length ? 'child:term("q")?, ' : ''}exact,
${text.map(f => `            eq_${f.name}: if f.has("hex_${f.name}") || (f.has("eq_${f.name}") && !f.string("eq_${f.name}")?.is_empty()) { text_filter(&f, "eq_${f.name}", "hex_${f.name}")? } else { None },`).join('\n')}
            after:${optional('after_id','f.i64("after_id", 1, 2147483647)?')}, size:if f.has("size") { f.u32("size", 1, MAX_PAGE)? } else { MAX_PAGE.min(20) } })
    }
}
struct RelatedRows { items: Vec<Json>, next: Option<i64> }
${[...new Map(links.map(([,p]) => [p.name,p])).values()].map(p => `const SEARCH_TEXT_${p.name.toUpperCase()}: &[Text] = &[${p.fields.filter(t => t.type === 'text').map(t => `super::${p.module}::ROWS.text("${t.sql}")`).join(', ')}];`).join('\n')}
fn related_rows(db: &Database, req: &hum::Request) -> Result<RelatedRows, Response> {
    let (foreign, parent, parent_id, columns): (Integer, Table, Integer, &[Text]) = match req.params().single("field") {
${links.map(([f,p]) => `        Some("${f.name}") => { ${desk ? `if !req.has_role("${modelRole(p)}") { return Err(Response::error(403, "Forbidden")); } ` : ''}(${f.col}, super::${p.module}::ROWS, super::${p.module}::ID, SEARCH_TEXT_${p.name.toUpperCase()}) },`).join('\n')}
        _ => return Err(Response::error(404, "Unknown searchable relationship")),
    };
    let input = req.bind_query::<RelatedInput<'_>>()?;
    let parent_terms;${text.length ? ' let child_terms;' : ''}
    let mut query = ROWS.select(Record::COLUMNS).inner_join(parent, foreign.matches(parent_id));
    for predicate in input.exact { query = query.filter(predicate); }
${text.map(f => `    if let Some(value) = input.eq_${f.name}.as_deref() { query = query.filter(${f.col}.eq(value)); }`).join('\n')}
    if !input.parent.is_empty() {
        parent_terms = columns.iter().map(|c| c.contains(input.parent)).collect::<Vec<_>>();
        query = query.filter(hum::query::Predicate::any(&parent_terms));
    }${text.length ? `
    if !input.child.is_empty() {
        child_terms = [${text.map(f => `${f.col}.contains(input.child)`).join(', ')}];
        query = query.filter(hum::query::Predicate::any(&child_terms));
    }` : ''}
    let mut items = db.select(query.page(Keyset::Id(ID, input.after), Order::Asc, input.size + 1))?;
    let next = if items.len() > input.size as usize {
        items.pop();
        let id = items.last().and_then(|r| r.get("id")).and_then(Json::as_i64).ok_or_else(|| Response::error(500, "Invalid row ID"))?;
        if !cursor_fits(req, id, None) { return Err(Response::error(400, "Shorten filters to leave space for the next cursor")); }
        Some(id)
    } else { None };
    for row in &mut items {
        let Json::Object(cells) = row else { return Err(Response::error(500, "Invalid row")); };
        for (key, ${fields.some(f => f.type === 'bool') ? 'value' : '_'}) in cells {
            if key.starts_with("field_") {
                key.drain(..6);${fields.some(f => f.type === 'bool') ? `
                if matches!(key.as_str(), ${fields.filter(f => f.type === 'bool').map(f => `"${f.name}"`).join(' | ')}) { *value = Json::Bool(value.as_i64() == Some(1)); }` : ''}
            }
        }
    }
    Ok(RelatedRows { items, next })
}
fn related_json(db: &Database, req: &hum::Request) -> HttpResult {
    let page = related_rows(db, req)?;
    let next = page.next.map(|id| Json::object(vec![("after_id", Json::i64(id))])).unwrap_or(Json::Null);
    Ok(Response::json(200, Json::object(vec![("items", Json::Array(page.items)), ("next", next)])))
}
`;
}

export function querySource(model, models, desk = false, current = false) {
  const {name, refs, pageSize} = model;
  const fields = [...['id','revision'].map(name => ({name, sql:name, col:name.toUpperCase(), type:'key'})), ...model.fields];
  const filters = queryFilters(fields);
  const children = models.flatMap(m => m.refs.filter(f => f.parent.name === name).map(f => [m,f]));
  const rows = `/${name}/_query/rows`, summary = `/${name}/_query/summary`;
  const up = `/${name}/:id/_parent/:field`, down = `/${name}/:id/_children/:child/:field`;
  const links = current ? searchableRefs(model,models) : [], search = `/${name}/_query/related/:field`;
  return '\n' + filteredQueries(model,fields,filters) + '\n' + sortedRows(fields,filters) + relations(model,children,desk) + (links.length ? relatedSearch(model,links,desk) : '') + `
fn query_filter_docs(mut op: ApiOperation) -> ApiOperation {
    for (name, schema, description) in [
${filters.map(f => `        ("${f.key}", ${bounded(f)}, "${f.op === 'eq' ? 'Exact match' : f.op === 'min' ? 'Inclusive lower bound' : 'Inclusive upper bound'} for ${f.name}."),`).join('\n')}
${fields.filter(f => f.type === 'text').map(f => `        ("hex_${f.name}", ApiSchema::String, "Exact UTF-8 bytes in hex instead of eq_${f.name}, including line breaks."),`).join('\n')}
    ] { op = op.query(name, schema, false, description); }
    op
}
fn register_queries(app: &mut Router<Database>, ops: &mut Vec<ApiOperation>) {
    use ApiMethod::Get;
    app.read("${rows}", typed!(query_rows; query, request));
    app.read("${summary}", typed!(query_summary; query));${links.length ? `
    app.read("${search}", typed!(related_json; request));` : ''}${refs.length ? `
    app.read("${up}", typed!(query_up; path, query${desk ? ', request' : ''}));` : ''}${children.length ? `
    app.read("${down}", typed!(query_down; path, query${desk ? ', request' : ''}));` : ''}
    let record = ApiSchema::object(vec![
${fields.map(f => `        ("${f.name}", ${bounded(f)}, true),`).join('\n')}
    ]);
    let cursor = ApiSchema::object(vec![("after_id", ${pos}, true), ("after_value", ApiSchema::String, false)]);
${links.length ? `    let mut search = ApiOperation::new(Get, "${search}", "Search children by related parent text")
        .path("field", ApiSchema::String, "Reference to search: ${links.map(([f]) => f.name).join(', ')}.")
        .query("parent_q", ApiSchema::String, false, "Literal substring in any parent text field.")${model.fields.some(f => f.type === 'text') ? '\n        .query("q", ApiSchema::String, false, "Literal substring in any child text field.")' : ''}
        .query("after_id", ${pos}, false, "Resume after this child ID.").query("size", ApiSchema::Integer(1, ${pageSize}), false, "Maximum rows.");
    for (key, schema) in [${model.fields.map(f => `("eq_${f.name}", ${bounded(f)})`).join(', ')}] { search = search.query(key, schema, false, "Exact child field value."); }
${model.fields.filter(f => f.type === 'text').map(f => `    search = search.query("hex_${f.name}", ApiSchema::String, false, "Exact hexadecimal UTF-8 instead of eq_${f.name}.");`).join('\n')}
    ops.push(search.json_response(200, ApiSchema::object(vec![("items", ApiSchema::array(record.clone()), true), ("next", ApiSchema::nullable(cursor.clone()), true)]), "Matching children ordered by ID")
        .response(400, "Invalid filters or page").response(404, "Unknown relationship")${desk ? '.response(403, "Both model roles required")' : ''});\n` : ''}\
    ops.push(query_filter_docs(ApiOperation::new(Get, "${rows}", "Filter and sort records"))
        .query("sort", ApiSchema::String, false, "Sort field (default id): ${fields.map(f => f.name).join(', ')}.")
        .query("dir", ApiSchema::String, false, "asc (default) or desc. ID breaks ties in the same direction.")
        .query("size", ApiSchema::Integer(1, ${pageSize}), false, "Maximum records per page.")
        .query("after_id", ${pos}, false, "Use next.after_id to continue.")
        .query("after_value", ApiSchema::String, false, "Send next.after_value unchanged only when present. Text cursors use hexadecimal UTF-8.")
        .json_response(200, ApiSchema::object(vec![("items", ApiSchema::array(record), true), ("next", ApiSchema::nullable(cursor), true)]), "Matching page and an exclusive cursor, or null")
        .response(400, "Invalid query"));
    let number = ApiSchema::nullable(ApiSchema::Integer(-2147483648, 2147483647));
    ops.push(query_filter_docs(ApiOperation::new(Get, "${summary}", "Summarize all matching records"))
        .query("measure", ApiSchema::String, false, "Integer to summarize (default id): ${fields.filter(integerLike).map(f => f.name).join(', ')}.")
        .json_response(200, ApiSchema::object(vec![("count", ApiSchema::Integer(0, 2147483647), true),
            ("min", number.clone(), true), ("max", number, true), ("sum", ApiSchema::nullable(ApiSchema::Integer(-9007199254740991, 9007199254740991)), true)]), "Count, minimum, maximum and sum; empty measures are null")
        .response(400, "Invalid query").response(500, "Database error or sum outside the safe integer range"));${refs.length ? `
    ops.push(ApiOperation::new(Get, "${up}", "Follow a reference to its parent record")
        .path("id", ${pos}, "Child record ID.").path("field", ApiSchema::String, "Reference: ${refs.map(f => `${f.name} to /${f.parent.name}`).join(', ')}.")
        .response(200, "Record in the target collection, including ID and revision").response(400, "Invalid input").response(404, "Unknown relationship or missing record"));` : ''}${children.length ? `
    ops.push(ApiOperation::new(Get, "${down}", "Page the records referencing a parent")
        .path("id", ${pos}, "Parent record ID.").path("child", ApiSchema::String, "Referencing collection.")
        .path("field", ApiSchema::String, "Supported child/field pairs: ${children.map(([m,f]) => `${m.name}/${f.name}`).join(', ')}.")
        .query("size", ApiSchema::Integer(1, ${Math.max(...children.map(([m]) => m.pageSize))}), false, "At most the child collection's page size limit.")
        .query("after", ${pos}, false, "Previous page's next_after ID.")
        .response(200, "Child collection page: items in ascending ID order and nullable next_after").response(400, "Invalid input").response(404, "Unknown relationship or missing parent"));` : ''}
}
`;
}

// Exercise exclusion, not just a join returning matching data from the only family.
export function relatedExercise(admin) {
  return `    for (const [field,parent] of links) {
      const parentText = Object.keys(models.find(m => m.name === parent).drafts[0]).find(k => typeof families.get(parent)[0][k] === 'string');
      if (!parentText) continue;
      const {id,revision,...parentDraft} = families.get(parent)[0];
      const create = async (name,body) => { const r = await json('POST','/'+name,body); assert.equal(r.status,201,name); return r.json(); };
      const match = await create(parent,{...parentDraft,[parentText]:"Depot %_! East"});
      const other = await create(parent,{...parentDraft,[parentText]:"Depot xx! East"});
      const childText = Object.keys(drafts[0]).find(k => typeof drafts[0][k] === 'string');
      const exact = Object.keys(bodies[0]).find(k => k !== field && k !== childText && bodies[0][k] !== bodies[1][k]);
      const body = {...bodies[0],[field]:match.id,...(childText && {[childText]:"Child %_! rack"})};
      const a = await create(name,body), b = await create(name,body);
      const children = [a,b,await create(name,{...body,[field]:other.id})];
      if (childText) children.push(await create(name,{...body,[childText]:"Child xx! rack"}));
      if (exact) children.push(await create(name,{...body,[exact]:bodies[1][exact]}));
      const filters = {parent_q:'%_!',...(childText && {q:'%_!'}),...(exact && {['eq_'+exact]:body[exact]}),size:'1'};
      const path = collection + '/_query/related/' + field;
      const page = async params => { const r = await request(path + '?' + new URLSearchParams(params)); assert.equal(r.status,200); return r.json(); };
      const firstPage = await page(filters);
      assert.deepEqual(firstPage,{items:[a],next:{after_id:a.id}});
      assert.deepEqual(await page({...filters,...firstPage.next}),{items:[b],next:null});
      assert.deepEqual(await page({...filters,['eq_'+field]:other.id}),{items:[],next:null});
      if (childText) {
        const value = 'A\\nB', hex = 'hex_' + childText, eq = 'eq_' + childText;
        const line = await create(name,{...body,[childText]:value}); children.push(line);
        assert.deepEqual(await page({[hex]:'410a42',['eq_'+field]:match.id}),{items:[line],next:null});
        for (const params of [{[hex]:'410a42',[eq]:'A'},{[hex]:'ff'}]) assert.equal((await request(path+'?'+new URLSearchParams(params))).status,400);
      }
      for (const q of ['size=0','parent_q=x&parent_q=y','eq_'+field+'=not-an-id','unknown=x']) assert.equal((await request(path+'?'+q)).status,400,q);${admin ? `
      const view = screens+'/_related/'+field+'?'+new URLSearchParams(filters);
      const response = await request(view); assert.equal(response.status,200);
      const html = await response.text(); assert.ok(html.includes('href="'+screens+'/'+a.id+'"') && !html.includes('href="'+screens+'/'+b.id+'"'));
      const next = /href="([^"]+)">Next page</.exec(html)?.[1]; assert.ok(next);
      assert.ok((await (await request(next.replaceAll('&amp;','&'))).text()).includes('href="'+screens+'/'+b.id+'"'));` : ''}
      for (const r of children) assert.equal((await json('DELETE',collection+'/'+r.id,{revision:1})).status,204);
      for (const r of [match,other]) assert.equal((await json('DELETE','/'+parent+'/'+r.id,{revision:1})).status,204);
    }
`;
}

// Emitted inside the generated SQLite/PostgreSQL exercise, after both families
// have the same draft values but distinct IDs and revisions. Reads only.
export function queryTests(models) {
  const shape = models.map(m => ({name:m.name, fields:m.fields.map(f => [f.name, f.type]), pageSize:m.pageSize}));
  return `  {
    const get = async (path, params = {}) => {
      const response = await request(path + '?' + new URLSearchParams(params));
      assert.equal(response.status, 200, path + ' ' + JSON.stringify(params));
      return response.json();
    };
    for (const {name, fields, pageSize} of ${JSON.stringify(shape)}) {
      const [a, b] = families.get(name), base = '/' + name;
      const rows = base + '/_query/rows', summary = base + '/_query/summary';
      const empty = {count:0, min:null, max:null, sum:null};
      const params = spec.paths[rows].get.parameters;
      for (const [key, kind] of fields) {
        assert.equal(params.find(p => p.name === 'eq_' + key && p.in === 'query')?.schema.type,
          kind === 'text' ? 'string' : kind === 'bool' ? 'boolean' : 'integer');
        const value = a[key], equal = {['eq_' + key]:value};
        const miss = kind === 'text' ? "A quoted ' value" : kind === 'bool' ? !value : value === 1 ? 2 : 1;
        assert.deepEqual(await get(rows, {...equal, min_id:b.id}), {items:[b], next:null});
        assert.deepEqual(await get(rows, {['eq_' + key]:miss}), {items:[], next:null});
        assert.deepEqual(await get(summary, {['eq_' + key]:miss}), empty);
        const invalid = kind === 'text' ? 'x'.repeat(201) : kind === 'bool' ? '1' : kind === 'ref' ? '0' : '1.5';
        for (const q of [{['eq_' + key]:invalid}, {sort:key, after_id:a.id, after_value:invalid}]) {
          assert.equal((await request(rows + '?' + new URLSearchParams(q))).status, 400, key);
        }
        // A page boundary inside a tie must use the ID, in either direction.
        for (const dir of ['asc', 'desc']) {
          const [first, second] = dir === 'asc' ? [a,b] : [b,a];
          const q = {sort:key, dir, size:1, ...equal};
          const page = await get(rows, q);
          assert.deepEqual(page, {items:[first], next:{after_id:first.id}});
          assert.deepEqual(await get(rows, {...q, ...page.next}), {items:[second], next:null});
          const sorted = {sort:key, dir, size:1};
          const cursor = (await get(rows, sorted)).next;
          assert.deepEqual(cursor, {after_id:first.id, after_value:kind === 'text' ? Buffer.from(value).toString('hex') : String(value)});
          assert.deepEqual(await get(rows, {...sorted, ...cursor}), {items:[second], next:null});
        }
        if (kind === 'integer') {
          assert.deepEqual(await get(summary, {['min_' + key]:value, ['max_' + key]:value, measure:key}),
            {count:2, min:value, max:value, sum:value * 2});
          assert.deepEqual(await get(rows, {['min_' + key]:value + 1}), {items:[], next:null});
          assert.deepEqual(await get(summary, {['max_' + key]:value - 1}), empty);
        }
      }
      const text = fields.find(([,kind]) => kind === 'text')?.[0];
      if (text) {
        const {id,revision,...body} = a;
        const hex = 'hex_' + text, eq = 'eq_' + text;
        for (const value of ['a\\nb', String.fromCodePoint(0x10000).repeat(200)]) {
          const inserted = [];
          for (let i = 0; i < 2; i++) {
            const result = await json('POST', base, {...body, [text]:value});
            assert.equal(result.status, 201);
            inserted.push(await result.json());
          }
          const encoded = Buffer.from(value).toString('hex');
          const filter = value.includes('\\n') ? {[hex]:encoded} : {[eq]:value};
          assert.equal((await get(summary, filter)).count, 2);
          for (const condition of [filter, {min_id:inserted[0].id}]) {
            const q = {sort:text, size:1, ...condition};
            const first = await get(rows,q);
            assert.deepEqual(first.items, [inserted[0]]);
            assert.deepEqual(await get(rows,{...q, ...first.next}), {items:[inserted[1]], next:null});
          }
          for (const row of inserted) assert.equal((await json('DELETE', base + '/' + row.id, {revision:1})).status, 204);
        }
        for (const q of [{[hex]:'ff'}, {[hex]:'00'}, {[hex]:'1'}, {[hex]:'41',[eq]:'A'}, {sort:text,after_id:id,after_value:'zz'}]) {
          assert.equal((await request(rows + '?' + new URLSearchParams(q))).status, 400);
        }
        const prefix = rows + '?' + new URLSearchParams({size:1,[eq]:body[text]});
        assert.equal((await request(prefix + '+'.repeat(4096 - prefix.length))).status, 400);
      }
      assert.deepEqual(await get(rows, {sort:'revision', dir:'asc'}), {items:[b,a], next:null});
      assert.deepEqual(await get(rows, {eq_id:a.id, eq_revision:b.revision}), {items:[], next:null});
      assert.deepEqual(await get(summary, {eq_id:a.id, eq_revision:b.revision}), empty);
      assert.deepEqual(await get(summary, {min_id:b.id, measure:'revision'}), {count:1, min:1, max:1, sum:1});
      const byId = await get(rows, {size:1});
      assert.deepEqual(byId, {items:[a], next:{after_id:a.id}});
      assert.deepEqual(await get(rows, byId.next), {items:[b], next:null});
      for (const q of ['size=' + (pageSize + 1), 'size=0', 'sort=id&sort=id', 'sort=not.a.column', 'after_id=01',
        'dir=forwards', 'after_value=1', 'sort=revision&after_id=1', 'sort=id&after_id=1&after_value=1', 'eq_id=1&eq_id=2']) {
        assert.equal((await request(rows + '?' + q)).status, 400, q);
      }
      assert.equal((await request(summary + '?measure=not.a.column')).status, 400);
      assert.equal((await request(summary + '?size=1')).status, 400);
      for (const [field, parent] of Object.entries(models.find(m => m.name === name).parents)) {
        const [old, current] = families.get(parent);
        const children = '/' + parent + '/' + current.id + '/_children/' + name + '/' + field;
        assert.ok(spec.paths[base + '/{id}/_parent/{field}'].get);
        assert.ok(spec.paths['/' + parent + '/{id}/_children/{child}/{field}'].get);
        assert.deepEqual(await get(base + '/' + a.id + '/_parent/' + field), current);
        assert.deepEqual(await get('/' + parent + '/' + old.id + '/_children/' + name + '/' + field), {items:[], next_after:null});
        assert.deepEqual(await get(children, {size:1}), {items:[a], next_after:a.id});
        assert.deepEqual(await get(children, {size:1, after:a.id}), {items:[b], next_after:null});
        assert.equal((await request(children + '?size=' + (pageSize + 1))).status, 400);
        assert.equal((await request(base + '/2147483647/_parent/' + field)).status, 404);
        assert.equal((await request('/' + parent + '/2147483647/_children/' + name + '/' + field)).status, 404);
        assert.equal((await request(base + '/' + a.id + '/_parent/_unknown')).status, 404);
      }
    }
  }
`;
}
