use super::*;

fn with_worker(test: impl FnOnce(Worker) + Send + 'static) {
    std::thread::Builder::new()
        .stack_size(WORKER_STACK)
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let _guard = runtime.enter();
            let dir = tempfile::tempdir().unwrap();
            let (tx, _rx) = mpsc::channel(32);
            let mut worker = Worker::new(
                dir.path(),
                tx.downgrade(),
                false,
                Some(Key::new([17; 32])),
                WorkerKind::Primary,
            )
            .unwrap();
            assert!(worker.context.is_none());
            worker.context = Some(worker.host.context().unwrap());
            test(worker);
        })
        .unwrap()
        .join()
        .unwrap();
}

fn get(path: &str) -> Value {
    json!({"method":"GET","path":path,"query":{},"headers":{},"body":null})
}

fn routes(worker: &mut Worker) {
    for path in [
        "redis/connections",
        "databaseManager/connections",
        "httpClient/collections",
    ] {
        let packet = worker.call(get(path)).unwrap();
        assert_eq!(packet["response"]["success"], true, "{path}: {packet}");
    }
}

#[test]
fn storage_heap_plateaus() {
    with_worker(|mut worker| {
        let rt = worker.context.as_ref().unwrap().runtime().clone();
        let rounds = std::env::var("STORAGE_TEST_ROUNDS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(50);
        let mut baseline = 0;
        for batch in 0..5 {
            for _ in 0..rounds {
                routes(&mut worker);
            }
            let before = rt.memory_usage();
            rt.run_gc();
            let after = rt.memory_usage();
            eprintln!(
                "batch={batch} allocated={} after={} objects={} strings={}",
                before.malloc_size, after.malloc_size, after.obj_count, after.str_count
            );
            if batch == 0 {
                baseline = after.malloc_size;
            }
            assert!(after.malloc_size < baseline + 2 * 1024 * 1024);
        }
    });
}

#[test]
fn null_exception_does_not_mask_failure() {
    with_worker(|mut worker| {
        worker.context.as_ref().unwrap().with(|ctx| {
            ctx.eval::<(), _>(
                "const original = host.sql; host.sql = () => { host.sql=original; throw null }",
            )
            .unwrap()
        });
        let packet = worker.call(get("httpClient/collections")).unwrap();
        routes(&mut worker);
        assert_eq!(packet["response"]["code"], 500);
    });
}

#[test]
fn diagnostics_heap() {
    with_worker(|mut worker| {
        let rt = worker.context.as_ref().unwrap().runtime().clone();
        let mut baseline = 0;
        for batch in 0..6 {
            for i in 0..10 {
                let sql=format!("select * from t_{batch}_{i} where id = '{i}' and name like 'item%' order by id limit 500");
                let res=worker.call(json!({"method":"POST","path":"databaseManager/query/diagnostics","query":{},"headers":{"x-super-toolbox-database":"1"},"body":{"sql":sql}})).unwrap();
                assert_eq!(res["response"]["result"], json!([]), "{res}");
            }
            let before = rt.memory_usage();
            rt.run_gc();
            let after = rt.memory_usage();
            if batch == 0 {
                baseline = after.malloc_size;
            }
            assert!(after.malloc_size < baseline + 2 * 1024 * 1024);
            eprintln!(
                "sql={batch} allocated={} after={} objects={} strings={}",
                before.malloc_size, after.malloc_size, after.obj_count, after.str_count
            );
            routes(&mut worker);
        }
    });
}

#[test]
fn exhausted_heap_recovers_without_replaying_writes() {
    with_worker(|mut worker| {
        routes(&mut worker);
        worker
            .host
            .db
            .execute_batch("CREATE TABLE sentinel(id INTEGER)")
            .unwrap();
        let calls = Rc::new(std::cell::Cell::new(0));
        let count = calls.clone();
        let size = STORAGE_MEMORY
            - worker
                .context
                .as_ref()
                .unwrap()
                .runtime()
                .memory_usage()
                .malloc_size as usize
            - 4 * 1024 * 1024;
        worker.context.as_ref().unwrap().with(|ctx| {
            ctx.globals()
                .set("countCall", Func::from(move || count.set(count.get() + 1)))
                .unwrap();
            ctx.eval::<(), _>(format!(
                r#"
                globalThis.retained=new ArrayBuffer({size});
                const original = host.sql;
                host.sql=()=>{{
                    countCall();
                    original("exec","INSERT INTO sentinel VALUES(1)","[]");
                    return new ArrayBuffer(16*1024*1024);
                }};
            "#
            ))
            .unwrap();
        });
        let packet = worker.call(get("httpClient/collections")).unwrap();
        assert_eq!(packet["response"]["message"], "存储引擎内存不足");
        assert_eq!(calls.get(), 1);
        assert_eq!(
            worker
                .host
                .db
                .query_row("SELECT count(*) FROM sentinel", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(packet["response"]["code"], 500);
        routes(&mut worker);
    });
}

#[test]
fn consecutive_failures_recover_even_after_temporary_memory_is_freed() {
    with_worker(|mut worker| {
        worker.context.as_ref().unwrap().with(|ctx| {
            ctx.eval::<(), _>("host.sql = () => new ArrayBuffer(192 * 1024 * 1024)")
                .unwrap();
        });
        for _ in 0..2 {
            let packet = worker.call(get("httpClient/collections")).unwrap();
            assert_eq!(packet["response"]["message"], "存储引擎内存不足");
            assert!(packet.get("runtimeFault").is_none());
        }
        routes(&mut worker);
    });
}

#[test]
fn backup_restores_automatic_collection_even_on_error() {
    with_worker(|mut worker| {
        let rt = worker.context.as_ref().unwrap().runtime().clone();
        // Simulate an automatic GC cycle at the temporary 1 GiB backup limit.
        rt.set_gc_threshold(512 * 1024 * 1024);
        let packet = worker
            .call(json!({
                "method":"POST", "path":"dataShare/preview", "headers":{}, "body":{}
            }))
            .unwrap();
        assert_eq!(packet["response"]["success"], false);
        let baseline = rt.memory_usage().malloc_size;
        // A cycle is only freed by the tracing collector. No explicit GC here.
        worker.context.as_ref().unwrap().with(|ctx| {
            ctx.eval::<(), _>(
                r#"
                for (let i=0; i<96; i++) {
                    const node={bytes:new ArrayBuffer(1024*1024)};
                    node.self=node;
                }
            "#,
            )
            .unwrap();
        });
        let usage = rt.memory_usage();
        assert_eq!(usage.malloc_limit as usize, STORAGE_MEMORY);
        assert!(usage.malloc_size < baseline + 64 * 1024 * 1024);
        routes(&mut worker);
    });
}

#[test]
fn bridge_preserves_wire_format() {
    for value in [
        Value::Null,
        json!(true),
        json!({"rows":[1,"行\n\"\\",null],"id":9007199254740993u64}),
    ] {
        assert_eq!(wrap(Ok(&value)), json!({"value":value}).to_string());
    }
    let error = "请求失败\n\"".to_string();
    assert_eq!(
        wrap::<Value>(Err(error.clone())),
        json!({"error":error}).to_string()
    );
}

#[test]
#[ignore = "manual comparison of the previous and current JSON bridge"]
fn compare_bridge_cost() {
    use std::time::Instant;
    for count in [1, 128, 2048] {
        let data = Value::Array(
            (0..count)
                .map(|id| json!({"id":id, "text":"x".repeat(1024)}))
                .collect(),
        );
        let old = || json!({"value":&data}).to_string();
        let new = || wrap(Ok(&data));
        assert_eq!(old(), new());
        let measure = |encode: &dyn Fn() -> String| {
            let start = Instant::now();
            std::hint::black_box(encode());
            start.elapsed()
        };
        let mut before = Vec::new();
        let mut after = Vec::new();
        for i in 0..21 {
            if i % 2 == 0 {
                before.push(measure(&old));
            }
            after.push(measure(&new));
            if i % 2 == 1 {
                before.push(measure(&old));
            }
        }
        before.sort_unstable();
        after.sort_unstable();
        eprintln!(
            "JSON bridge bytes={} old={:?} new={:?}",
            new().len(),
            before[10],
            after[10]
        );
    }
}

#[tokio::test]
async fn cancelled_redis_caller_cannot_retire_running_queue() {
    let (tx, mut rx) = mpsc::channel(1);
    let queue = Queue(tx);
    let worker = queue.clone();
    let caller = tokio::spawn(async move {
        let _ = worker
            .request(Value::Null, None, None, Some(worker.clone()))
            .await;
    });
    let job = rx.recv().await.unwrap();
    caller.abort();
    let _ = caller.await;
    assert!(job.response.is_closed());
    assert_eq!(queue.0.strong_count(), 2);
    drop(job);
    assert_eq!(queue.0.strong_count(), 1);
}

#[test]
fn lazy_parsers_are_reusable_after_idle_collection() {
    with_worker(|mut worker| {
        assert_eq!(worker.release_parsers(true), 0);
        for _ in 0..2 {
            let java=worker.dispatch(&json!({"path":"codeConvert/javaToDts","method":"POST","body":{"sources":[{"content":"public class Person { public String name; }"}]}}), &mut false).unwrap();
            assert!(java["response"]["result"]["dts"]
                .as_str()
                .unwrap()
                .contains("Person"));
            assert_eq!(worker.release_parsers(true), 1);
            assert_eq!(worker.release_parsers(true), 0);
        }
        worker.context.as_ref().unwrap().with(|ctx| {
            ctx.eval::<(), _>(
                r#"
              for(const name of ["mysql","postgresql","sqlite"]){
                const parser = new (loadStorageParser(name).default.Parser)();
                if(parser.astify("SELECT 1").type !== "select")throw Error(name);
              }
            "#,
            )
            .unwrap();
        });
        assert_eq!(worker.release_parsers(true), 3);
        routes(&mut worker);
    });
}

#[test]
fn independent_parser_deadlines_and_native_cold_paths() {
    with_worker(|mut worker| {
        worker.context.as_ref().unwrap().with(|ctx| {
            ctx.eval::<(), _>(r#"
                loadStorageParser("java");
                loadStorageParser("sqlite");
                const now = host.elapsed();
                if (String(releaseStorageParsers(false, now + 121000)) !== "1,1") throw Error("java");
                if (String(releaseStorageParsers(false, now + 301000)) !== "1,0") throw Error("sql");
            "#).unwrap();
        });
        worker.context = None;
        for (path, body) in [
            ("codeConvert/warmup", json!({"parser":"mysql"})),
            ("codeConvert/warmup", json!({"parser":"java"})),
            (
                "databaseManager/query/diagnostics",
                json!({"sql":"SELECT 1"}),
            ),
            (
                "codeConvert/javaToDts",
                json!({"sources":[{"content":"public class Student { public int age; }"}]}),
            ),
        ] {
            let response=worker.call(json!({"path":path,"method":"POST","body":body,"headers":{"x-super-toolbox-database":"1"}})).unwrap();
            assert_eq!(response["response"]["code"], 200, "{response}");
            assert!(worker.context.is_none(), "{path}");
        }
        let denied=worker.call(json!({"path":"databaseManager/query/diagnostics","method":"POST","body":{"sql":"SELECT 1"},"headers":{}})).unwrap();
        assert_eq!(denied["response"]["code"], 403);
    });
}

#[test]
#[ignore = "manual timing for trusted compatibility bundles"]
fn compare_embedded_bytecode() {
    // QuickJS can reference the byte slice during execution. Keep the compiler
    // output alive until after every consumer runtime has been dropped.
    std::thread::Builder::new()
        .stack_size(WORKER_STACK)
        .spawn(|| {
            use rquickjs::Module;
            for (name, source) in [
                (
                    "storage",
                    include_str!(concat!(env!("OUT_DIR"), "/storage.js")),
                ),
                (
                    "editor",
                    include_str!(concat!(env!("OUT_DIR"), "/editor.js")),
                ),
                ("java", include_str!(concat!(env!("OUT_DIR"), "/java.js"))),
            ] {
                let make = || {
                    let rt = Runtime::new().unwrap();
                    rt.set_max_stack_size(6 * 1024 * 1024);
                    let ctx = Context::full(&rt).unwrap();
                    ctx.with(|c| c.eval::<(), _>("globalThis.host = {};").unwrap());
                    ctx
                };
                let bytes = make().with(|c| {
                    Module::declare(c, name, source)
                        .unwrap()
                        .write(Default::default())
                        .unwrap()
                });
                for _ in 0..3 {
                    let measure = |compiled: bool| {
                        let context = make();
                        let start = std::time::Instant::now();
                        context.with(|c| {
                            if compiled {
                                // SAFETY: generated exclusively by this process using the
                                // exact same QuickJS library and static bundled source.
                                let module = unsafe { Module::load(c.clone(), &bytes) }.unwrap();
                                module.eval().unwrap().1.finish::<()>().catch(&c).unwrap();
                            } else {
                                c.eval::<(), _>(source).catch(&c).unwrap()
                            }
                        });
                        (
                            start.elapsed().as_micros(),
                            context.runtime().memory_usage().malloc_size,
                        )
                    };
                    eprintln!(
                        "asset={name} bytes={}/{} source(us,heap)={:?} compiled={:?}",
                        source.len(),
                        bytes.len(),
                        measure(false),
                        measure(true)
                    );
                }
            }
        })
        .unwrap()
        .join()
        .unwrap();
}
