use axum::{extract::State, routing::get, Json, Router};
use tokio::net::TcpListener;

async fn count(State(value): State<u32>) -> Json<u32> {
    Json(value)
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let app = Router::new().route("/api/count", get(count)).with_state(0u32);
    let listener = TcpListener::bind("0.0.0.0:4317").await?;
    axum::serve(listener, app).await
}
