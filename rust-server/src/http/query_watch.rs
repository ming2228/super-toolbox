use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Request,
    },
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, Weak},
    time::Duration,
};
use tokio::{
    sync::{oneshot, Semaphore},
    time::{timeout, timeout_at, Instant},
};
use uuid::Uuid;

pub(crate) const PATH: &str = "/databaseManager/query-watch";
const GRACE: Duration = Duration::from_secs(30);
const HEARTBEAT: Duration = Duration::from_secs(5);
const TICKET_TTL: Duration = Duration::from_secs(15);
static HANDSHAKES: Semaphore = Semaphore::const_new(64);

pub(crate) fn is_upgrade(req: &Request) -> bool {
    req.method() == "GET"
        && req.uri().path() == PATH
        && req
            .headers()
            .get(header::UPGRADE)
            .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"))
}

// The desktop listener binds 127.0.0.1 and can fall back to an ephemeral port.
// Its WebSocket connects directly to the server that issued the ticket.
pub(crate) fn desktop_origin(headers: &HeaderMap) -> bool {
    let mut origins = headers.get_all(header::ORIGIN).iter();
    origins
        .next()
        .and_then(|value| value.to_str().ok())
        .and_then(|origin| origin.strip_prefix("http://127.0.0.1:"))
        .and_then(|port| port.parse::<u16>().ok())
        .is_some_and(|port| port != 0)
        && origins.next().is_none()
}

#[derive(Clone)]
pub(super) struct Watch(Arc<Mutex<State>>);

struct State {
    last_seen: Instant,
    generation: u64,
    active: Option<oneshot::Sender<()>>,
    pending: Option<String>,
    retired: bool,
}

impl Default for Watch {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(State {
            last_seen: Instant::now(),
            generation: 0,
            active: None,
            pending: None,
            retired: false,
        })))
    }
}

// A pending ticket must never keep a query alive. Only the latest ticket for
// each query can be redeemed, and issuing one does not renew the grace period.
struct Ticket {
    watch: Weak<Mutex<State>>,
    deadline: Instant,
}
static TICKETS: LazyLock<Mutex<HashMap<String, Ticket>>> = LazyLock::new(Default::default);

impl Watch {
    pub(super) fn issue(&self) -> String {
        let mut state = self.0.lock().unwrap();
        if state.retired || state.last_seen.elapsed() >= GRACE {
            return String::new();
        }
        let token = Uuid::new_v4().simple().to_string();
        let mut tickets = TICKETS.lock().unwrap();
        let now = Instant::now();
        tickets.retain(|_, entry| entry.deadline > now && entry.watch.strong_count() > 0);
        if let Some(old) = state.pending.replace(token.clone()) {
            tickets.remove(&old);
        }
        tickets.insert(
            token.clone(),
            Ticket {
                watch: Arc::downgrade(&self.0),
                deadline: now + TICKET_TTL,
            },
        );
        token
    }

    pub(super) fn stale(&self) -> bool {
        let state = self.0.lock().unwrap();
        state.last_seen.elapsed() > HEARTBEAT * 2 + Duration::from_secs(2)
    }

    pub(super) fn expired(&self) -> bool {
        let state = self.0.lock().unwrap();
        state.retired || state.last_seen.elapsed() >= GRACE
    }

    pub(super) fn retire(&self) {
        let mut state = self.0.lock().unwrap();
        state.retired = true;
        state.active = None;
        if let Some(old) = state.pending.take() {
            TICKETS.lock().unwrap().remove(&old);
        }
    }
}

struct Attachment {
    watch: Watch,
    generation: u64,
    closed: oneshot::Receiver<()>,
}

impl Attachment {
    fn accept(token: &str) -> Option<Self> {
        // Release the registry lock before acquiring the query lock.
        let ticket = TICKETS.lock().unwrap().remove(token)?;
        let watch = Watch(ticket.watch.upgrade()?);
        let mut state = watch.0.lock().unwrap();
        if state.pending.as_deref() != Some(token)
            || ticket.deadline <= Instant::now()
            || state.last_seen.elapsed() >= GRACE
            || state.retired
        {
            return None;
        }
        state.pending = None;
        let (tx, closed) = oneshot::channel();
        state.active = Some(tx); // Dropping the previous sender closes its socket.
        state.generation += 1;
        state.last_seen = Instant::now();
        let generation = state.generation;
        drop(state);
        Some(Self {
            watch,
            generation,
            closed,
        })
    }

