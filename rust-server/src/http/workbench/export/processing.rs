//! Script execution stays in the browser sandboxes. Keep only a bounded window of
//! ordered batches alive and feed the same typed writer for local projections.
use super::*;
use serde::Deserialize;
use tokio::sync::mpsc;

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum LimitBy {
    Query,
    Filtered,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Spec {
    source_columns: Vec<String>,
    source_types: Option<Vec<String>>,
    columns: Vec<String>,
    projection: Option<Vec<usize>>,
    limit: Option<usize>,
    limit_by: LimitBy,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Submission {
    id: usize,
    rows: Vec<Vec<String>>,
    filter_errors: usize,
    transform_errors: usize,
    #[serde(skip)]
    filtered: usize,
}

struct Expected {
    id: usize,
    count: usize,
    reply: oneshot::Sender<Submission>,
}

struct Batch {
    offset: usize,
    rows: Page,
    expected: Expected,
}

struct State {
    issued: VecDeque<Expected>,
    // Only one /next request is outstanding. A lost HTTP response can be
    // retried with its sequence number until the next batch is requested.
    replay: Option<(u64, Value)>,
    submitted: usize,
    remaining: Option<usize>,
}

pub(super) struct Client {
    batches: AsyncMutex<mpsc::Receiver<Batch>>,
    state: Mutex<State>,
    width: usize,
    limit_hit: Arc<tokio::sync::Notify>,
}

impl Client {
    pub(super) async fn next(&self, requested: u64) -> Result<Value, Error> {
        let mut batches = self.batches.lock().await;
        {
            let state = self.state.lock().unwrap();
            if state.remaining == Some(0) {
                return Ok(json!({"done":true}));
            }
            if let Some((id, value)) = &state.replay {
                if *id == requested { return Ok(value.clone()); }
            }
            // A delayed retry must never consume a newer batch. Serialize
            // validation with recv, even when concurrent HTTP requests race.
            if requested != (state.submitted + state.issued.len()) as u64 {
                return Err("导出批次序号已过期或不连续".into());
            }
        }
        Ok(match tokio::time::timeout(Duration::from_secs(1), batches.recv()).await {
            Err(_) => json!({"waiting":true}),
            Ok(None) => json!({"done":true}),
            Ok(Some(batch)) => {
                let mut state = self.state.lock().unwrap();
                if state.remaining == Some(0) || batch.expected.reply.is_closed() {
                    return Ok(json!({"done":true}));
                }
                let id = batch.expected.id;
                state.issued.push_back(batch.expected);
                let value = json!({"id":id,"offset":batch.offset,"rows":batch.rows});
                state.replay = Some((id as u64, value.clone()));
                value
            }
        })
    }

    pub(super) fn submit(&self, body: Value) -> Result<Value, Error> {
        let mut submission: Submission = serde_json::from_value(body)?;
        let mut state = self.state.lock().unwrap();
        if state.remaining == Some(0) {
            return Ok(json!({"done":true}));
        }
        if submission.id < state.submitted {
            return Ok(json!({"done":false}));
        }
        let expected = state.issued.front().ok_or("没有待提交批次")?;
        if submission.id != expected.id {
            return Err("请按顺序提交导出批次".into());
        }
        if submission.rows.len() > expected.count
            || submission.rows.iter().any(|row| row.len() != self.width)
        {
            return Err("导出批次行列数不匹配".into());
        }
        submission.filtered = expected.count - submission.rows.len();
        if let Some(n) = &mut state.remaining {
            submission.rows.truncate(*n);
            *n -= submission.rows.len();
        }
        if state.remaining == Some(0) {
            self.limit_hit.notify_one();
        }
        state.submitted += 1;
        let closed = state
            .issued
            .pop_front()
            .unwrap()
            .reply
            .send(submission)
            .is_err();
        Ok(json!({"done": closed || state.remaining == Some(0)}))
    }
}

struct Exchange {
    tx: Option<mpsc::Sender<Batch>>,
    pending: VecDeque<oneshot::Receiver<Submission>>,
    id: usize,
    limit_hit: Arc<tokio::sync::Notify>,
}

pub(super) struct Processor {
    spec: Spec,
    exchange: Option<Exchange>,
    read: usize,
    page: Page,
    bytes: usize,
}

pub(super) fn create(
    body: &Value,
    options: Options,
) -> Result<(Option<Processor>, Option<Arc<Client>>), Error> {
    if body["processing"].is_null() {
        return Ok((None, None));
    }
    let spec: Spec = serde_json::from_value(body["processing"].clone())?;
    if spec.columns.is_empty()
        || spec.columns.len() > spec.source_columns.len()
        || spec.columns.iter().any(|name| name.trim().is_empty())
        || spec
            .columns
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len()
            != spec.columns.len()
    {
        return Err("请选择有效的导出字段".into());
    }
    if spec
        .limit
        .is_some_and(|n| n == 0 || n as u64 > 9_007_199_254_740_991)
        || options.limit.is_some_and(|n| {
            spec.limit_by != LimitBy::Query || Some(n) != spec.limit.map(|v| v as u64)
        })
    {
        return Err("导出行数上限无效".into());
    }
    let (exchange, client) = if let Some(indexes) = &spec.projection {
        if indexes.len() != spec.columns.len()
            || indexes.iter().any(|i| *i >= spec.source_columns.len())
        {
            return Err("导出字段索引无效".into());
        }
        (None, None)
    } else {
        let (tx, rx) = mpsc::channel(options.threads);
        let limit_hit = Arc::new(tokio::sync::Notify::new());
        let server = Exchange {
            limit_hit: limit_hit.clone(),
            tx: Some(tx),
            pending: VecDeque::new(),
            id: 0,
        };
        let client = Client {
            limit_hit,
            batches: AsyncMutex::new(rx),
            state: Mutex::new(State {
                issued: VecDeque::new(),
                replay: None,
                submitted: 0,
                remaining: spec.limit,
            }),
            width: spec.columns.len(),
        };
        (Some(server), Some(Arc::new(client)))
    };
    Ok((
        Some(Processor {
            spec,
            exchange,
            read: 0,
            page: Vec::new(),
            bytes: 0,
        }),
        client,
    ))
}

pub(in crate::http::workbench) fn literal(value: Option<&str>, dtype: &str) -> String {
    // Match databaseToken in the browser, including YEAR and ZEROFILL text.
    match value {
        None => "null".into(),
        Some(v) if dtype == "json" => v.to_owned(),
        Some(v)
            if matches!(
                dtype,
                "tinyint"
                    | "smallint"
                    | "mediumint"
                    | "int"
                    | "integer"
                    | "year"
                    | "bigint"
                    | "float"
                    | "double"
                    | "decimal"
                    | "real"
                    | "numeric"
            ) && matches!(v.as_bytes().first(), Some(b'-' | b'0'..=b'9'))
                && serde_json::from_str::<&serde_json::value::RawValue>(v).is_ok() =>
        {
            v.to_owned()
        }
        Some(v) => serde_json::to_string(v).unwrap(),
    }
}

impl Processor {
    pub(super) fn limit_signal(&self) -> Option<Arc<tokio::sync::Notify>> {
        self.spec.limit?;
        Some(self.exchange.as_ref()?.limit_hit.clone())
    }

    pub(super) fn discard_unissued(&mut self) {
        self.page.clear();
    }

    fn check_columns(&self, columns: &[String], types: &[String]) -> Result<(), Error> {
        if self.exchange.is_some() && self.spec.source_types.as_ref().is_some_and(|expected| {
            expected.len() != types.len() || expected.iter().zip(types).any(|(old, new)| {
                let base = new.trim().split(|c: char| !c.is_ascii_alphabetic()).next().unwrap_or("");
                !old.eq_ignore_ascii_case(if base.is_empty() { "unknown" } else { base })
            })
        }) {
            return Err("结果字段类型已变化，请重新查询并确认导出脚本".into());
        }
        if columns != self.spec.source_columns {
            return Err("结果列已变化，请重新查询并确认导出字段".into());
        }
        Ok(())
    }

    pub(super) async fn push(
        &mut self,
        output: &mut Pipeline<'_>,
        stats: &Stats,
        row: MySqlRow,
        binary: &[bool],
        columns: &[String],
        types: &[String],
    ) -> Result<bool, Error> {
        if self.read == 0 {
            self.check_columns(columns, types)?;
        }
        self.page
            .push(Pipeline::cells(row, binary, &mut self.bytes)?);
        self.read += 1;
        stats.read_rows.store(self.read, Ordering::Relaxed);
        let local = self.exchange.is_none();
        let reached =
            (local || self.spec.limit_by == LimitBy::Query) && self.spec.limit == Some(self.read);
        if reached
            || self.page.len() >= if local { 5000 } else { 500 }
            || self.bytes >= if local { 2 * 1024 * 1024 } else { 512 * 1024 }
        {
            self.flush(output, stats, types).await?;
        }
        Ok(reached || self.spec.limit == Some(output.sent))
    }

    async fn flush(
        &mut self,
        output: &mut Pipeline<'_>,
        stats: &Stats,
        types: &[String],
    ) -> Result<(), Error> {
        if self.page.is_empty() {
            return Ok(());
        }
        let rows = std::mem::take(&mut self.page);
        self.bytes = 0;
        if let Some(indexes) = &self.spec.projection {
            let values = rows
                .into_iter()
                .map(|row| {
                    indexes
                        .iter()
                        .map(|&i| literal(row[i].as_deref(), &types[i]))
                        .collect()
                })
                .collect();
            return self.write(output, values).await;
        }
        let exchange = self.exchange.as_mut().unwrap();
        let (reply, rx) = oneshot::channel();
        let expected = Expected {
            id: exchange.id,
            count: rows.len(),
            reply,
        };
        let batch = Batch {
            offset: self.read - rows.len(),
            rows,
            expected,
        };
        exchange
            .tx
            .as_ref()
            .unwrap()
            .try_send(batch)
            .map_err(|_| "导出客户端已断开")?;
        exchange.id += 1;
        exchange.pending.push_back(rx);
        // The window includes both unread and issued batches, even if the
        // browser reads faster than it can execute the scripts.
        if exchange.pending.len() >= output.options.threads
            || exchange.pending.front().is_some_and(|rx| !rx.is_empty())
        {
            self.receive(output, stats).await?;
        }
        Ok(())
    }

    async fn receive(&mut self, output: &mut Pipeline<'_>, stats: &Stats) -> Result<(), Error> {
        let rx = self.exchange.as_mut().unwrap().pending.pop_front().unwrap();
        let result = rx.await.map_err(|_| "导出客户端已断开")?;
        stats
            .filter_errors
            .fetch_add(result.filter_errors, Ordering::Relaxed);
        stats
            .transform_errors
            .fetch_add(result.transform_errors, Ordering::Relaxed);
        stats
            .filtered_rows
            .fetch_add(result.filtered, Ordering::Relaxed);
        self.write(output, result.rows).await
    }

    async fn write(
        &self,
        output: &mut Pipeline<'_>,
        mut rows: Vec<Vec<String>>,
    ) -> Result<(), Error> {
        output.queue(&self.spec.columns).await?;
        let format = output.options.format;
        while !rows.is_empty() {
            let available = export_writer::SHEET_ROWS - output.sent % export_writer::SHEET_ROWS;
            let tail = if format == Format::Xlsx && rows.len() > available {
                rows.split_off(available)
            } else {
                Vec::new()
            };
            output
                .encode(rows.len(), move |first, keys| {
                    export_writer::encode_typed(format, keys, first, rows)
                })
                .await?;
            // For script jobs, the slot stays occupied through encoding. A
            // projection-only export can use all the slots for encoding.
            if self.exchange.is_some() && !output.pending.is_empty() {
                output.write_next().await?;
            }
            output.read.store(output.sent, Ordering::Relaxed);
            rows = tail;
        }
        Ok(())
    }

    pub(super) async fn finish(
        mut self,
        mut output: Pipeline<'_>,
        stats: &Stats,
        columns: &[String],
        types: &[String],
    ) -> Result<File, Error> {
        self.check_columns(columns, types)?;
        self.flush(&mut output, stats, types).await?;
        if let Some(exchange) = &mut self.exchange {
            // Signal EOF before waiting for the final partially filled window.
            exchange.tx.take();
            while self.spec.limit != Some(output.sent)
                && self
                    .exchange
                    .as_ref()
                    .is_some_and(|e| !e.pending.is_empty())
            {
                self.receive(&mut output, stats).await?;
            }
        }
        output.finish(&self.spec.columns).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_duplicate_output_names() {
        let body = json!({"processing":{
            "columns":["alias","alias"],"sourceColumns":["x","y"],"limitBy":"query"
        }});
        assert!(create(&body, options(1)).is_err());
    }

    #[test]
    fn detects_schema_change_before_running_a_script() {
        let (mut p, _) = setup(2, None);
        p.spec.source_types = Some(vec!["int".into()]);
        assert!(p.check_columns(&["id".into()], &["INT UNSIGNED".into()]).is_ok());
        assert!(p.check_columns(&["id".into()], &["varchar".into()]).is_err());
    }

    fn options(threads: usize) -> Options {
        Options {
            threads,
            format: Format::Json,
            limit: None,
            output_limit: None,
        }
    }

    fn setup(threads: usize, limit: Option<usize>) -> (Processor, Arc<Client>) {
        let (processor, client)=create(&json!({"processing":{"columns":["alias"],"sourceColumns":["id"],"limitBy":"filtered","limit":limit}}),options(threads)).unwrap();
        (processor.unwrap(), client.unwrap())
    }

    #[tokio::test]
    async fn ordered_submission_truncates_after_filter_and_counts_skips() {
        let (mut processor, client) = setup(3, Some(2));
        let stats = Stats::default();
        let mut output = Pipeline::new(options(3), &stats.rows);
        for n in 0..2 {
            processor.page = vec![vec![None], vec![Some(n.to_string())]];
            processor.read += 2;
            processor.flush(&mut output, &stats, &[]).await.unwrap();
            let batch = client.next(n).await.unwrap();
            assert_eq!(batch, json!({"id":n,"offset":2*n,"rows":[[null],[n.to_string()]]}));
            assert_eq!(client.next(n).await.unwrap(), batch, "retry must replay the same batch");
        }
        let second = json!({"id":1,"rows":[["2"],["3"]],"filterErrors":0,"transformErrors":1});
        assert!(client.submit(second.clone()).is_err());
        assert!(client
            .submit(json!({"id":0,"rows":[["1","2"]],"filterErrors":0,"transformErrors":0}))
            .is_err());
        assert_eq!(
            client
                .submit(json!({"id":0,"rows":[["1"]],"filterErrors":1,"transformErrors":0}))
                .unwrap()["done"],
            false
        );
        assert_eq!(client.submit(json!({"id":0,"rows":[["1"]],"filterErrors":1,"transformErrors":0})).unwrap()["done"], false);
        let signal = processor.limit_signal().unwrap();
        assert_eq!(client.submit(second).unwrap()["done"], true);
        tokio::time::timeout(Duration::from_millis(100), signal.notified()).await.unwrap();
        assert_eq!(client.next(2).await.unwrap()["done"], true);
        let file = processor
            .finish(output, &stats, &["id".into()], &[])
            .await
            .unwrap();
        assert_eq!(
            std::io::read_to_string(file).unwrap(),
            r#"[{"alias":1},{"alias":2}]"#
        );
        assert_eq!(stats.rows.load(Ordering::Relaxed), 2);
        assert_eq!(stats.filtered_rows.load(Ordering::Relaxed), 1);
        assert_eq!(stats.filter_errors.load(Ordering::Relaxed), 1);
        assert_eq!(stats.transform_errors.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn late_retry_and_future_request_do_not_consume_the_next_batch() {
        let (mut processor, client) = setup(4, None);
        let stats = Stats::default();
        let mut output = Pipeline::new(options(4), &stats.rows);
        for n in 0..3 {
            processor.page = vec![vec![Some(n.to_string())]];
            processor.read += 1;
            processor.flush(&mut output, &stats, &[]).await.unwrap();
        }
        assert!(client.next(1).await.is_err());
        let (a, b) = tokio::join!(client.next(0), client.next(0));
        assert_eq!(a.unwrap(), b.unwrap());
        let second = client.next(1).await.unwrap();
        client.submit(json!({"id":0,"rows":[["0"]],"filterErrors":0,"transformErrors":0})).unwrap();
        assert!(client.next(0).await.is_err());
        assert!(client.next(3).await.is_err());
        assert_eq!(client.next(1).await.unwrap(), second);
        assert_eq!(client.next(2).await.unwrap()["rows"], json!([["2"]]));
    }

    #[tokio::test]
    async fn final_partial_window_signals_eof_and_disconnect_releases_waiter() {
        let (mut processor, client) = setup(6, None);
        processor.page = vec![vec![Some("1".into())]];
        processor.read = 1;
        let task = tokio::spawn(async move {
            let stats = Stats::default();
            processor
                .finish(
                    Pipeline::new(options(6), &stats.rows),
                    &stats,
                    &["id".into()],
                    &[],
                )
                .await
        });
        assert_eq!(client.next(0).await.unwrap()["id"], 0);
        assert_eq!(client.next(1).await.unwrap()["done"], true);
        drop(client);
        assert!(tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap()
            .is_err());
    }

    #[tokio::test]
    async fn typed_projection_reorders_and_keeps_decimal_text() {
        let (processor,client)=create(&json!({"processing":{"columns":["doc","number","text"],"sourceColumns":["a","b","c","d"],"projection":[3,1,0],"limitBy":"query","limit":1}}),options(1)).unwrap();
        assert!(client.is_none());
        let mut processor = processor.unwrap();
        assert!(processor.check_columns(&["changed".into()], &[]).is_err());
        processor.page = vec![vec![
            Some("001".into()),
            Some("9007199254740993.01200".into()),
            None,
            Some(r#"{"ok":true}"#.into()),
        ]];
        processor.read = 1;
        let stats = Stats::default();
        let file = processor
            .finish(
                Pipeline::new(options(1), &stats.rows),
                &stats,
                &["a", "b", "c", "d"].map(str::to_owned),
                &["varchar", "decimal", "int", "json"].map(str::to_owned),
            )
            .await
            .unwrap();
        assert_eq!(
            std::io::read_to_string(file).unwrap(),
            r#"[{"doc":{"ok":true},"number":9007199254740993.01200,"text":"001"}]"#
        );
        assert_eq!(literal(Some("0000"), "year"), r#""0000""#);
        assert_eq!(literal(Some("2026"), "year"), "2026");
    }
}
