use super::network::{self, Files};
use rquickjs::{async_with, prelude::*, AsyncContext, AsyncRuntime, Function, Object, Promise};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::{
    cell::Cell,
    rc::Rc,
    time::{Duration, Instant},
};
const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/http.js"));

pub async fn execute(
    raw: String,
    files: Files,
    client: reqwest::Client,
    mut disconnected: tokio::sync::oneshot::Receiver<()>,
) -> Result<Value, String> {
    let restricted =
        serde_json::from_str::<Value>(&raw).map_err(|e| e.to_string())?["input"]["mcp"] == true;
    let client = if restricted {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?
    } else {
        client
    };
    let rt = AsyncRuntime::new().map_err(|e| e.to_string())?;
    rt.set_memory_limit(96 * 1024 * 1024).await;
    rt.set_max_stack_size(1024 * 1024).await;
    let end = Instant::now() + Duration::from_secs(150);
    let deadline = Rc::new(Cell::new(end));
    let budget = deadline.clone();
    rt.set_interrupt_handler(Some(Box::new(move || Instant::now() >= budget.get())))
        .await;
    let context = AsyncContext::full(&rt).await.map_err(|e| e.to_string())?;
    let files = Rc::new(files);
    let watch = deadline.clone();
    // Each top-level request owns one runtime. Nested scripts share the outer deadline.
    let depth = Cell::new(0usize);
    let work = async_with!(context => |ctx| {
        let run=async {
            let host=Object::new(ctx.clone())?;
            host.set("sha1",Func::from(|s:String|format!("{:x}",Sha1::digest(s.as_bytes()))))?;
            host.set("delay",Func::from(Async(|ms:u32|async move {
                tokio::time::sleep(Duration::from_millis(ms.into())).await;
            })))?;
            host.set("setBudget",Func::from(move |on:bool|{
                if on {
                    if depth.get() == 0 {
                        deadline.set(end.min(Instant::now() + Duration::from_secs(3)));
                    }
                    depth.set(depth.get() + 1);
                } else {
                    depth.set(depth.get().saturating_sub(1));
                    if depth.get() == 0 { deadline.set(end); }
                }
            }))?;
            host.set("send",Func::from(Async(move |q:String|{
                let files=files.clone();
                let client=client.clone();
                async move {
                    network::send(&client, &q, &files,restricted).await
                        .unwrap_or_else(|e| json!({"error":e.to_string()}))
                        .to_string()
                }
            })))?;
            ctx.globals().set("host",host)?;
            ctx.eval::<(),_>(BUNDLE)?;
            let f:Function=ctx.globals().get("execute")?;
            f.call::<_,Promise>((raw,))?.into_future::<String>().await
        };
        run.await.catch(&ctx).map_err(|e|e.to_string())
    });
    tokio::pin!(work);
    loop {
        tokio::select! {
            _=&mut disconnected=>return Err("请求已终止".into()),
            res=&mut work=>{
                let value:Value=serde_json::from_str(&res?).map_err(|e|e.to_string())?;
                if let Some(e)=value["error"].as_str(){return Err(e.into())}
                return Ok(value)
            }
            _=tokio::time::sleep(Duration::from_millis(25))=>{
                if Instant::now()>=watch.get(){return Err("脚本失败: timed out".into())}
            }
        }
    }
}