    fn pong(&self) -> bool {
        let mut state = self.watch.0.lock().unwrap();
        if state.retired
            || state.generation != self.generation
            || state.last_seen.elapsed() >= GRACE
        {
            return false;
        }
        state.last_seen = Instant::now();
        true
    }
}

impl Drop for Attachment {
    fn drop(&mut self) {
        let mut state = self.watch.0.lock().unwrap();
        if !state.retired && state.generation == self.generation {
            state.active = None;
            // Start a fresh grace period only on an observed disconnect.
            // A silent socket has already used up its grace since the last Pong.
            if state.last_seen.elapsed() < GRACE {
                state.last_seen = Instant::now();
            }
        }
    }
}

pub(super) async fn upgrade(ws: WebSocketUpgrade) -> Response {
    let Ok(permit) = HANDSHAKES.try_acquire() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    ws.read_buffer_size(1024)
        .write_buffer_size(1024)
        .max_frame_size(128)
        .max_message_size(128)
        .on_upgrade(move |mut socket| async move {
            let Ok(Some(Ok(Message::Text(token)))) = timeout(HEARTBEAT, socket.recv()).await else {
                return;
            };
            let Some(attachment) = Attachment::accept(token.as_str()) else {
                return;
            };
            drop(permit);
            monitor(&mut socket, attachment).await;
            let _ = timeout(Duration::from_secs(1), socket.send(Message::Close(None))).await;
        })
}

async fn monitor(socket: &mut WebSocket, mut attachment: Attachment) {
    let mut deadline = Instant::now() + GRACE;
    let mut heartbeat = tokio::time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut first = true;
    loop {
        tokio::select! {
            biased;
            _ = &mut attachment.closed => return,
            _ = tokio::time::sleep_until(deadline) => return,
            _ = heartbeat.tick() => {
                // The first interval tick fires immediately.
                let message = if first {
                    first = false;
                    Message::Text("ready".into())
                } else {
                    Message::Ping(Default::default())
                };
                if !matches!(timeout_at(deadline, socket.send(message)).await, Ok(Ok(()))) {
                    return;
                }
            }
            message = socket.recv() => match message {
                Some(Ok(Message::Pong(_))) if attachment.pong() => deadline = Instant::now() + GRACE,
                _ => return,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tickets_are_single_use_and_retirement_revokes_pending_access() {
        let watch = Watch::default();
        let old = watch.issue();
        let token = watch.issue();
        assert!(Attachment::accept(&old).is_none());
        let mut active = Attachment::accept(&token).unwrap();
        assert!(Attachment::accept(&token).is_none());
        let pending = watch.issue();
        watch.retire();
        assert!(watch.expired());
        assert!(Attachment::accept(&pending).is_none());
        assert_eq!(
            active.closed.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        );
        assert!(!active.pong());
    }

    #[test]
    fn old_socket_cannot_refresh_or_disconnect_a_replacement() {
        let watch = Watch::default();
        let old = Attachment::accept(&watch.issue()).unwrap();
        let current = Attachment::accept(&watch.issue()).unwrap();
        assert!(!old.pong());
        let last = watch.0.lock().unwrap().last_seen;
        drop(old);
        assert_eq!(watch.0.lock().unwrap().last_seen, last);
        assert!(current.pong());
        watch.0.lock().unwrap().last_seen -= HEARTBEAT;
        drop(current);
        assert!(watch.0.lock().unwrap().last_seen.elapsed() < HEARTBEAT);
    }

    #[test]
    fn polling_and_missing_pongs_never_extend_the_grace_period() {
        let watch = Watch::default();
        let token = watch.issue();
        watch.0.lock().unwrap().last_seen -= GRACE;
        assert!(watch.expired());
        assert!(Attachment::accept(&token).is_none());
        assert!(watch.issue().is_empty());

        let watch = Watch::default();
        let active = Attachment::accept(&watch.issue()).unwrap();
        watch.0.lock().unwrap().last_seen -= GRACE;
        assert!(!active.pong());
        drop(active);
        assert!(watch.expired());
    }

    #[test]
    fn only_desktop_loopback_origins_qualify() {
        for (origin, expected) in [
            ("http://127.0.0.1:47863", true),
            ("http://127.0.0.1:47863.example.com", false),
            ("http://127.0.0.1:47863@outside.test", false),
            ("https://outside.test", false),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::ORIGIN, origin.parse().unwrap());
            assert_eq!(desktop_origin(&headers), expected);
            headers.append(header::ORIGIN, "http://127.0.0.1:47863".parse().unwrap());
            assert!(!desktop_origin(&headers));
        }
    }
}
