// Dashboard-specific schema and templates. Model identifiers and all SQL metadata
// come from the validated model; display text never enters a URL or SQL statement.
export const modelRole = model => model.admin?.role ?? 'admin';
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const caption = v => typeof v === 'string' && v.isWellFormed() && v.length > 0 && v.trim() === v &&
  [...v].length <= 80 && !/[<>\p{Cc}\p{Cf}\u2028\u2029]/u.test(v);
export function deskConfig(value, fields) {
  if (value === undefined) return undefined;
  const reject = () => { throw new Error('Invalid admin settings: use role, title, labels and/or columns with declared fields and plain text labels.'); };
  if (!object(value) || !Object.keys(value).length || Object.keys(value).some(k => !['role','title','labels','columns'].includes(k))) reject();
  const {role,title,labels,columns} = value;
  if ((role !== undefined && (typeof role !== 'string' || !/^[A-Za-z0-9_-]{1,48}$/.test(role))) ||
      (title !== undefined && !caption(title)) || (labels !== undefined && (!object(labels) || !Object.keys(labels).length ||
        !Object.entries(labels).every(([k,v]) => fields.has(k) && caption(v)))) ||
      (columns !== undefined && (!Array.isArray(columns) || !columns.length || !columns.every(k => fields.has(k)) || new Set(columns).size !== columns.length))) reject();
  // Stable independent of JSON property order, including after a schema reorder.
  return {...(role && {role}), ...(title && {title}), ...(labels && {labels:Object.fromEntries(Object.entries(labels).sort(([a],[b]) => a < b ? -1 : 1))}), ...(columns && {columns})};
}

const hasText = m => m.fields.some(f => f.type === 'text');
function aliases(model) {
  // Preserve old /admin/tasks?project_id=1 links unless the name would be
  // ambiguous with a dashboard control or another field's canonical filter.
  const used = new Set(['size','sort','dir','after','after_id','after_value', ...(hasText(model) ? ['q'] : []), ...model.fields.map(f => 'eq_' + f.name)]);
  return new Set(model.refs.filter(f => !used.has(f.name)).map(f => f.name));
}

export const deskShared = `    pub(super) fn parameter(url: &mut String, name: &str, value: &str) {
        url.push('&'); url.push_str(name); url.push('=');
        let digits = b"0123456789ABCDEF";
        for b in value.bytes() {
            if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') { url.push(b as char); }
            else { url.push('%'); url.push(digits[(b >> 4) as usize] as char); url.push(digits[(b & 15) as usize] as char); }
        }
    }
    pub(super) fn choice(ui: &mut Page, value: &str, label: &str, selected: &str) {
        let item = ui.el(Choice).attr(Attr::Value, value);
        if value == selected { item.attr(Attr::Selected, "").text(label); } else { item.text(label); }
    }
    pub(super) fn optional<'a>(f: &hum::Fields<'a>, key: &'static str) -> Result<&'a str, hum::Invalid> {
        if f.has(key) { f.string(key) } else { Ok("") }
    }
    // Validate the entire bounded selection before issuing the first delete.
    pub(super) fn selection(req: &Request) -> Result<Vec<(i64,u32)>, Response> {
        let fields = req.form().ok_or_else(|| Response::error(415, "Expected a form"))?.fields();
        let invalid = || Response::error(422, "Select 1 to 16 distinct records at their displayed revisions");
        if fields.is_empty() || fields.len() > 16 { return Err(invalid()); }
        let positive = |s: &str| s.parse::<u32>().ok().filter(|n| *n > 0 && *n <= super::MAX && s.as_bytes()[0].is_ascii_digit() && !s.starts_with('0'));
        let mut rows = Vec::with_capacity(fields.len());
        for (key, value) in fields {
            let (id, rev) = value.split_once(':').ok_or_else(invalid)?;
            let id = i64::from(positive(id).ok_or_else(invalid)?);
            let rev = positive(rev).ok_or_else(invalid)?;
            if key != "row" || rows.iter().any(|(seen, _)| *seen == id) { return Err(invalid()); }
            rows.push((id,rev));
        }
        // Use the same lock order even when two operators sorted their lists differently.
        rows.sort_unstable();
        Ok(rows)
    }
`;

