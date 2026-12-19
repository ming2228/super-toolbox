mod config;

use std::{env, ffi::OsString};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Remove bootstrap secrets before creating worker threads or starting any subprocess.
    let take = |key: &str| {
        let value = env::var_os(key);
        env::remove_var(key);
        value
    };
    let initial = take("NODE_TOOLS_ROOT_PASSWORD");
    let file = take("NODE_TOOLS_ROOT_PASSWORD_FILE");
    tokio::runtime::Runtime::new()?.block_on(run(initial, file))
}

async fn run(
    initial: Option<OsString>,
    file: Option<OsString>,
) -> Result<(), Box<dyn std::error::Error>> {
    let config::Settings {
        bind,
        data,
        web,
        web_enabled,
        web_origins,
    } = config::load()?;
    let listener = tokio::net::TcpListener::bind(&bind)
        .await
        .map_err(|e| format!("无法监听 {bind}，请检查 config.toml 或 NODE_TOOLS_BIND: {e}"))?;
    let app = node_tools_server::standalone_router_with_origins(
        web,
        data,
        initial,
        file,
        web_enabled,
        web_origins,
    )?;
    let app = app.layer(axum::Extension(listener.local_addr()?));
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
