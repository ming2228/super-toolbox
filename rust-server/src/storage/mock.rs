use super::{Job, Queue};
use axum::{
    extract::Request,
    http::{HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Router,
};
use serde_json::json;
use std::{cell::RefCell, collections::HashMap};
use tokio::{sync::mpsc::WeakSender, task::JoinHandle};

pub(super) struct Listeners {
    sender: WeakSender<Job>,
    servers: RefCell<HashMap<String, (u16, JoinHandle<()>)>>,
}
impl Listeners {
    pub(super) fn new(sender: WeakSender<Job>) -> Self {
        Self {
            sender,
            servers: Default::default(),
        }
    }
    pub(super) fn update(&self, id: String, port: u16) -> Result<(), String> {
        let mut servers = self.servers.borrow_mut();
        if servers.get(&id).is_some_and(|(p, _)| *p == port) {
            return Ok(());
        }
        if port == 0 {
            if let Some((_, task)) = servers.remove(&id) {
                task.abort();
            }
            return Ok(());
        }
        let listener =
            std::net::TcpListener::bind(("127.0.0.1", port)).map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let listener = tokio::net::TcpListener::from_std(listener).map_err(|e| e.to_string())?;
        let weak = self.sender.clone();
        let collection = id.clone();
        let router=Router::new().fallback(move|req:Request|{
            let weak=weak.clone();
            let id=collection.clone();
            async move{
                let Some(tx)=weak.upgrade() else{return StatusCode::SERVICE_UNAVAILABLE.into_response()};
                let input=json!({"op":"mock","id":id,"method":req.method().as_str(),"url":req.uri().path()});
                let Ok(packet)=Queue(tx).submit(input, None, None).await else{return StatusCode::INTERNAL_SERVER_ERROR.into_response()};
                let result=&packet["response"]["result"];
                let Some(status)=result["status"].as_u64().filter(|s|(200..600).contains(s)) else{return StatusCode::NOT_FOUND.into_response()};
                let mut response=Response::new(axum::body::Body::from(result["body"].as_str().unwrap_or("").to_owned()));
                *response.status_mut()=StatusCode::from_u16(status as u16).unwrap();
                if let Some(headers)=result["headers"].as_object(){
                    for (name,value) in headers{
                        if let (Ok(key),Ok(v))=(name.parse::<HeaderName>(),value.as_str().unwrap_or("").parse::<HeaderValue>()){
                            if !matches!(key.as_str(),"content-length"|"transfer-encoding"|"connection"){response.headers_mut().insert(key,v);}
                        }
                    }
                }
                response
            }
        });
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        if let Some((_, old)) = servers.insert(id, (port, task)) {
            old.abort();
        }
        Ok(())
    }
}
impl Drop for Listeners {
    fn drop(&mut self) {
        for (_, task) in self.servers.get_mut().values() {
            task.abort();
        }
    }
}
