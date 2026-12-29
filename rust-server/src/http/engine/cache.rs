// Only bytecode produced by this process is accepted. Entries die with the
// loop, never carry live JS objects and are never written to disk.
use rquickjs::{qjs, Ctx, Function, Object, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

const LIMIT: usize = 8 * 1024 * 1024;
const MAX_ITEMS: usize = 128;
type Entry = (String, Arc<[u8]>);
#[derive(Default)]
pub(super) struct Cache {
    entries: VecDeque<Entry>,
    size: usize,
}
pub(super) type Shared = Arc<Mutex<Cache>>;
impl Cache {
    fn get(&mut self, code: &str) -> Option<Arc<[u8]>> {
        let index = self.entries.iter().position(|(key, _)| key == code)?;
        let item = self.entries.remove(index)?;
        let bytes = item.1.clone();
        self.entries.push_front(item);
        Some(bytes)
    }
    fn insert(&mut self, key: String, bytes: Arc<[u8]>) {
        let cost = key.len() + bytes.len();
        if cost > LIMIT || self.get(&key).is_some() {
            return;
        }
        while self.size + cost > LIMIT || self.entries.len() >= MAX_ITEMS {
            let Some((key, old)) = self.entries.pop_back() else {
                break;
            };
            self.size -= key.len() + old.len();
        }
        self.entries.push_front((key, bytes));
        self.size += cost;
    }
}

pub(super) fn attach<'js>(
    host: &Object<'js>,
    cache: Shared,
    stats: super::perf::Trace,
) -> rquickjs::Result<()> {
    let compile = Function::new(host.ctx().clone(), move |ctx: Ctx<'js>, code: String| {
        let start = stats.timer();
        let hit = cache.lock().ok().and_then(|mut c| c.get(&code));
        stats.lookup(hit.is_some());
        let result = compile_in(ctx, code, &cache, hit);
        stats.compiled(start);
        result
    })?;
    host.set("compile", compile)
}

fn compile_in<'js>(
    ctx: Ctx<'js>,
    code: String,
    cache: &Shared,
    hit: Option<Arc<[u8]>>,
) -> rquickjs::Result<Value<'js>> {
    let ptr = ctx.as_raw().as_ptr();
    // Match the pinned QuickJS AsyncFunction constructor's parameters, line
    // breaks and non-strict global scope. The caller supplies only the body.
    // SAFETY: ptr lives for 'js. JS_Eval receives a NUL-terminated source.
    // ReadObject copies (no ROM flag) from a private, immutable byte slice.
    // WriteObject's allocation is copied then freed with the same context.
    // EvalFunction consumes exactly one owned bytecode value, including on error.
    unsafe {
        let compiled = if let Some(bytes) = hit {
            qjs::JS_ReadObject(
                ptr,
                bytes.as_ptr(),
                bytes.len() as _,
                qjs::JS_READ_OBJ_BYTECODE as i32,
            )
        } else {
            let source =
                format!("(async function anonymous(pm,console,require\n) {{\n{code}\n}})\0");
            let value = qjs::JS_Eval(
                ptr,
                source.as_ptr().cast(),
                (source.len() - 1) as _,
                c"<input>".as_ptr(),
                qjs::JS_EVAL_FLAG_COMPILE_ONLY as i32,
            );
            if qjs::JS_IsException(value) {
                return Err(rquickjs::Error::Exception);
            }
            let mut len = 0;
            let data = qjs::JS_WriteObject(ptr, &mut len, value, qjs::JS_WRITE_OBJ_BYTECODE as i32);
            if data.is_null() {
                // Serialization is optional. The compiled function is still valid.
                drop(ctx.catch());
            } else {
                if (len as usize) <= LIMIT {
                    let bytes = Arc::from(std::slice::from_raw_parts(data, len as usize));
                    if let Ok(mut c) = cache.lock() {
                        c.insert(code, bytes);
                    }
                }
                qjs::js_free(ptr, data.cast());
            }
            value
        };
        if qjs::JS_IsException(compiled) {
            return Err(rquickjs::Error::Exception);
        }
        let result = qjs::JS_EvalFunction(ptr, compiled);
        if qjs::JS_IsException(result) {
            return Err(rquickjs::Error::Exception);
        }
        Ok(Value::from_raw(ctx, result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_and_source_sensitive() {
        let mut cache = Cache::default();
        for i in 0..150 {
            cache.insert(i.to_string(), Arc::from([1u8]));
        }
        assert!(cache.get("0").is_none());
        assert!(cache.get("149").is_some());
        assert!(cache.get("149 ").is_none());
        cache.insert("huge".into(), Arc::from(vec![1; LIMIT]));
        assert!(cache.get("huge").is_none());
        assert_eq!(cache.entries.len(), MAX_ITEMS);
    }
}
