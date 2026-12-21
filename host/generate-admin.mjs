import { modelRole, deskBindings, deskShared, deskControls, deskFetch, deskPager, bulkHandler, transferSource } from './generate-desk.mjs';
import { pageSelect, sortCase, searchableRefs } from './generate-query.mjs';

// Schema identifiers have already been validated by the model generator. Defaults
// are data: quote them for Rattle here and let the typed view escape them for HTML.
function literal(value) {
  return '"' + String(value).replace(/["\\\p{Cc}\u2028\u2029]/gu,
    c => `\\u{${c.codePointAt(0).toString(16)}}`) + '"';
}
const title = name => name[0].toUpperCase() + name.slice(1).replaceAll('_', ' ');
const count = (n, singular) => `${n} ${singular}${n === 1 ? '' : 's'}`;
const path = model => `/admin/${model.name}`;

function shell(name, exported = false) {
  return `    ${exported ? 'pub(super) ' : ''}fn shell(ui: &mut Page, req: &Request, content: impl FnOnce(&mut Page)) {
        ui.el(A).class("skip").href("#main").text("Skip to content");
        ui.el(Header).class("mast").with(|ui| {
            ui.el(Div).class("mast-inner").with(|ui| {
                ui.el(A).class("brand").href("/").with(|ui| {
                    ui.el(Span).class("brand-mark").attr(Attr::AriaHidden, "true").text("H");
                    ui.el(Span).text(${literal(title(name))});
                });
                ui.el(Span).class("mast-label").text("Administration");
                if req.${exported ? 'has_browser_session' : 'has_session'}() { ui.post("/_hum/session").class("account").with(|ui| {
                    ui.el(Button).attr(Attr::Name, "logout").attr(Attr::Value, "1").text("Sign out");
                }); }
            });
        });
        ui.el(Main).attr(Attr::Id, "main").attr(Attr::TabIndex, "-1").with(content);
        ui.el(Footer).class("foot").with(|ui| {
            ui.el(Span).text("Hum / Administration");
            ui.el(A).href("/").text("Model directory");
        });
    }
`;
}

export function adminLayout(name) {
  return `//! Application-owned dashboard layout. Keep the content callback and the local sign-out form.
use hum::{Attr, Page, Request, Tag::*};

${shell(name, true).replace(/^    /gm, '')}`;
}

export function adminRoot(name, models, modern) {
  const entries = models.map(m => {
    const schema = m.fields.map(f => m.admin?.labels?.[f.name] ?? f.name).join(', ');
    const entry = `directory_entry(ui, ${literal(m.admin?.title ?? title(m.name))}, "/admin/${m.name}", ${literal(schema)}, "${count(m.fields.length, 'field')} · ${count(m.refs.length, 'reference')}");`;
    return '                ' + (modern ? `if req.has_role("${modelRole(m)}") { ${entry} }` : entry);
  }).join('\n');
  return `
${modern ? 'mod admin_layout;\n' : ''}// Shared server-rendered components. All dynamic text and attributes pass through Hum's typed view.
mod admin_ui {
    use hum::{Attr, Json, Page, Request, Response, Tag::*};

${modern ? '    use super::admin_layout::shell;\n' + deskShared : shell(name)}\
    pub(super) fn page(req: &Request, status: u16, title: &str, content: impl FnOnce(&mut Page)) -> Response {
        Response::html(status, &format!("{} · {}", title, ${literal(title(name))}), |ui| shell(ui, req, content))
    }
    pub(super) fn trail(ui: &mut Page, model: &str, base: &str, current: Option<&str>) {
        ui.el(Nav).class("trail").label("Breadcrumb").with(|ui| {
            ui.el(A).href("/").text("Directory");
            if let Some(current) = current {
                ui.el(A).href(base).text(model);
                ui.el(Span).attr(Attr::AriaCurrent, "page").text(current);
            } else { ui.el(Span).attr(Attr::AriaCurrent, "page").text(model); }
        });
    }
    pub(super) fn heading(ui: &mut Page, label: &str, title: &str, description: &str) {
        ui.el(Header).class("page-heading").with(|ui| {
            ui.el(P).class("eyebrow").text(label);
            ui.el(H1).text(title);
            ui.el(P).class("lede").text(description);
        });
    }
    pub(super) fn action(ui: &mut Page, url: &str, text: &str) { ui.el(A).class("action").href(url).text(text); }
    pub(super) fn revision(ui: &mut Page, value: &str) {
        ui.el(Input).attr(Attr::Type, "hidden").attr(Attr::Name, "revision").attr(Attr::Value, value).empty();
    }
    fn directory_entry(ui: &mut Page, name: &str, url: &str, fields: &str, summary: &str) {
        ui.el(Li).with(|ui| { ui.el(A).class("directory-link").href(url).with(|ui| {
            ui.el(Div).with(|ui| { ui.el(H3).text(name); ui.el(P).class("field-names").text(fields); });
            ui.el(Small).text(summary);
            ui.el(Span).class("arrow").attr(Attr::AriaHidden, "true").text("→");
        }); });
    }
    pub(super) fn overview(req: &Request) -> Response {
        page(req, 200, "Model directory", |ui| {
            heading(ui, "Workspace overview", "Model directory", "Choose a model to browse its records, follow relationships, or make changes.");
            ui.el(Section).class("panel").with(|ui| {
                ui.el(H2).class("section-label").text("${modern ? 'Your collections' : 'Collections / ' + count(models.length, 'model')}");
                ui.el(Ul).class("directory").with(|ui| {
${entries}
                });
            });
        })
    }

${models.some(m => m.fields.some(f => f.type === 'text')) ? `    // Browsers submit all textarea line breaks as CRLF. Count the displayed
    // characters, but leave JSON input and unchanged stored values intact.
    pub(super) fn normalize(value: &str) -> String {
        let mut out = String::with_capacity(value.len());
        let mut cr = false;
        for c in value.chars() {
            if !cr || c != '\\n' { out.push(if c == '\\r' { '\\n' } else { c }); }
            cr = c == '\\r';
        }
        out
    }
    pub(super) fn text(f: &hum::Fields<'_>, key: &'static str, form: bool) -> Result<String, hum::Invalid> {
        if !form { return Ok(f.text(key, 200)?.to_string()); }
        let value = normalize(f.text(key, 400)?);
        if value.chars().nth(200).is_some() { return Err(hum::Invalid::new(key, "Enter at most 200 characters")); }
        Ok(value)
    }
` : ''}
    pub(super) enum Kind { Text, Integer, Bool, Reference(&'static str, &'static str${modern ? ", &'static str" : ''}) }
    pub(super) struct Field {
        pub(super) key: &'static str, pub(super) label: &'static str, pub(super) initial: &'static str,
        pub(super) kind: Kind,
    }
    impl Field {
        pub(super) fn display(&self, ui: &mut Page, value: &str${modern ? ', req: &Request' : ''}) {
            match self.kind {
                Kind::Reference(parent, url${modern ? ', role' : ''}) => { ${modern ? 'if req.has_role(role) { ' : ''}ui.el(A).href(&format!("{}/{}", url, value)).text(&format!("{} #{}", parent, value));${modern ? ' } else { ui.text(value); }' : ''} }
                Kind::Bool => { ui.el(Span).class("value-bool").text(if value == "true" { "Yes" } else { "No" }); }
                _ => ui.text(value),
            }
        }
        pub(super) fn input(&self, ui: &mut Page, value: &str, bad: &str${modern ? ', req: &Request' : ''}) {
            let id = format!("field-{}", self.key);
            let help = format!("hint-{}", self.key);
            ui.el(Div).class("field").with(|ui| {
                ui.el(Label).attr(Attr::For, &id).text(self.label);
                let is_bad = bad == self.key;
                let control = ui.el(match self.kind { Kind::Text => Textarea, Kind::Bool => Select, _ => Input })
                    .attr(Attr::Name, self.key).attr(Attr::Id, &id).attr(Attr::Required, "").attr(Attr::AriaDescribedBy, &help);
                let control = if is_bad { control.attr(Attr::AriaInvalid, "true") } else { control };
                match self.kind {
                    Kind::Text => control.attr(Attr::Rows, "2").attr(Attr::MaxLength, "400").text(value),
                    Kind::Bool => control.with(|ui| {
                        for (v, label) in [("", "Choose a value"), ("true", "Yes"), ("false", "No")] {
                            let item = ui.el(Choice).attr(Attr::Value, v);
                            if value == v { item.attr(Attr::Selected, "").text(label); } else { item.text(label); }
                        }
                    }),
                    _ => control.attr(Attr::Type, "number").attr(Attr::Step, "1").attr(Attr::Value, value)
                        .attr(Attr::Min, if matches!(self.kind, Kind::Reference(_, _${modern ? ', _' : ''})) { "1" } else { "-2147483648" })
                        .attr(Attr::Max, "2147483647").empty(),
                }
                ui.el(P).class("hint").attr(Attr::Id, &help).with(|ui| {
                    if is_bad { ui.el(Strong).text("Check this field. "); }
                    match self.kind {
                        Kind::Reference(parent, url${modern ? ', role' : ''}) => { ui.text("Enter an existing record ID. "); ${modern ? 'if req.has_role(role) { ' : ''}ui.el(A).href(url).text(&format!("Browse {}", parent));${modern ? ' }' : ''} }
                        Kind::Integer => ui.text("Use a whole number from −2,147,483,648 to 2,147,483,647."),
                        Kind::Text => ui.text("Enter 1 to 200 characters."),
                        Kind::Bool => ui.text("Choose Yes or No."),
                    }
                });
            });
        }
    }
    pub(super) fn issue(ui: &mut Page, status: u16, info: Option<&Json>) {
        ui.el(Div).class("notice").attr(Attr::Role, "alert").with(|ui| {
            ui.el(Strong).text(match status { 409 => "Change not saved", 422 => "Check the form", 404 => "Record not found", _ => "Request not completed" });
            let message = if status < 500 { info.and_then(|j| j.get("error")).and_then(Json::as_str) } else { None };
            ui.el(P).text(message.unwrap_or("The request could not be completed. Return to the collection and try again."));
        });
    }
    pub(super) fn error(req: &Request, err: Response, url: &str, label: &str) -> Response {
        let info = Json::parse(err.body());
        page(req, err.status(), "Request not completed", |ui| {
            heading(ui, "Administration", "Request not completed", "Review the message before trying again.");
            issue(ui, err.status(), info.as_ref()); action(ui, url, label);
        })
    }
    pub(super) fn conflict(req: &Request, response: Response, back: &str) -> Response {
        if !matches!(response.status(), 303 | 500) { return response; }
        response.on_conflict(|ui| shell(ui, req, |ui| {
            heading(ui, "Write conflict", "Changes were not saved", "Another write took priority. Review the current records before trying again.");
            action(ui, back, "Review collection");
        }))
    }
}
fn register_overview(app: &mut Router<Database>) {
    app.read("/", |_, req| admin_ui::overview(req));
}
`;
}

const wireValue = (f, row) => f.type === 'bool' ? `if ${row}.${f.name} == 1 { "true" } else { "false" }`
  : f.type === 'text' ? `&${row}.${f.name}` : `&${row}.${f.name}.to_string()`;

function relatedScreen(model, links) {
  const text = model.fields.find(f => f.type === 'text');
  return `fn admin_related(db: &Database, req: &HtmlRequest) -> HttpResult {
    use HtmlTag::*;
    let page = related_rows(db, req)?;
    let label = match req.params().single("field") {
${links.map(([f,p]) => `        Some("${f.name}") => ${literal((p.admin?.title ?? title(p.name)) + ' · ' + (model.admin?.labels?.[f.name] ?? title(f.name)))},`).join('\n')}
        _ => return Err(missing()),
    };
    let next = if let Some(id) = page.next {
        let mut url = format!("{}?after_id={}", req.path(), id);
        for (key,value) in req.query().fields() { if key != "after_id" && !value.is_empty() { desk::parameter(&mut url,key,value); } }
        if url.len() > 4096 { return Err(Response::error(400, "Shorten filters to leave space for the next cursor")); }
        Some(url)
    } else { None };
    Ok(desk::page(req, 200, "Related record search", |ui| {
        desk::trail(ui, ADMIN_MODEL, ADMIN_PATH, Some("Related search"));
        desk::heading(ui, ADMIN_MODEL, "Search related records", "Match text in the parent and narrow the child records. Results are in record ID order.");
        ui.el(Form).class("list-tools").with(|ui| { ui.el(Fieldset).with(|ui| {
            ui.el(Legend).text(label);
            ui.el(Label).with(|ui| { ui.text("Parent text contains"); ui.el(Input).attr(HtmlAttr::Name,"parent_q").attr(HtmlAttr::Type,"search").attr(HtmlAttr::MaxLength,"400").attr(HtmlAttr::Value,req.query().get("parent_q").unwrap_or("")).empty(); });${text ? `
            ui.el(Label).with(|ui| { ui.text("Child text contains"); ui.el(Input).attr(HtmlAttr::Name,"q").attr(HtmlAttr::Type,"search").attr(HtmlAttr::MaxLength,"400").attr(HtmlAttr::Value,req.query().get("q").unwrap_or("")).empty(); });` : ''}
            for field in ADMIN_FIELDS {
                let key = format!("eq_{}",field.key); let value = req.query().get(&key).unwrap_or("");
                ui.el(Label).with(|ui| {
                    ui.text(&format!("{} equals",field.label));
                    match field.kind {
                        desk::Kind::Bool => ui.el(Select).attr(HtmlAttr::Name,&key).with(|ui| { for (k,v) in [("","Any"),("true","Yes"),("false","No")] { desk::choice(ui,k,v,value); } }),
                        desk::Kind::Text => {
                            let hex = format!("hex_{}",field.key);
                            if let Some(encoded) = req.query().get(&hex) {
                                ui.text(" (hex UTF-8)");
                                ui.el(Input).attr(HtmlAttr::Type,"text").attr(HtmlAttr::MaxLength,"1600").attr(HtmlAttr::Name,&hex).attr(HtmlAttr::Value,encoded).empty();
                            } else {
                                ui.el(Input).attr(HtmlAttr::Type,"text").attr(HtmlAttr::MaxLength,"400").attr(HtmlAttr::Name,&key).attr(HtmlAttr::Value,value).empty();
                            }
                        },
                        _ => ui.el(Input).attr(HtmlAttr::Type,"number").attr(HtmlAttr::Step,"1").attr(HtmlAttr::Name,&key).attr(HtmlAttr::Value,value).empty(),
                    }
                });
            }
            ui.el(Div).class("filter-actions").with(|ui| { ui.el(Button).class("action").text("Find matching records"); ui.el(A).href(req.path()).text("Clear filters"); });
        }); });
        if page.items.is_empty() { ui.el(P).class("empty").text("No matching records on this page."); }
        else { ui.el(Ul).class("related-results").with(|ui| { for row in &page.items {
            if let Some(id) = row.get("id").and_then(Json::as_i64) {
                ui.el(Li).with(|ui| { ui.el(A).href(&admin_path(id)).text(&format!("Record #{}",id));${text ? `
                    if let Some(text) = row.get("${text.name}").and_then(Json::as_str) { ui.el(Span).text(text); }` : ''} });
            }
        } }); }
        if let Some(url) = &next { ui.el(Nav).class("pager").label("Matching records").with(|ui| { ui.el(A).href(url).text("Next page"); }); }
    }))
}
`;
}

export function adminSource(model, models, modern, current = false) {
  const {fields, refs, name} = model, base = path(model), label = model.admin?.title ?? title(name);
  const req = modern ? ', req' : '';
  const links = current ? searchableRefs(model, models) : [];
  const children = models.flatMap(m => m.refs.filter(f => f.parent.name === name).map(f => [m, f]));
  const previews = model.admin?.columns ? model.admin.columns.map(k => fields.find(f => f.name === k)) : fields.slice(0, 2);
  const text = fields.filter(f => f.type === 'text');
  const types = {text:'Text', integer:'Integer', bool:'Bool'};
  const specs = fields.map(f => {
    const parent = f.parent && models.find(m => m.name === f.parent.name);
    const kind = parent ? `Reference(${literal(parent.admin?.title ?? title(parent.name))}, ${literal(path(parent))}${modern ? ', ' + literal(modelRole(parent)) : ''})` : types[f.type];
    return `    desk::Field { key: "${f.name}", label: ${literal(model.admin?.labels?.[f.name] ?? title(f.name))}, initial: ${literal(f.default ?? '')}, kind: desk::Kind::${kind} },`;
  }).join('\n');
  return `
use super::admin_ui as desk;
use hum::{Attr as HtmlAttr, Request as HtmlRequest, Tag as HtmlTag};

const ADMIN_PATH: &str = "${base}";
const ADMIN_MODEL: &str = ${literal(label)};
const ADMIN_FIELDS: &[desk::Field] = &[
${specs}
];
impl Record {
    fn admin_values(&self, mut visit: impl FnMut(&desk::Field, &str)) {
${fields.map((f,i) => `        visit(&ADMIN_FIELDS[${i}], ${wireValue(f,'self')});`).join('\n')}
    }
}
fn admin_path(id: i64) -> String { format!("{}/{}", ADMIN_PATH, id) }
fn admin_error(req: &HtmlRequest, error: Response) -> Response { desk::error(req, error, ADMIN_PATH, "Back to collection") }
fn admin_row(db: &Database, req: &HtmlRequest) -> Result<Record, Response> {
    let key = req.bind_params::<Key>()?;
    db.select(Record::select().filter(ID.eq(key.0)))?.pop().ok_or_else(missing)
}
${modern ? deskBindings(model,sortCase) + bulkHandler : ''}${current ? transferSource(model) : ''}${links.length ? relatedScreen(model,links) : ''}\
fn admin_list(db: &Database, req: &HtmlRequest) -> HttpResult {
    use HtmlTag::{A, Div, H2, Nav, P, Tbody, Td, Th, Thead, Tr};
${modern ? deskFetch(model, pageSelect) : `    let page = req.bind_query::<Page>()?;
    let ${refs.length ? 'mut ' : ''}query = Record::select();
    let ${refs.length ? 'mut ' : ''}first = format!("{}?size={}", ADMIN_PATH, page.size);
${refs.map(f => `    if let Some(id) = page.${f.name} { query = query.filter(${f.col}.eq(id)); first.push_str(&format!("&${f.name}={}", id)); }`).join('\n')}
    let mut rows = db.select(query.page(Keyset::Id(ID, page.after), Order::Asc, page.size + 1))?;
    let more = rows.len() > page.size as usize;
    if more { rows.pop(); }`}
    Ok(desk::page(req, 200, ADMIN_MODEL, |ui| {
        desk::trail(ui, ADMIN_MODEL, ADMIN_PATH, None);
        desk::heading(ui, "Collection", ADMIN_MODEL, "${modern ? 'Filter and sort the collection, or open a record to see all fields and its current revision.' : 'Browse records by ID. Open a record to see all fields and its current revision.'}");
        ui.el(Div).class("toolbar").with(|ui| {
            ui.el(H2).text("Records"); ${current ? `ui.el(Div).class("transfer-links").with(|ui| {
                ui.el(A).href("${base}/_transfer").text("Import / export");
${links.map(([f,p]) => `                if req.has_role("${modelRole(p)}") { ui.el(A).href("${base}/_related/${f.name}").text(${literal('Search by ' + (p.admin?.title ?? title(p.name)) + ' · ' + (model.admin?.labels?.[f.name] ?? title(f.name)))}); }`).join('\n')}
                desk::action(ui, "${base}/new", "Create record");
            });` : `desk::action(ui, "${base}/new", "Create record");`}
        });
${modern ? deskControls(model) : refs.map(f => `        if let Some(id) = page.${f.name} { ui.el(P).class("filter").with(|ui| {
            ui.text("${title(f.name)}: "); ui.el(A).href(&format!("${path(f.parent)}/{}", id)).text(&format!("${title(f.parent.name)} #{}", id));
        }); }`).join('\n')}
        if rows.is_empty() { ui.el(Div).class("empty").with(|ui| {
            ui.el(H2).text("No records on this page"); ui.el(P).text("Browse from the beginning, or create a record to add it to this collection.");
        }); } else {
${modern ? `            ui.post("${base}/_bulk/delete").class("bulk-action").with(|ui| {\n` : ''}\
            ui.el(Div).class("table-scroll").attr(HtmlAttr::Role, "region").label("Scrollable record list").attr(HtmlAttr::TabIndex, "0").with(|ui| {
                ui.el(HtmlTag::Table).label(ADMIN_MODEL).with(|ui| {
                    ui.el(Thead).with(|ui| { ui.el(Tr).with(|ui| {
${modern ? '                        ui.el(Th).text("Select");\n' : ''}\
                        ui.el(Th).text("Record");
${previews.map(f => `                        ui.el(Th).text(ADMIN_FIELDS[${fields.indexOf(f)}].label);`).join('\n')}
                        ui.el(Th).text("Revision");
                    }); });
                    ui.el(Tbody).with(|ui| { for row in &rows { ui.el(Tr).with(|ui| {
${modern ? `                        ui.el(Td).with(|ui| { ui.el(HtmlTag::Label).class("row-check").with(|ui| { ui.el(HtmlTag::Input).attr(HtmlAttr::Type, "checkbox").attr(HtmlAttr::Name, "row").attr(HtmlAttr::Value, &format!("{}:{}", row.id, row.revision)).label(&format!("Select record #{}", row.id)).empty(); }); });\n` : ''}\
                        ui.el(Th).with(|ui| { ui.el(A).href(&admin_path(row.id)).text(&format!("#{}", row.id)); });
${previews.map(f => `                        ui.el(Td).with(|ui| ADMIN_FIELDS[${fields.indexOf(f)}].display(ui, ${wireValue(f,'row')}${req}));`).join('\n')}
                        ui.el(Td).class("number").text(&row.revision.to_string());
                    }); } });
                });
            });
${modern ? `            ui.el(HtmlTag::Details).class("removal").with(|ui| {
                ui.el(HtmlTag::Summary).text("Delete selected records");
                ui.el(P).text("Select up to 16 records on this page. All must still have the displayed revisions. Deletion cannot be undone.");
                ui.el(HtmlTag::Button).class("danger").text("Confirm selected deletions");
            });
            });\n` : ''}        }
        ui.el(Nav).class("pager").label("Record list navigation").with(|ui| {
${modern ? deskPager : `            if page.after.is_some() { ui.el(A).href(&first).text("First page"); }
${refs.length ? `            if ${refs.map(f => `page.${f.name}.is_some()`).join(' || ')} { ui.el(A).href(ADMIN_PATH).text("Clear filters"); }\n` : ''}            if more { if let Some(last) = rows.last() { ui.el(A).href(&format!("{}&after={}", first, last.id)).text("Next page"); } }
`}\
            ui.el(P).text(&format!("{} {} on this page", rows.len(), if rows.len() == 1 { "record" } else { "records" }));
        });
    }))
}
fn admin_detail(req: &HtmlRequest, row: &Record) -> Response {
    use HtmlTag::{Button, Dd, Details, Div, Dl, Dt, H2, P, Section, Summary};
    let path = admin_path(row.id);
    let name = format!("{} #{}", ADMIN_MODEL, row.id);
    desk::page(req, 200, &name, |ui| {
        desk::trail(ui, ADMIN_MODEL, ADMIN_PATH, Some("Record"));
        desk::heading(ui, "Record detail", &name, &format!("Current revision: {}", row.revision));
        ui.el(Div).class("toolbar").with(|ui| { ui.el(H2).text("Fields"); desk::action(ui, &format!("{}/edit", path), "Edit record"); });
        ui.el(Dl).class("properties").with(|ui| { row.admin_values(|field, value| {
            ui.el(Div).with(|ui| { ui.el(Dt).text(field.label); ui.el(Dd).with(|ui| field.display(ui, value${req})); });
        }); });
${children.length ? `        ui.el(Section).class("related").with(|ui| {
            ui.el(H2).text("Related records");
            ui.el(HtmlTag::Ul).with(|ui| {
${children.map(([m,f]) => `                ${modern ? `if req.has_role("${modelRole(m)}") { ` : ''}ui.el(HtmlTag::Li).with(|ui| { ui.el(HtmlTag::A).href(&format!("${path(m)}?${modern ? 'eq_' : ''}${f.name}={}", row.id)).text(${literal((m.admin?.title ?? title(m.name)) + ' · ' + (m.admin?.labels?.[f.name] ?? title(f.name)))}); });${modern ? ' }' : ''}`).join('\n')}
            });
        });\n` : ''}        ui.el(Details).class("removal").with(|ui| {
            ui.el(Summary).text("Delete this record");
            ui.el(P).text(&format!("Permanently delete {} at revision {}? This cannot be undone.", name, row.revision));
            ui.post(&format!("{}/delete", path)).with(|ui| {
                desk::revision(ui, &row.revision.to_string()); ui.el(Button).class("danger").text("Confirm deletion");
            });
        });
    })
}
fn admin_form(req: &HtmlRequest, id: Option<i64>, row: Option<&Record>, error: Option<&Response>) -> Response {
    use HtmlTag::{A, Button, Div, H2, P};
    let title = match id { Some(n) => format!("Edit {} #{}", ADMIN_MODEL, n), None => format!("Create {} record", ADMIN_MODEL) };
    let url = id.map(admin_path);
    let action = url.as_ref().map(|p| format!("{}/edit", p));
    let status = error.map_or(200, |e| e.status());
    let info = error.and_then(|e| Json::parse(e.body()));
    let bad = info.as_ref().and_then(|j| j.get("field")).and_then(Json::as_str).unwrap_or("");
    desk::page(req, status, &title, |ui| {
        desk::trail(ui, ADMIN_MODEL, ADMIN_PATH, Some(if id.is_some() { "Edit" } else { "Create" }));
        desk::heading(ui, "Record editor", &title, "All fields are required.");
        if error.is_some() {
            desk::issue(ui, status, info.as_ref());
            if let Some(field) = ADMIN_FIELDS.iter().find(|field| field.key == bad) {
                ui.el(A).class("jump").href(&format!("#field-{}", field.key)).text(&format!("Go to {}", field.label));
            }
            if let Some(path) = &url { if status == 409 || bad == "revision" {
                ui.el(P).class("review").with(|ui| { ui.text("Keep a copy of your changes, then "); ui.el(A).href(path).text("review the latest record"); ui.text(" before editing again."); });
            } }
        }
        ui.post(action.as_deref().unwrap_or(ADMIN_PATH)).class("editor").with(|ui| {
            ui.el(H2).class("section-label").text("Record fields");
            if let Some(data) = req.form() {
                if id.is_some() { desk::revision(ui, data.single("revision").unwrap_or("")); }
                for field in ADMIN_FIELDS { field.input(ui, data.single(field.key).unwrap_or(""), bad${req}); }
            } else if let Some(row) = row {
                desk::revision(ui, &row.revision.to_string());
                row.admin_values(|field, value| field.input(ui, value, bad${req}));
            } else { for field in ADMIN_FIELDS { field.input(ui, field.initial, bad${req}); } }
            ui.el(Div).class("form-actions").with(|ui| {
                ui.el(Button).class("action").text(if id.is_some() { "Save changes" } else { "Create record" });
                ui.el(A).href(url.as_deref().unwrap_or(ADMIN_PATH)).text("Cancel");
            });
        });
    })
}
fn admin_create(db: &mut Database, req: &HtmlRequest) -> Response {
    let result = req.bind_form::<${text.length ? 'FormDraft' : 'Draft'}>().and_then(|draft| create(db, draft${text.length ? '.0' : ''}));
    let response = match result {
        // Reuse the API's allocated ID rather than reading a sequence after the write.
        Ok(saved) => match Json::parse(saved.body()).and_then(|j| j.get("id").and_then(Json::as_i64)) {
            Some(id) => Response::redirect(&admin_path(id)), None => admin_error(req, Response::error(500, "Missing created record ID")),
        },
        Err(e) => admin_form(req, None, None, Some(&e)),
    };
    desk::conflict(req, response, ADMIN_PATH)
}
fn admin_edit(db: &mut Database, req: &HtmlRequest) -> Response {
    let key = match req.bind_params::<Key>() { Ok(k) => k, Err(e) => return admin_error(req, e) };
    let id = key.0;
    let result = ${text.length ? `req.bind_form::<FormEdit>().and_then(|form| {
        let mut edit = form.0;
        if ${text.map(f => `edit.draft.${f.name}.contains('\\n')`).join(' || ')} {
            let row = admin_row(db, req)?;
            if row.revision != i64::from(edit.revision) { return Err(Response::error(409, "Revision has changed")); }
${text.map(f => `            if row.${f.name}.contains('\\r') && desk::normalize(&row.${f.name}) == edit.draft.${f.name} { edit.draft.${f.name} = row.${f.name}; }`).join('\n')}
        }
        replace(db, key, edit)
    })` : 'req.bind_form::<Edit>().and_then(|edit| replace(db, key, edit))'};
    let response = match result {
        Ok(_) => Response::redirect(&admin_path(id)),
        Err(e) if e.status() == 404 => admin_error(req, e),
        Err(e) => admin_form(req, Some(id), None, Some(&e)),
    };
    desk::conflict(req, response, ADMIN_PATH)
}
fn admin_delete(db: &mut Database, req: &HtmlRequest) -> Response {
    let key = match req.bind_params::<Key>() { Ok(k) => k, Err(e) => return admin_error(req, e) };
    let id = key.0;
    let response = match req.bind_form::<Version>().and_then(|v| remove(db, key, v)) {
        Ok(_) => Response::redirect(ADMIN_PATH),
        Err(e) if e.status() == 404 => admin_error(req, e),
        Err(e) => desk::error(req, e, &admin_path(id), "Review current record"),
    };
    desk::conflict(req, response, ADMIN_PATH)
}
pub(super) fn register_admin(app: &mut Router<Database>) {
    app.read(ADMIN_PATH, |db, req| admin_list(db, req).unwrap_or_else(|e| admin_error(req, e)));
    app.read("${base}/new", |_, req| admin_form(req, None, None, None));
${current ? `    app.read("${base}/_transfer", |db, req| transfer(db,req,false).unwrap_or_else(|e| admin_error(req,e)));
    app.read("${base}/_export", |db, req| transfer(db,req,true).unwrap_or_else(|e| admin_error(req,e)));
    app.post("${base}/_import", admin_import);
${links.length ? `    app.read("${base}/_related/:field", |db, req| admin_related(db,req).unwrap_or_else(|e| admin_error(req,e)));\n` : ''}` : ''}\
    app.read("${base}/:id", |db, req| match admin_row(db, req) {
        Ok(row) => admin_detail(req, &row), Err(e) => admin_error(req, e),
    });
    app.read("${base}/:id/edit", |db, req| match admin_row(db, req) {
        Ok(row) => admin_form(req, Some(row.id), Some(&row), None), Err(e) => admin_error(req, e),
    });
${modern ? `    app.post("${base}/_bulk/delete", admin_bulk);\n` : ''}\
    app.post(ADMIN_PATH, admin_create);
    app.post("${base}/:id/edit", admin_edit);
    app.post("${base}/:id/delete", admin_delete);
}
`;
}
