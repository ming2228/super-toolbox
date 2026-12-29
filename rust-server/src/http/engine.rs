use super::network;
pub(crate) use super::network::Files;
use rquickjs::{async_with, prelude::*, AsyncContext, AsyncRuntime, Function, Object, Promise};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::{
    cell::Cell,
    rc::Rc,
    time::{Duration, Instant},
};
mod cache;
mod helpers;
mod native;
mod perf;
mod pool;
pub(crate) use pool::Scripts;

const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/http.js"));

#[cfg(test)]
pub async fn execute(
    raw: String,
    files: Files,
    client: reqwest::Client,
    disconnected: tokio::sync::oneshot::Receiver<()>,
) -> Result<Value, String> {
    let job: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    execute_job(job, None, files, client, disconnected).await
}

pub(crate) async fn execute_job(
    job: Value,
    scripts: Option<std::sync::Arc<Scripts>>,
    files: Files,
    client: reqwest::Client,
    mut disconnected: tokio::sync::oneshot::Receiver<()>,
) -> Result<Value, String> {
    let restricted = job["input"]["mcp"] == true;
    let client = if restricted {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?
    } else {
        client
    };
    // Decide before any I/O. Never retry a failed native send through QuickJS.
    if let Some(request) = native::prepare(&job) {
        drop(job);
        drop(scripts);
        return tokio::select! {
            biased;
            _ = &mut disconnected => Err("请求已终止".into()),
            result = request.send(&client, &files, restricted) => result,
            _ = tokio::time::sleep(Duration::from_secs(150)) => Err("脚本失败: timed out".into()),
        };
    }
    if !restricted {
        if let Some(scripts) = scripts {
            return scripts.run(job, files, client, disconnected).await;
        }
    }
    tokio::task::spawn_blocking(move || {
        let raw = job.to_string();
        drop(job);
        tokio::runtime::Handle::current().block_on(execute_script(
            raw,
            files,
            client,
            disconnected,
            restricted,
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

// Only the embedded HTTP bundle is compiled. The cache never owns a VM,
// host functions, user scripts, or workspace data. Keep ROM data alive for
// all consumer contexts and use the original source if compilation fails.
fn http_bytecode() -> Option<&'static [u8]> {
    static CODE: std::sync::OnceLock<Option<Vec<u8>>> = std::sync::OnceLock::new();
    CODE.get_or_init(|| compile_module("http.js", BUNDLE))
        .as_deref()
}
fn compile_module(name: &str, source: &str) -> Option<Vec<u8>> {
    let rt = rquickjs::Runtime::new().ok()?;
    rt.set_memory_limit(96 * 1024 * 1024);
    rt.set_max_stack_size(1024 * 1024);
    let context = rquickjs::Context::full(&rt).ok()?;
    context.with(|ctx| {
        rquickjs::Module::declare(ctx, name, source)
            .and_then(|module| module.write(Default::default()))
            .ok()
    })
}

fn load_mock(ctx: rquickjs::Ctx<'_>) -> rquickjs::Result<Function<'_>> {
    static CODE: std::sync::OnceLock<Option<Vec<u8>>> = std::sync::OnceLock::new();
    const SOURCE: &str = include_str!(concat!(env!("OUT_DIR"), "/http-mock.js"));
    let module = if let Some(bytes) = CODE.get_or_init(|| compile_module("http-mock.js", SOURCE)) {
        // SAFETY: same library and process, immutable bytes with static lifetime.
        unsafe { rquickjs::Module::load(ctx, bytes)? }
    } else {
        rquickjs::Module::declare(ctx, "http-mock.js", SOURCE)?
    };
    let (loaded, ready) = module.eval()?;
    ready.finish::<()>()?;
    loaded.get("mock")
}

async fn execute_script(
    raw: String,
    files: Files,
    client: reqwest::Client,
    disconnected: tokio::sync::oneshot::Receiver<()>,
    restricted: bool,
) -> Result<Value, String> {
    let rt = runtime().await?;
    in_context(
        &rt,
        raw,
        files,
        client,
        disconnected,
        restricted,
        None,
        &mut perf::Stats::new(),
    )
    .await
}
async fn runtime() -> Result<AsyncRuntime, String> {
    let rt = AsyncRuntime::new().map_err(|e| e.to_string())?;
    rt.set_memory_limit(96 * 1024 * 1024).await;
    rt.set_max_stack_size(1024 * 1024).await;
    Ok(rt)
}
async fn in_context(
    rt: &AsyncRuntime,
    raw: String,
    files: Files,
    client: reqwest::Client,
    mut disconnected: tokio::sync::oneshot::Receiver<()>,
    restricted: bool,
    cache: Option<cache::Shared>,
    stats: &mut perf::Stats,
) -> Result<Value, String> {
    let end = Instant::now() + Duration::from_secs(150);
    let deadline = Rc::new(Cell::new(end));
    let budget = deadline.clone();
    let paused = stats.paused.clone();
    let offset = paused.clone();
    let changed = Rc::new(tokio::sync::Notify::new());
    let notify = changed.clone();
    rt.set_interrupt_handler(Some(Box::new(move || {
        Instant::now() >= end.min(budget.get() + offset.get())
    })))
    .await;
    let start = stats.timer();
    let context = AsyncContext::full(rt).await.map_err(|e| e.to_string())?;
    stats.context = perf::elapsed(start);
    let files = Rc::new(files);
    let watch = deadline.clone();
    // Each top-level request owns one fresh context. Nested scripts share the outer deadline.
    let depth = Cell::new(0usize);
    let deferred = Rc::new(std::cell::RefCell::new(None::<String>));
    let response = deferred.clone();
    let stats = &mut *stats;
    let work = async_with!(context => |ctx| {
        let run=async {
            let host=Object::new(ctx.clone())?;
            helpers::attach(&host,&raw)?;
            host.set("loadMock",Func::from(load_mock))?;
            if let Some(cache)=cache{cache::attach(&host,cache,stats.trace.clone())?;}
            let trace=stats.trace.clone();
            host.set("scriptFault",Func::from(move||trace.fault.set(true)))?;
            host.set("sha1",Func::from(|s:String|format!("{:x}",Sha1::digest(s.as_bytes()))))?;
            let timers=Rc::new(std::cell::RefCell::new(std::collections::HashMap::new()));
            let pending=timers.clone();
            let drift=stats.paused.clone();
            host.set("cancelDelay",Func::from(move|id:u32|{pending.borrow_mut().remove(&id);}))?;
            host.set("delay",Func::from(Async(move|ms:u32,id:u32,internal:Opt<bool>|{
                let offset=drift.clone();
                let start=Instant::now();
                let base=offset.get();
                let (tx,rx)=tokio::sync::oneshot::channel::<()>();
                timers.borrow_mut().insert(id,tx);
                let pending=timers.clone();
                async move{
                    let sleep=async{
                        loop {
                            let adjustment=if internal.0==Some(true){offset.get().saturating_sub(base)}else{Duration::ZERO};
                            let at=start+Duration::from_millis(ms.into())+adjustment;
                            if Instant::now()>=at{break;}
                            tokio::time::sleep_until(at.into()).await;
                        }
                    };
                    let fired=tokio::select!{_=rx=>false,_=sleep=>true};
                    pending.borrow_mut().remove(&id);
                    fired
                }
            })))?;
            let trace=stats.trace.clone();
            let began=Cell::new(None);
            let trace_pause=stats.paused.clone();
            host.set("setBudget",Func::from(move |on:bool|{
                if on {
                    if depth.get() == 0 {
                        began.set(trace.timer());
                        deadline.set(Instant::now() + Duration::from_secs(3)-trace_pause.get());
                        notify.notify_one();
                    }
                    depth.set(depth.get() + 1);
                } else {
                    depth.set(depth.get().saturating_sub(1));
                    if depth.get() == 0 {trace.script.set(trace.script.get()+perf::elapsed(began.take()));deadline.set(end);notify.notify_one(); }
                }
            }))?;
            let trace=stats.trace.clone();
            let saved=response.clone();
            host.set("readBody",Func::from(move||{
                trace.read.set(true);
                saved.borrow().clone().unwrap_or_default()
            }))?;
            let trace=stats.trace.clone();
            host.set("send",Func::from(Async(move |q:String,defer:bool|{
                let response=response.clone();
                let trace=trace.clone();
                let files=files.clone();
                let client=client.clone();
                async move {
                    let start=trace.timer();
                    let mut value=network::send(&client, &q, &files,restricted).await
                        .unwrap_or_else(|e| json!({"error":e.to_string()}));
                    trace.network.set(trace.network.get()+perf::elapsed(start));
                    if defer {
                        if let Some(Value::String(body))=value.as_object_mut().and_then(|m|m.remove("body")){
                            response.replace(Some(body));
                        }
                    }
                    value.to_string()
                }
            })))?;
            ctx.globals().set("host",host)?;
            let start=stats.timer();
            if let Some(bytes) = http_bytecode() {
                // SAFETY: process-local immutable bytes from this exact QuickJS
                // library, generated solely from the compiled-in bundle above.
                let module = unsafe { rquickjs::Module::load(ctx.clone(), bytes) }?;
                module.eval()?.1.finish::<()>()?;
            } else {
                ctx.eval::<(),_>(BUNDLE)?;
            }
            stats.bundle=perf::elapsed(start);
            let f:Function=ctx.globals().get("execute")?;
            f.call::<_,Promise>((raw,))?.into_future::<String>().await
        };
        run.await.catch(&ctx).map_err(|e|e.to_string())
    });
    tokio::pin!(work);
    loop {
        tokio::select! {
            biased;
            _=&mut disconnected=>return Err("请求已终止".into()),
            res=&mut work=>{
                let mut value:Value=serde_json::from_str(&res?).map_err(|e|e.to_string())?;
                if let Some(e)=value["error"].as_str(){return Err(e.into())}
                if let Some(body)=deferred.take(){
                    let result=value.get_mut("result").and_then(Value::as_object_mut).ok_or("缺少脚本响应")?;
                    result.insert("body".into(),Value::String(body));
                }
                return Ok(value)
            }
            _=changed.notified()=>{},
            _=tokio::time::sleep_until(end.min(watch.get()+paused.get()).into())=>{
                if Instant::now()>=end.min(watch.get()+paused.get()){return Err("脚本失败: timed out".into())}
            }
        }
    }
}

#[cfg(test)]
mod script_tests {
    use super::*;

    #[tokio::test]
    async fn bytecode_shares_no_script_globals_or_variables() {
        assert!(http_bytecode().is_some());
        let job = json!({
            "input":{"preScript":r#"
                if (globalThis.previous || pm.environment.get("written")) throw Error("leak");
                globalThis.previous = true;
                pm.environment.set("written", "fresh");
                console.log("isolated");
            "#},
            "data":{"vars":{},"setupOnly":true,"runtimeVars":{},"jsonKeys":[]}
        });
        let client = reqwest::Client::new();
        for _ in 0..2 {
            let (_keep, rx) = tokio::sync::oneshot::channel();
            let result = execute_script(job.to_string(), Files::new(), client.clone(), rx, false)
                .await
                .unwrap();
            assert_eq!(result["runtimeVars"]["written"], "fresh");
            assert_eq!(result["result"]["logs"], json!(["isolated"]));
        }
    }

    #[tokio::test]
    async fn cancellation_still_interrupts_pending_script() {
        let job = json!({
            "input":{"preScript":"await new Promise(resolve => setTimeout(resolve, 2500))"},
            "data":{"vars":{},"defaults":{},"setupOnly":true}
        });
        let (tx, rx) = tokio::sync::oneshot::channel();
        let run = execute_script(
            job.to_string(),
            Files::new(),
            reqwest::Client::new(),
            rx,
            false,
        );
        let (result, _) = tokio::join!(run, async {
            tokio::time::sleep(Duration::from_millis(25)).await;
            tx.send(()).unwrap();
        });
        assert_eq!(result.unwrap_err(), "请求已终止");
    }
}
