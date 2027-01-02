use std::process::ExitCode;

use y_relay::{start_relay, Config};

#[tokio::main]
async fn main() -> ExitCode {
    let config = match Config::from_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("y-relay: configuration invalide: {err}");
            return ExitCode::FAILURE;
        }
    };

    let relay = match start_relay(config).await {
        Ok(r) => r,
        Err(err) => {
            eprintln!("y-relay: échec démarrage serveur: {err}");
            return ExitCode::FAILURE;
        }
    };

    eprintln!(
        "y-relay: écoute publique sur {} (admin: {:?}, copie initiale: {}%)",
        relay.public_addr,
        relay.admin_addr,
        relay.state.config.copy_percent
    );

    if let Err(err) = shutdown_signal().await {
        eprintln!("y-relay: erreur écoute signal arrêt: {err}");
    }

    relay.shutdown();
    ExitCode::SUCCESS
}

async fn shutdown_signal() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate())?;
        tokio::select! {
            res = tokio::signal::ctrl_c() => res,
            _ = sigterm.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await
    }
}
