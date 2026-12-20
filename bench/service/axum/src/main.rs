use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    response::{Html, IntoResponse, Response},
    routing::get,
};
use deadpool_postgres::{Manager, Pool};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    env,
    fmt::{Display, Write},
};
use tokio_postgres::{IsolationLevel, NoTls};

const LIST: &str = "SELECT id,body FROM notes ORDER BY id LIMIT 16";
const HEAD: &str = r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Notes</title><link rel="icon" href="data:,"></head><body><div id="hum-root"><ul>"#;
const TAIL: &str = "</ul></div></body></html>";

#[derive(Clone)]
struct Db {
    readers: Pool,
    writer: Pool,
}

#[derive(Serialize)]
struct Note {
    id: i32,
    body: String,
}

type Draft = BTreeMap<String, String>;

fn key(raw: &str) -> Result<i32, StatusCode> {
    if !matches!(raw.as_bytes().first(), Some(b'1'..=b'9')) {
        return Err(StatusCode::BAD_REQUEST);
    }
    raw.parse().map_err(|_| StatusCode::BAD_REQUEST)
}

fn pool(size: usize) -> Pool {
    let config = env::var("HUM_DATABASE").unwrap().parse().unwrap();
    Pool::builder(Manager::new(config, NoTls))
        .max_size(size)
        .build()
        .unwrap()
}

fn db_error(err: impl Display) -> StatusCode {
    eprintln!("{err}");
    StatusCode::INTERNAL_SERVER_ERROR
}

fn render(notes: &[Note]) -> String {
    let mut page = String::from(HEAD);
    for note in notes {
        write!(page, "<li>{}: ", note.id).unwrap();
        for ch in note.body.chars() {
            let escaped = match ch {
                '&' => "&amp;",
                '<' => "&lt;",
                '>' => "&gt;",
                '"' => "&quot;",
                '\'' => "&#39;",
                '\t' => "&#9;",
                '\r' => "&#13;",
                '\n' => "&#10;",
                _ => {
                    page.push(ch);
                    continue;
                }
            };
            page.push_str(escaped);
        }
        page.push_str("</li>");
    }
    page.push_str(TAIL);
    page
}

async fn read(db: Db, raw: Option<String>, page: bool) -> Result<Response, StatusCode> {
    let key = raw.as_deref().map(key).transpose()?;
    let mut client = db.readers.get().await.map_err(db_error)?;
    let tx = client
        .build_transaction()
        .isolation_level(IsolationLevel::RepeatableRead)
        .read_only(true)
        .start()
        .await
        .map_err(db_error)?;
    let rows = if let Some(id) = key {
        let stmt = tx
            .prepare_cached("SELECT id,body FROM notes WHERE id = $1")
            .await
            .map_err(db_error)?;
        tx.query(&stmt, &[&id]).await
    } else {
        let stmt = tx.prepare_cached(LIST).await.map_err(db_error)?;
        tx.query(&stmt, &[]).await
    }
    .map_err(db_error)?;
    let notes: Vec<_> = rows
        .into_iter()
        .map(|r| Note {
            id: r.get(0),
            body: r.get(1),
        })
        .collect();
    let reply = if page {
        Html(render(&notes)).into_response()
    } else {
        Json(notes).into_response()
    };
    tx.commit().await.map_err(db_error)?;
    Ok(reply)
}

enum Edit {
    Create(Draft),
    Update(Draft),
    Delete,
}
async fn write_note(db: Db, raw: String, edit: Edit) -> Result<StatusCode, StatusCode> {
    let id = key(&raw)?;
    let create = matches!(edit, Edit::Create(_));
    let mut client = db.writer.get().await.map_err(db_error)?;
    let tx = client
        .build_transaction()
        .isolation_level(IsolationLevel::Serializable)
        .start()
        .await
        .map_err(db_error)?;
    let count = match edit {
        Edit::Create(draft) | Edit::Update(draft) => {
            let body = draft.get("body").ok_or(StatusCode::UNPROCESSABLE_ENTITY)?.trim();
            if draft.len() != 1 || body.is_empty() || body.contains('\0') || body.chars().count() > 160 {
                return Err(StatusCode::UNPROCESSABLE_ENTITY);
            }
            let sql = if create {
                "INSERT INTO notes(id,body) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING"
            } else {
                "UPDATE notes SET body = $2 WHERE id = $1"
            };
            let stmt = tx.prepare_cached(sql).await.map_err(db_error)?;
            tx.execute(&stmt, &[&id, &body]).await
        }
        Edit::Delete => {
            let stmt = tx
                .prepare_cached("DELETE FROM notes WHERE id = $1")
                .await
                .map_err(db_error)?;
            tx.execute(&stmt, &[&id]).await
        }
    }
    .map_err(db_error)?;
    if count != 1 {
        return Err(if create {
            StatusCode::CONFLICT
        } else {
            StatusCode::NOT_FOUND
        });
    }
    tx.commit().await.map_err(db_error)?;
    Ok(if create {
        StatusCode::CREATED
    } else {
        StatusCode::NO_CONTENT
    })
}

#[tokio::main]
async fn main() {
    let routes = Router::new()
        .route("/notes", get(|State(db)| read(db, None, false)))
        .route("/board", get(|State(db)| read(db, None, true)))
        .route(
            "/notes/{id}",
            get(|State(db), Path(id)| read(db, Some(id), false))
                .post(|State(db), Path(id), Json(draft)| write_note(db, id, Edit::Create(draft)))
                .patch(|State(db), Path(id), Json(draft)| write_note(db, id, Edit::Update(draft)))
                .delete(|State(db), Path(id)| write_note(db, id, Edit::Delete)),
        )
        .with_state(Db {
            readers: pool(2),
            writer: pool(1),
        });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:4317")
        .await
        .unwrap();
    axum::serve(listener, routes).await.unwrap();
}
