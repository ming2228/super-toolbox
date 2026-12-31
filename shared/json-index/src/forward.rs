//! Speculative array projection during validation. Only the caller's private
//! staging area receives bytes. A hole invalidates the entire staged prefix.
use super::*;
pub(super) struct Forward {
    transform: Option<TransformPlan>,
    row: Vec<u8>,
}
impl Forward {
    pub(super) fn stats(&self) -> (usize, usize, bool) {
        self.transform
            .as_ref()
            .map_or((0, 0, false), TransformPlan::execution_stats)
    }
    pub(super) fn write(
        &mut self,
        raw: &str,
        fields: Option<&projection::Projection>,
        i: usize,
        write: &mut impl FnMut(&[u8]) -> bool,
    ) -> bool {
        if raw.is_empty() {
            return false;
        }
        let Some(plan) = &self.transform else {
            return write(raw.as_bytes());
        };
        if raw.len() > stream::MAX_BYTES {
            return false;
        }
        if let Some(token) = fields.and_then(|f| plan.projected_scalar(f)) {
            return write(token.as_bytes());
        }
        self.row.clear();
        plan.apply(raw.as_bytes(), i, i + 1, &mut self.row) && write(&self.row)
    }
}
impl Engine {
    /// Call after enabling replay, before the first chunk. The array-only
    /// writer cannot reconstruct original object key escapes from decoded keys.
    pub fn start_output(&mut self, code: &str, zone: &str) -> bool {
        if !self.index_replay
            || !self.fused
            || !matches!(self.sort, Plan::Skip)
            || self.processed != 0
            || self.indexed
            || code.len() > 4096
            || code.contains("length")
        {
            return false;
        }
        let transform = if code.is_empty() {
            None
        } else {
            let Some(plan) = TransformPlan::compile_with_zone(&self.lang, code, false, zone) else {
                return false;
            };
            Some(plan)
        };
        self.stream = Stream::project(&self.filter, &self.sort);
        self.forward = Some(Forward {
            transform,
            row: Vec::new(),
        });
        true
    }
    pub fn output_stats(&self) -> Option<(usize, usize, bool)> {
        self.forward.as_ref().map(Forward::stats)
    }
}
