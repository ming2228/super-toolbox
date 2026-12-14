use std::{env, path::PathBuf};
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = env::current_exe()?.parent().unwrap().to_owned();
    let web = env::var_os("NODE_TOOLS_WEB")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("web"));
    let data = env::var_os("NODE_TOOLS_DATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("data"));
    let listener = tokio::net::TcpListener::bind(
        env::var("NODE_TOOLS_BIND").unwrap_or_else(|_| "127.0.0.1:3000".into()),
    )
    .await?;
    let app = node_tools_server::router(web, data, None)?;
    println!("Node Tools http://{}", listener.local_addr()?);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}
