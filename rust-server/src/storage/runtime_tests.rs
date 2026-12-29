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
            let worker =
                Worker::new(dir.path(), tx.downgrade(), false, Some(Key::new([17; 32])), false).unwrap();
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
        let rt = worker.context.runtime().clone();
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
        worker.context.with(|ctx| {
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
        let rt = worker.context.runtime().clone();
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
            - worker.context.runtime().memory_usage().malloc_size as usize
            - 4 * 1024 * 1024;
        worker.context.with(|ctx| {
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
        worker.context.with(|ctx| {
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
        let rt = worker.context.runtime().clone();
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
        worker.context.with(|ctx| {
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
