use serde_json::{json, Value};

fn numeric(text: &str) -> Value {
    let s = super::trim_key(text);
    if s.is_empty() {
        return json!(0);
    }
    if let Ok(i) = s.parse::<i64>() {
        if i.unsigned_abs() <= 9_007_199_254_740_991 {
            return json!(i);
        }
    }
    json!(s.parse::<f64>().ok())
}

pub(super) fn parse(body: &Value) -> Value {
    let config = &body["config"];
    let databases = if config[0] == "databases" {
        config[1]
            .as_str()
            .map(numeric)
            .filter(|n| n.as_f64().is_some_and(|v| v >= 0. && v.fract() == 0.))
    } else {
        None
    };
    let mut out = json!({
        "version":null,"role":null,"uptimeSec":null,"tcpPort":null,"usedMemory":null,
        "usedMemoryPeak":null,"maxMemory":null,"fragmentationRatio":null,"connectedClients":null,
        "opsPerSec":null,"keyspaceHits":null,"keyspaceMisses":null,"databases":databases
    });
    let mut rows = Vec::new();
    let mut available = false;
    for raw in body["info"].as_str().unwrap_or_default().split('\n') {
        if raw.trim_end().eq_ignore_ascii_case("# Keyspace") {
            available = true;
        }
        let Some((key, value)) = super::trim_key(raw).split_once(':') else {
            continue;
        };
        let field = match key {
            "redis_version" => {
                out["version"] = json!(value);
                continue;
            }
            "role" => {
                out["role"] = json!(value);
                continue;
            }
            "uptime_in_seconds" => "uptimeSec",
            "tcp_port" => "tcpPort",
            "used_memory" => "usedMemory",
            "used_memory_peak" => "usedMemoryPeak",
            "maxmemory" => "maxMemory",
            "mem_fragmentation_ratio" => "fragmentationRatio",
            "connected_clients" => "connectedClients",
            "instantaneous_ops_per_sec" => "opsPerSec",
            "keyspace_hits" => "keyspaceHits",
            "keyspace_misses" => "keyspaceMisses",
            _ => {
                let Some(db) = key.strip_prefix("db").filter(|s| super::local(s)) else {
                    continue;
                };
                let Some((keys, expires)) = value
                    .strip_prefix("keys=")
                    .and_then(|v| v.split_once(",expires="))
                else {
                    continue;
                };
                let expires = &expires[..expires.bytes().take_while(u8::is_ascii_digit).count()];
                if super::local(keys) && !expires.is_empty() {
                    rows.push(
                        json!({"db":numeric(db),"keys":numeric(keys),"expires":numeric(expires)}),
                    );
                }
                continue;
            }
        };
        out[field] = numeric(value);
    }
    out["keyspaceAvailable"] = json!(available || !rows.is_empty());
    out["keyspace"] = Value::Array(rows);
    out
}

#[test]
fn overview_fields_and_unavailable_info() {
    let info="redis_version:7.2.4\r\nused_memory:1024\r\nmem_fragmentation_ratio:1.23\r\ndb2:keys=12,expires=3,avg_ttl=500\r\n";
    let o = parse(&json!({"info":info,"config":["databases","16"]}));
    assert_eq!(o["version"], "7.2.4");
    assert_eq!(o["databases"], 16);
    assert_eq!(o["usedMemory"], 1024);
    assert_eq!(o["fragmentationRatio"], 1.23);
    assert_eq!(o["keyspace"], json!([{"db":2,"keys":12,"expires":3}]));
    assert_eq!(
        parse(&json!({"info":"# Keyspace\r\n"}))["keyspaceAvailable"],
        true
    );
    assert_eq!(parse(&json!({"info":null}))["keyspaceAvailable"], false);
}