export function deskBindings(model, sortCase) {
  const {fields} = model, text = hasText(model), old = aliases(model);
  const allowed = [...fields.map(f => 'eq_' + f.name), ...old, ...(text ? ['q'] : []), 'sort','dir','size','after','after_id','after_value'];
  return `struct DeskPage<'a> {
    filters: Vec<hum::query::Predicate<'a>>, sort: QuerySort, dir: Order, after: Option<i64>, size: u32,${text ? " search: &'a str," : ''}
}
impl<'a> Bind<'a> for DeskPage<'a> {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&[${allowed.map(JSON.stringify).join(', ')}])?;
        let mut filters = Vec::new();
${fields.map(field => {
    const {name,type,col} = field, key = `"eq_${name}"`;
    const read = type === 'text' ? 'f.text(key, 200)?' : type === 'bool' ? 'if f.boolean(key)? { 1 } else { 0 }' : `f.i64(key, ${field.parent ? '1' : '-2147483648'}, 2147483647)?`;
    return `        let key = ${old.has(name) ? `if f.has("${name}") { if f.has(${key}) { return Err(Invalid::new(${key}, "Duplicate filter")); } "${name}" } else { ${key} }` : key};
        if !desk::optional(&f, key)?.is_empty() { filters.push(${col}.eq(${read})); }`;
  }).join('\n')}
        let sort = match if f.has("sort") { f.string("sort")? } else { "id" } {
            "id" => QuerySort::Id,
${[{name:'revision',type:'key',col:'REVISION'}, ...fields].map(f => '            ' + sortCase(f)).join('\n')}
            _ => return Err(Invalid::new("sort", "Unknown sort field")),
        };
        if f.has("after") && f.has("after_id") { return Err(Invalid::new("after", "Duplicate cursor")); }
        let cursor = if f.has("after") { "after" } else { "after_id" };
        let after = if f.has(cursor) { Some(f.i64(cursor, 1, 2147483647)?) } else { None };
        if f.has("after_value") != (after.is_some() && !matches!(&sort, QuerySort::Id)) { return Err(Invalid::new("after_value", "Incomplete cursor")); }
        let dir = match if f.has("dir") { f.string("dir")? } else { "asc" } {
            "asc" => Order::Asc, "desc" => Order::Desc, _ => return Err(Invalid::new("dir", "Expected asc or desc")),
        };
        let size = if f.has("size") { f.u32("size", 1, MAX_PAGE)? } else { MAX_PAGE.min(20) };${text ? `
        let search = desk::optional(&f, "q")?.trim();
        if search.chars().nth(200).is_some() { return Err(Invalid::new("q", "Enter at most 200 characters")); }` : ''}
        Ok(Self { filters, sort, dir, after, size${text ? ', search' : ''} })
    }
}
`;
}

export function deskFetch(model, pageSelect) {
  const text = model.fields.filter(f => f.type === 'text');
  return `    let DeskPage { filters, sort, dir, after, size${text.length ? ', search' : ''} } = req.bind_query::<DeskPage<'_>>()?;${text.length ? '\n    let terms; let tie; let seek;' : ''}
    let mut query = Record::select();
    for predicate in filters { query = query.filter(predicate); }${text.length ? `
    if !search.is_empty() {
        terms = [${text.map(f => `${f.col}.contains(search)`).join(', ')}];
        query = query.filter(hum::query::Predicate::any(&terms));
    }` : ''}
    let take = size + 1;
    let mut rows = ${pageSelect(text.length > 0, true)};
    let mut first = format!("{}?size={}", ADMIN_PATH, size);
    for (key, value) in req.query().fields() {
        if !value.is_empty() && !matches!(key.as_str(), "after" | "after_id" | "after_value" | "size") { desk::parameter(&mut first, key, value); }
    }
    let next = if rows.len() > size as usize {
        rows.pop();
        let last = &rows[size as usize - 1];
        let mut url = format!("{}&after_id={}", first, last.id);
        match &sort {
            QuerySort::Id => (),
            QuerySort::Number(_, _, show)${text.length ? ' | QuerySort::TextKey(_, _, show)' : ''} => desk::parameter(&mut url, "after_value", &show(last)),
        }
        if url.len() > 4096 { return Err(Response::error(400, "Shorten filters to leave space for the next cursor")); }
        Some(url)
    } else { None };`;
}

