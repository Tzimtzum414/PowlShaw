use anyhow::Result;
use ps_api_client::{ConditionalGet, HttpFailure, read_json, send_get_conditional};
use reqwest::blocking::{Client, Response};
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, ErrorKind, Write},
    net::{TcpListener, TcpStream},
    thread,
    time::Duration,
};

const PATH: &str = "/api/mobile/reading/lobby";
const FIRST: &str = r#"W/"abc1234567890def""#;
const NEXT: &str = r#"W/"fed0987654321cba""#;
const EMPTY: &str = r#"{"version":"v3","ok":true,"data":{"items":[]}}"#;
const UPDATED: &str = r#"{"version":"v3","ok":true,"data":{"items":[{"id":1}]}}"#;
const TIMEOUT: Duration = Duration::from_secs(5);

fn reply(status: &str, etag: Option<&str>, body: &str) -> String {
    let mut response =
        format!("HTTP/1.1 {status}\r\nConnection: close\r\nCache-Control: private, no-store\r\n");
    if let Some(tag) = etag {
        response.push_str(&format!("ETag: {tag}\r\n"));
    }
    if !body.is_empty() {
        response.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        ));
    }
    format!("{response}\r\n{body}")
}

fn check_request(socket: &TcpStream, expected: Option<&str>) -> Result<()> {
    let mut lines = BufReader::new(socket).lines();
    let request = lines.next().expect("missing request line")?;
    assert_eq!(request, format!("GET {PATH} HTTP/1.1"));
    let mut validator = None;
    loop {
        let line = lines.next().expect("incomplete HTTP headers")?;
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("if-none-match")
        {
            assert!(validator.is_none(), "duplicate If-None-Match");
            validator = Some(value.trim().to_owned());
        }
    }
    assert_eq!(validator.as_deref(), expected);
    Ok(())
}

fn with_server(
    script: &[(Option<&str>, String)],
    check: impl FnOnce(&str) -> Result<()> + Send,
) -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    let url = format!("http://{}{PATH}", listener.local_addr()?);

    thread::scope(move |scope| {
        let worker = scope.spawn(move || check(&url));
        let mut hits = 0;
        // Only stop once the client has finished and the accept queue is empty.
        loop {
            let finished = worker.is_finished();
            let (mut socket, _) = match listener.accept() {
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    if finished {
                        break;
                    }
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
                result => result?,
            };
            let (expected, response) = script.get(hits).expect("unexpected network request");
            hits += 1;
            socket.set_nonblocking(false)?;
            socket.set_read_timeout(Some(TIMEOUT))?;
            socket.set_write_timeout(Some(TIMEOUT))?;
            check_request(&socket, *expected)?;
            socket.write_all(response.as_bytes())?;
        }
        match worker.join() {
            Ok(result) => result?,
            Err(payload) => std::panic::resume_unwind(payload),
        }
        assert_eq!(hits, script.len(), "unexpected request count");
        Ok(())
    })
}

fn client() -> reqwest::Result<Client> {
    Client::builder().no_proxy().timeout(TIMEOUT).build()
}

fn decode(response: Response) -> Result<Value> {
    read_json(response, 4096)
}

fn unexpected_decode(_: Response) -> Result<()> {
    panic!("body decoder must not run")
}

#[test]
fn conditional_get_returns_modified_with_etag_then_304_on_match() -> Result<()> {
    let client = client()?;
    let script = [
        (None, reply("200 OK", Some(FIRST), EMPTY)),
        (Some(FIRST), reply("304 Not Modified", Some(FIRST), "")),
        (Some(FIRST), reply("200 OK", Some(NEXT), UPDATED)),
    ];
    with_server(&script, |url| {
        let initial = send_get_conditional(client.get(url), None, decode)?;
        let ConditionalGet::Modified { value, etag } = initial else {
            panic!("expected initial lobby")
        };
        assert_eq!(value, serde_json::from_str::<Value>(EMPTY)?);
        assert_eq!(etag.as_deref(), Some(FIRST));

        let hit = send_get_conditional(client.get(url), etag.as_deref(), unexpected_decode)?;
        assert_eq!(hit, ConditionalGet::NotModified);

        let refreshed = send_get_conditional(client.get(url), etag.as_deref(), decode)?;
        assert_eq!(
            refreshed,
            ConditionalGet::Modified {
                value: serde_json::from_str(UPDATED)?,
                etag: Some(NEXT.to_owned()),
            }
        );
        Ok(())
    })
}

#[test]
fn conditional_get_ignores_empty_or_whitespace_etag() -> Result<()> {
    let client = client()?;
    let validators = ["", "   "];
    let script = validators.map(|_| (None, reply("200 OK", None, EMPTY)));
    with_server(&script, |url| {
        for tag in validators {
            let result = send_get_conditional(client.get(url), Some(tag), decode)?;
            assert_eq!(
                result,
                ConditionalGet::Modified {
                    value: serde_json::from_str(EMPTY)?,
                    etag: None,
                }
            );
        }
        Ok(())
    })
}

#[test]
fn conditional_get_retries_502_and_503_before_succeeding_with_304() -> Result<()> {
    let client = client()?;
    for status in ["503 Service Unavailable", "502 Bad Gateway"] {
        let script = [
            (Some(FIRST), reply(status, None, "")),
            (Some(FIRST), reply("304 Not Modified", Some(FIRST), "")),
        ];
        with_server(&script, |url| {
            let hit = send_get_conditional(client.get(url), Some(FIRST), unexpected_decode)?;
            assert_eq!(hit, ConditionalGet::NotModified);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn conditional_get_does_not_retry_401_or_403_and_propagates_error() -> Result<()> {
    let client = client()?;
    let body = r#"{"version":"v3","ok":false,"error":{"code":"access_denied"}}"#;
    for (status, code) in [("401 Unauthorized", 401), ("403 Forbidden", 403)] {
        let script = [(Some(FIRST), reply(status, None, body))];
        with_server(&script, |url| {
            let error = send_get_conditional(client.get(url), Some(FIRST), unexpected_decode)
                .expect_err("expected HTTP failure");
            let failure = error
                .downcast_ref::<HttpFailure>()
                .expect("missing HttpFailure");
            assert_eq!(failure.status.as_u16(), code);
            assert_eq!(failure.code, "access_denied");
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn conditional_get_rejects_post_request_before_network() -> Result<()> {
    let client = client()?;
    with_server(&[], |url| {
        let error = send_get_conditional(client.post(url), Some(FIRST), unexpected_decode)
            .expect_err("POST must be rejected");
        assert!(error.to_string().contains("expected bodyless GET"));
        Ok(())
    })
}
