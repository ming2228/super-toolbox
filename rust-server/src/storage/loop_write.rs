// Confirm each result to the scheduler only after its own COMMIT succeeds.
use super::{crypto::Crypto, perf, wrap};
use rquickjs::{prelude::Func, Object};
use rusqlite::{params, Connection};
use std::rc::Rc;

pub(super) fn attach(
    host: &Object<'_>,
    db: Rc<Connection>,
    keys: Rc<Crypto>,
) -> rquickjs::Result<()> {
    let connection = db.clone();
    host.set(
        "loopNeedsTurn",
        Func::from(move || !connection.is_autocommit()),
    )?;
    host.set(
        "persistLoop",
        Func::from(
            move |id: String,
                  iteration: i64,
                  summary: String,
                  detail: String,
                  snapshot: String,
                  key: String| {
                wrap((|| {
                    let start = perf::timer();
                    let encrypt = |input| keys.call("encrypt", input, key.clone());
                    let summary = encrypt(summary)?;
                    let detail = encrypt(detail)?;
                    let snapshot = encrypt(snapshot)?;
                    perf::crypto(start);
                    let start = perf::timer();
                    let result = write(&db, &id, iteration, &summary, &detail, &snapshot);
                    perf::sql(start);
                    result.map_err(|e| e.to_string())
                })())
            },
        ),
    )
}
fn write(
    db: &Connection,
    id: &str,
    iteration: i64,
    summary: &str,
    detail: &str,
    snapshot: &str,
) -> rusqlite::Result<()> {
    // BEGIN deliberately rejects an unexpected enclosing transaction.
    let tx = super::MeasuredTransaction(db.unchecked_transaction()?);
    {
        db.prepare_cached("INSERT INTO loop_data.loop_result(run_id,iteration,summary_enc,detail_enc) VALUES(?,?,?,?)")?
            .execute(params![id,iteration,summary,detail])?;
        if db.prepare_cached("UPDATE loop_data.loop_run SET snapshot_enc=? WHERE id=? AND finished_order IS NULL")?
            .execute(params![snapshot,id])?!=1{return Err(rusqlite::Error::QueryReturnedNoRows);}
    }
    tx.commit()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn old_and_new_layouts_require_a_real_commit() {
        for legacy in [true, false] {
            let db = Connection::open_in_memory().unwrap();
            db.execute_batch("PRAGMA foreign_keys=ON; ATTACH ':memory:' AS loop_data;")
                .unwrap();
            let schema = include_str!("loop_data.sql");
            if legacy {
                db.execute_batch(&schema.replacen(
                    "PRIMARY KEY(run_id, iteration)\n);",
                    "PRIMARY KEY(run_id, iteration)\n) WITHOUT ROWID;",
                    1,
                ))
                .unwrap();
            }
            db.execute_batch(schema).unwrap();
            assert_eq!(db.query_row("SELECT wr FROM pragma_table_list WHERE schema='loop_data' AND name='loop_result'",
                [], |r|r.get::<_,bool>(0)).unwrap(),legacy);
            db.execute_batch("INSERT INTO loop_data.loop_run(id,request_id,snapshot_enc) VALUES('run','req','old');
                CREATE TABLE loop_data.fault(id TEXT REFERENCES loop_run(id) DEFERRABLE INITIALLY DEFERRED);
                CREATE TRIGGER loop_data.fail_commit AFTER INSERT ON loop_result WHEN NEW.iteration=2
                BEGIN INSERT INTO fault VALUES('missing'); END;").unwrap();
            let outer = db.unchecked_transaction().unwrap();
            assert!(write(&db, "run", 1, "s", "d", "nested").is_err());
            outer.rollback().unwrap();
            write(&db, "run", 1, "s", "d", "first").unwrap();
            assert!(write(&db, "run", 2, "s", "d", "second").is_err());
            assert!(db.is_autocommit());
            assert_eq!(db.query_row("SELECT snapshot_enc,(SELECT count(*) FROM loop_data.loop_result) FROM loop_data.loop_run",[],
                |r| Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))).unwrap(),("first".to_owned(),1));
            db.execute_batch("DELETE FROM loop_data.loop_run").unwrap();
            assert_eq!(
                db.query_row("SELECT count(*) FROM loop_data.loop_result", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
    }

    #[test]
    fn progress_and_row_commit_together() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("ATTACH DATABASE ':memory:' AS loop_data;")
            .unwrap();
        db.execute_batch(include_str!("loop_data.sql")).unwrap();
        db.execute_batch(
            "INSERT INTO loop_data.loop_run(id,request_id,snapshot_enc) VALUES('run','req','old')",
        )
        .unwrap();
        write(&db, "run", 2, "s", "d", "first").unwrap();
        assert!(write(&db, "run", 2, "s", "d", "duplicate").is_err());
        db.execute_batch("UPDATE loop_data.loop_run SET finished_order=1")
            .unwrap();
        assert!(write(&db, "run", 1, "s", "d", "late").is_err());
        assert_eq!(db.query_row("SELECT snapshot_enc,(SELECT count(*) FROM loop_data.loop_result) FROM loop_data.loop_run",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))).unwrap(),("first".into(),1));
        assert!(db.is_autocommit());
    }
}