export function deskControls(model) {
  const old = aliases(model);
  return `        ui.el(HtmlTag::Form).class("list-tools").label("Filter and sort records").with(|ui| {
            ui.el(HtmlTag::Fieldset).with(|ui| {
                ui.el(HtmlTag::Legend).text("Filter and sort");${hasText(model) ? `
                ui.el(HtmlTag::Label).with(|ui| { ui.text("Search all text fields"); ui.el(HtmlTag::Input).attr(HtmlAttr::Type, "search").attr(HtmlAttr::Name, "q").attr(HtmlAttr::MaxLength, "200").attr(HtmlAttr::Value, search).empty(); });` : ''}
${model.fields.map((f,i) => {
    const key = `eq_${f.name}`, value = `req.query().get("${key}")${old.has(f.name) ? `.or_else(|| req.query().get("${f.name}"))` : ''}.unwrap_or("")`;
    return `                ui.el(HtmlTag::Label).with(|ui| {
                    ui.text(ADMIN_FIELDS[${i}].label); let value = ${value};
                    ${f.type === 'bool' ? `ui.el(HtmlTag::Select).attr(HtmlAttr::Name, "${key}").with(|ui| { for (v,label) in [("","Any"),("true","Yes"),("false","No")] { desk::choice(ui,v,label,value); } });` : `ui.el(HtmlTag::Input).attr(HtmlAttr::Type, "${f.type === 'text' ? 'text' : 'number'}").attr(HtmlAttr::Name, "${key}").attr(HtmlAttr::Value, value)${f.type === 'text' ? '.attr(HtmlAttr::MaxLength, "200")' : `.attr(HtmlAttr::Min, "${f.parent ? '1' : '-2147483648'}").attr(HtmlAttr::Max, "2147483647")`}.empty();`}
                });`;
  }).join('\n')}
                ui.el(HtmlTag::Label).with(|ui| { ui.text("Sort by"); ui.el(HtmlTag::Select).attr(HtmlAttr::Name, "sort").with(|ui| {
                    let selected = req.query().get("sort").unwrap_or("id");
                    desk::choice(ui,"id","Record ID",selected); desk::choice(ui,"revision","Revision",selected);
                    for field in ADMIN_FIELDS { desk::choice(ui,field.key,field.label,selected); }
                }); });
                ui.el(HtmlTag::Label).with(|ui| { ui.text("Direction"); ui.el(HtmlTag::Select).attr(HtmlAttr::Name, "dir").with(|ui| {
                    let selected = req.query().get("dir").unwrap_or("asc");
                    desk::choice(ui,"asc","Ascending",selected); desk::choice(ui,"desc","Descending",selected);
                }); });
                ui.el(HtmlTag::Label).with(|ui| { ui.text("Records per page"); ui.el(HtmlTag::Input).attr(HtmlAttr::Type, "number").attr(HtmlAttr::Name, "size").attr(HtmlAttr::Required, "").attr(HtmlAttr::Min, "1").attr(HtmlAttr::Max, &MAX_PAGE.to_string()).attr(HtmlAttr::Value, &size.to_string()).empty(); });
                ui.el(Div).class("filter-actions").with(|ui| { ui.el(HtmlTag::Button).class("action").text("Apply filters"); ui.el(A).href(ADMIN_PATH).text("Clear filters"); });
            });
        });`;
}

export const deskPager = `            if after.is_some() { ui.el(A).href(&first).text("First page"); }
            if let Some(url) = &next { ui.el(A).href(url).text("Next page"); }
`;

export const bulkHandler = `fn admin_bulk(db: &mut Database, req: &HtmlRequest) -> Response {
    let result = desk::selection(req).and_then(|rows| {
        for (id, revision) in rows { remove(db, Key(id), Version(revision))?; }
        Ok(Response::redirect(ADMIN_PATH))
    });
    // The router rolls the entire write transaction back on any error status.
    desk::conflict(req, result.unwrap_or_else(|e| admin_error(req, e)), ADMIN_PATH)
}
`;

