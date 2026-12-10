//! Endpoint selection: a host can be reachable through several addresses
//! (VPN1, VPN2, public IP...). All are tried at once and the first reachable
//! one *in priority order* wins.

use std::time::Duration;

use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::error::{CoreError, Result};
use crate::i18n::tr;
use crate::model::Endpoint;

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

/// Opens a TCP connection to one specific endpoint.
pub async fn connect(endpoint: &Endpoint) -> Result<TcpStream> {
    connect_with_timeout(endpoint, CONNECT_TIMEOUT)
        .await
        .map_err(|reason| CoreError::Connect {
            address: display(endpoint),
            reason,
        })
}

/// Connects to every endpoint concurrently and returns the highest-priority
/// one that answered, together with its open connection.
pub async fn first_reachable(endpoints: &[Endpoint]) -> Result<(Endpoint, TcpStream)> {
    if let [only] = endpoints {
        return Ok((only.clone(), connect(only).await?));
    }

    let attempts: Vec<_> = endpoints
        .iter()
        .cloned()
        .map(|ep| {
            tokio::spawn(async move {
                let result = connect_with_timeout(&ep, PROBE_TIMEOUT).await;
                (ep, result)
            })
        })
        .collect();

    let mut failures = Vec::new();
    let mut attempts = attempts.into_iter();
    for attempt in attempts.by_ref() {
        match attempt.await {
            Ok((ep, Ok(stream))) => {
                // Lower-priority attempts are no longer needed.
                for rest in attempts {
                    rest.abort();
                }
                return Ok((ep, stream));
            }
            Ok((ep, Err(reason))) => failures.push(format!("{}: {reason}", name(&ep))),
            Err(e) => failures.push(e.to_string()),
        }
    }
    Err(CoreError::Unreachable(failures.join("; ")))
}

async fn connect_with_timeout(
    endpoint: &Endpoint,
    limit: Duration,
) -> std::result::Result<TcpStream, String> {
    match timeout(
        limit,
        TcpStream::connect((endpoint.address.as_str(), endpoint.port)),
    )
    .await
    {
        Ok(Ok(stream)) => Ok(stream),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err(tr("tiempo de espera agotado", "timed out").to_string()),
    }
}

fn display(endpoint: &Endpoint) -> String {
    format!("{}:{}", endpoint.address, endpoint.port)
}

fn name(endpoint: &Endpoint) -> String {
    if endpoint.label.is_empty() {
        display(endpoint)
    } else {
        endpoint.label.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use uuid::Uuid;

    fn endpoint(label: &str, port: u16) -> Endpoint {
        Endpoint {
            id: Uuid::now_v7(),
            label: label.into(),
            address: "127.0.0.1".into(),
            port,
        }
    }

    /// A port with nothing listening on it.
    async fn closed_port() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap().port()
    }

    #[tokio::test]
    async fn skips_unreachable_endpoints() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let open = listener.local_addr().unwrap().port();
        let endpoints = [
            endpoint("VPN1", closed_port().await),
            endpoint("Pública", open),
        ];

        let (chosen, _stream) = first_reachable(&endpoints).await.unwrap();
        assert_eq!(chosen.label, "Pública");
    }

    #[tokio::test]
    async fn prefers_the_first_endpoint_when_several_answer() {
        let a = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let b = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoints = [
            endpoint("VPN1", a.local_addr().unwrap().port()),
            endpoint("VPN2", b.local_addr().unwrap().port()),
        ];

        let (chosen, _stream) = first_reachable(&endpoints).await.unwrap();
        assert_eq!(chosen.label, "VPN1");
    }

    #[tokio::test]
    async fn reports_every_failure_when_nothing_answers() {
        let endpoints = [
            endpoint("VPN1", closed_port().await),
            endpoint("VPN2", closed_port().await),
        ];

        match first_reachable(&endpoints).await {
            Err(CoreError::Unreachable(detail)) => {
                assert!(
                    detail.contains("VPN1") && detail.contains("VPN2"),
                    "{detail}"
                );
            }
            other => panic!("expected Unreachable, got {other:?}"),
        }
    }
}
