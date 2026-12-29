mod config;

use std::{env, ffi::OsString};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    super_toolbox_server::run_script_worker_if_requested();
    if super_toolbox_server::run_if_guardian() {
        return Ok(());
    }
    if matches!(
        env::args_os().nth(1).as_deref().and_then(|v| v.to_str()),
        Some("--version" | "-V")
    ) {
        println!("{} {}", env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    // Remove bootstrap secrets before creating worker threads or starting any subprocess.
    let take = |key: &str| {
        let value = super_toolbox_server::config_env::var_os(key);
        env::remove_var(format!("SUPER_TOOLBOX_{key}"));
        env::remove_var(format!("NODE_TOOLS_{key}"));
        value
    };
    let initial = take("ROOT_PASSWORD");
    let file = take("ROOT_PASSWORD_FILE");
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
        .map_err(|e| format!("无法监听 {bind}，请检查 config.toml 或 SUPER_TOOLBOX_BIND: {e}"))?;
    let app = super_toolbox_server::standalone_router_with_origins(
        web,
        data,
        initial,
        file,
        web_enabled,
        web_origins,
    )?;
    let app = app.layer(axum::Extension(listener.local_addr()?));
    println!(
        "Super Toolbox Server {} http://{}",
        env!("CARGO_PKG_VERSION"),
        listener.local_addr()?
    );
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            if let Ok(mut term) = signal(SignalKind::terminate()) {
                tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
            } else {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
        super_toolbox_server::stop_project_runners();
    })
    .await?;
    Ok(())
}