// Emitted inside the generated HTTP exercise, against each model and each database.
export const deskExercise = `    {
      const {role,screen} = models.find(m => m.name === name);
      const view = await asRole(screens + '/' + first.id,role);
      assert.equal(view.status,200);
      const detailHtml = await view.text();
      for (const [field,parent] of links) {
        const canRead = models.find(m => m.name === parent).role === role;
        assert.equal(detailHtml.includes('href="/admin/' + parent + '/' + rows[0][field] + '"'),canRead);
      }
      if (screen) {
        const list = await (await asRole(screens,role)).text();
        const escaped = s => s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
        if (screen.title) assert.ok(list.includes('<h1>' + escaped(screen.title) + '</h1>'));
        if (screen.columns) {
          const header = /<thead>(.*?)<\\/thead>/s.exec(list)[1];
          const cells = [...header.matchAll(/<th>(.*?)<\\/th>/gs)].map(m => m[1]);
          assert.deepEqual(cells.slice(2,-1),screen.columns.map(k => escaped(screen.labels?.[k] ?? k[0].toUpperCase() + k.slice(1).replaceAll('_',' '))));
        }
      }
      const create = async body => {
        const r = await json('POST', collection, body);
        assert.equal(r.status, 201);
        return r.json();
      };
      const textKey = Object.keys(drafts[0]).find(k => typeof drafts[0][k] === 'string');
      const common = textKey ? {...bodies[0], [textKey]:'rack A %_! & end'} : bodies[0];
      const a = await create(common), b = await create(common);
      const row = r => 'name="row" value="' + r.id + ':' + r.revision + '"';
      const filters = new URLSearchParams(Object.entries(common).map(([k,v]) => ['eq_' + k, String(v)]));
      if (textKey) filters.set('q','%_! &');
      filters.set('sort', textKey || 'revision'); filters.set('dir','desc'); filters.set('size','1');
      const html = async path => { const r = await request(path); assert.equal(r.status,200,path); return r.text(); };
      const page = await html(screens + '?' + filters);
      assert.ok(page.includes(row(b)) && !page.includes(row(a)));
      const next = /href="([^"]+)">Next page</.exec(page)?.[1]; assert.ok(next);
      const second = await html(next.replaceAll('&amp;', '&'));
      assert.ok(second.includes(row(a)) && !second.includes(row(b)));
      const keys = Object.keys(common).filter(k => common[k] !== bodies[1][k]);
      if (keys.length >= 2) {
        const [x,y] = keys;
        const left = await create({...common,[x]:bodies[1][x]});
        const right = await create({...common,[y]:bodies[1][y]});
        const both = new URLSearchParams({['eq_'+x]:common[x],['eq_'+y]:common[y],sort:'id',dir:'desc',size:'1'});
        const exact = await html(screens + '?' + both);
        assert.ok(exact.includes(row(b)), 'Each filter must exclude the row which only matches the other');
        for (const r of [left,right]) assert.equal((await json('DELETE',collection + '/' + r.id,{revision:1})).status,204);
      }
      if (textKey) {
        const other = await create({...common,[textKey]:'rack A abc! & end'});
        const search = await html(screens + '?' + new URLSearchParams({q:'%_! &'}));
        assert.ok(search.includes(row(a)) && search.includes(row(b)) && !search.includes(row(other)));
        assert.equal((await json('DELETE',collection + '/' + other.id,{revision:1})).status,204);
      }
      const bulk = screens + '/_bulk/delete', pair = r => ['row',r.id + ':' + r.revision];
      assert.equal((await form(bulk,[pair(a),pair(a)])).status,422);
      assert.equal((await form(bulk,Array.from({length:17}, (_,i) => ['row',(i+1)+':1']))).status,422);
      assert.equal((await json('PUT',collection + '/' + b.id,{...common,revision:1})).status,200);
      assert.equal((await form(bulk,[pair(a),pair(b)])).status,409);
      assert.deepEqual(await (await request(collection + '/' + a.id)).json(),a);
      assert.equal((await form(bulk,[pair(a),pair({...b,revision:2})])).status,303);
      for (const r of [a,b]) assert.equal((await request(collection + '/' + r.id)).status,404);
    }
`;

export const deskPolicyTests = `  // Exercise the browser cookie path. A bearer write is not a CSRF test.
  const port = new URL(client.origin).port, host = 'hum-' + port + '.localhost:' + port, origin = 'http://' + host;
  const {request:send} = await import('node:http');
  const post = (path, headers, body = '') => new Promise((resolve,reject) => {
    const out = send({hostname:'127.0.0.1',port,path,method:'POST',headers:{Host:host,...headers}}, res => {
      res.resume(); res.on('end',() => resolve(res)); res.on('error',reject);
    }); out.on('error',reject); out.end(body);
  });
  const login = await post('/_hum/session',{...admin.headers,Origin:origin});
  assert.equal(login.statusCode,204);
  const cookie = login.headers['set-cookie'][0].split(';')[0], bulk = '/admin' + collection + '/_bulk/delete';
  for (const extra of [{},{Origin:'https://untrusted.example'}]) {
    assert.equal((await post(bulk,{Cookie:cookie,'Content-Type':'application/x-www-form-urlencoded',...extra},'row=1%3A1')).statusCode,403);
  }
  assert.equal((await post(bulk,{Cookie:cookie,Origin:origin,'Content-Type':'application/x-www-form-urlencoded'},'row=1%3A1')).statusCode,404);
  for (const [role,key] of roleKeys) {
    const directory = await (await client.request('/',key)).text();
    for (const m of models) {
      const path = '/' + m.name, screen = '/admin' + path;
      assert.equal(directory.includes('href="' + screen + '"'), m.role === role);
      if (m.role !== role) {
        for (const target of [screen, screen+'/new', screen+'/1', screen+'/1/edit', path, path+'/1', path+'/_query/rows', path+'/_query/summary']) {
          assert.equal((await client.request(target,key)).status,403,target);
        }
        for (const [method,target] of [['POST',path],['PUT',path+'/1'],['DELETE',path+'/1']]) assert.equal((await client.json(method,target,{},key)).status,403);
        for (const target of [screen,screen+'/1/edit',screen+'/1/delete',screen+'/_bulk/delete']) assert.equal((await client.form(target,{},key)).status,403);
      }
      for (const [field,parent] of Object.entries(m.parents)) {
        if (role !== m.role || role !== models.find(p => p.name === parent).role) {
          for (const target of [path+'/1/_parent/'+field, '/'+parent+'/1/_children/'+m.name+'/'+field]) assert.equal((await client.request(target,key)).status,403,target);
        }
      }
    }
  }
`;
