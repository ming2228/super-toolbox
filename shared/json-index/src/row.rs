//! The server cannot enable arbitrary_precision on its shared serde_json
//! dependency. Only materialize one validated member (or projection) at a
//! time and retain its original numeric tokens. Depth is bounded by Stream.
use serde_json::{value::RawValue, Result};
use std::collections::HashMap;

pub type Number = String;
pub enum Json {
    Null,
    Bool(bool),
    Number(Number),
    String(String),
    Object(HashMap<String, Json>),
    Array(Vec<Json>),
}

impl Json {
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Self::Object(map) => map.get(key),
            _ => None,
        }
    }
    pub fn as_u64(&self) -> Option<u64> {
        match self {
            Self::Number(n) => n.parse().ok(),
            _ => None,
        }
    }
    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }
}
impl PartialEq<bool> for Json {
    fn eq(&self, b: &bool) -> bool {
        matches!(self, Self::Bool(v) if v == b)
    }
}

pub fn parse(raw: &str) -> Result<Json> {
    Ok(match raw.as_bytes().first() {
        Some(b'{') => {
            let fields: HashMap<String, &RawValue> = serde_json::from_str(raw)?;
            Json::Object(
                fields
                    .into_iter()
                    .map(|(k, v)| Ok((k, parse(v.get())?)))
                    .collect::<Result<_>>()?,
            )
        }
        Some(b'[') => {
            let values: Vec<&RawValue> = serde_json::from_str(raw)?;
            Json::Array(
                values
                    .into_iter()
                    .map(|v| parse(v.get()))
                    .collect::<Result<_>>()?,
            )
        }
        Some(b'"') => Json::String(serde_json::from_str(raw)?),
        Some(b'n') => Json::Null,
        Some(b't' | b'f') => Json::Bool(raw == "true"),
        _ => Json::Number(raw.to_owned()),
    })
}
