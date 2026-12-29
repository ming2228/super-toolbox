"""Isolated storage tests for super-toolbox. Run with Python 3.12 on macOS."""
import base64
import csv
import itertools
import json
import math
import os
from pathlib import Path
import random
import resource
import sqlite3
import statistics
import subprocess
import sys
import tempfile
from time import perf_counter as clock, process_time


def sql_open(page=4096):
    db = sqlite3.connect("store.db", isolation_level=None)
    db.execute(f"PRAGMA page_size={page}")
    assert db.execute("PRAGMA page_size").fetchone()[0]==page
    assert db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
    db.execute("PRAGMA synchronous=FULL")
    assert db.execute("PRAGMA synchronous").fetchone()[0] == 2
    return db


def disk():
    return sum(p.stat().st_size for p in Path(".").rglob("*") if p.is_file())


def percentile(values, p):
    return sorted(values)[math.ceil(len(values)*p)-1]


def fixture(path, count):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    aes = AESGCM(AESGCM.generate_key(bit_length=256))

    def seal(data):
        iv = os.urandom(12)
        blob = aes.encrypt(iv, data, None)
        return base64.b64encode(iv + blob[-16:] + blob[:-16])

    with path.open("wb") as f:
        for i in range(count):
            number = str(i).encode()
            f.write(b" ".join((seal(number.ljust(48)), seal(number.ljust(1024)), seal(number))) + b"\n")


def kv(engine, source, n, batch):
    # Eight runs, each with consecutive iterations and an atomic snapshot.
    with source.open("rb") as f:
        rows = [line.split() for line in itertools.islice(f,n)]
    assert len(rows) == n and n % (8*batch) == 0
    width = n//8
    keys = [f"{i//width:02}:{i%width:08}".encode() for i in range(n)]
    sqlite = engine != "rocks"
    page_size = 8192 if engine=="sqlite8" else 4096
    if sqlite:
        db = sql_open(page_size)
        db.executescript("""
        CREATE TABLE runs(id INTEGER PRIMARY KEY, snap BLOB);
        CREATE TABLE result(run INTEGER, iteration INTEGER, summary BLOB, detail BLOB,
          PRIMARY KEY(run, iteration)) WITHOUT ROWID;
        """.replace("WITHOUT ROWID", "" if engine=="rowid" else "WITHOUT ROWID"))
        db.executemany("INSERT INTO runs VALUES(?,NULL)", [(r,) for r in range(8)])
    else:
        from rocksdict import Options, Rdict, WriteBatch, WriteOptions
        opt = Options(raw_mode=True)
        opt.create_if_missing(True)
        db = Rdict("store", opt)
        wo = WriteOptions()
        wo.sync = True

    durations = []
    cpu, start = process_time(), clock()
    for offset in range(0, width, batch):
        for run in range(8):
            t = clock()
            first = run*width + offset
            if sqlite:
                db.execute("BEGIN")
                for i in range(first, first+batch):
                    db.execute("INSERT INTO result VALUES(?,?,?,?)",
                               (run, i % width, rows[i][0], rows[i][1]))
                db.execute("UPDATE runs SET snap=? WHERE id=?", (rows[first+batch-1][2], run))
                db.execute("COMMIT")
            else:
                wb = WriteBatch(raw_mode=True)
                for i in range(first, first+batch):
                    wb.put(b"s"+keys[i], rows[i][0])
                    wb.put(b"d"+keys[i], rows[i][1])
                wb.put(bytes([run]), rows[first+batch-1][2])
                db.write(wb, wo)
            durations.append(clock()-t)
    elapsed, cpu = clock()-start, process_time()-cpu
    t = clock()
    if not sqlite:
        db.flush()
    db.close()
    close_ms = (clock()-t)*1000
    size = disk()
    db = sql_open(page_size) if sqlite else Rdict("store", opt)
    rng = random.Random(42)
    ids = rng.choices(range(n), k=20000)
    pages = [rng.randrange(8)*width+rng.randrange(width//2, width-20) for _ in range(2000)]

    def detail(i):
        if sqlite:
            return db.execute("SELECT detail FROM result WHERE run=? AND iteration=?",
                              divmod(i,width)).fetchone()[0]
        return db[b"d"+keys[i]]

    def page(i):
        if sqlite:
            return [v[0] for v in db.execute(
                "SELECT summary FROM result WHERE run=? AND iteration>=? ORDER BY iteration LIMIT 20",
                divmod(i,width))]
        return [v for _, v in itertools.islice(db.items(from_key=b"s"+keys[i]),20)]

    t = clock()
    for i in ids:
        assert detail(i) == rows[i][1]
    get_s = clock()-t
    t = clock()
    for i in pages:
        assert page(i) == [r[0] for r in rows[i:i+20]]
    page_s = clock()-t
    for run in range(8):
        snap = db.execute("SELECT snap FROM runs WHERE id=?", (run,)).fetchone()[0] if sqlite else db[bytes([run])]
        assert snap == rows[(run+1)*width-1][2]
    if sqlite:
        assert db.execute("SELECT count(*) FROM result").fetchone()[0] == n
        for i, (run, it, summary, body) in enumerate(db.execute(
                "SELECT * FROM result ORDER BY run,iteration")):
            assert (run,it) == divmod(i,width) and [summary,body] == rows[i][:2]
    else:
        assert sum(1 for _ in db.keys()) == 2*n+8
        for i in range(n):
            assert detail(i) == rows[i][1] and db[b"s"+keys[i]] == rows[i][0]
    db.close()
    return dict(n=n, batch=batch, write_s=elapsed, cpu_s=cpu, close_ms=close_ms,
                rows_s=n/elapsed, p99_ms=percentile(durations,.99)*1000,
                gets_s=len(ids)/get_s, pages_s=len(pages)/page_s, bytes=size)


def cache(engine, n, batch):
    """Four passes over a fixed set of file hashes, overwriting small metadata."""
    size = n//4
    rng = random.Random(73)
    keys = [rng.randbytes(16) for _ in range(size)]
    values = [rng.randbytes(112) for _ in range(size)]
    random.Random(97).shuffle(keys)
    sqlite = engine != "rocks"
    tuned = engine == "tuned"
    if sqlite:
        db = sql_open()
        if tuned:
            db.execute("PRAGMA cache_size=-65536")
            db.execute("PRAGMA wal_autocheckpoint=16384")
        db.execute("CREATE TABLE cache(k BLOB PRIMARY KEY, v BLOB) WITHOUT ROWID")
    else:
        from rocksdict import Options, Rdict, WriteBatch, WriteOptions
        opt = Options(raw_mode=True)
        opt.create_if_missing(True)
        db = Rdict("store", opt)
        wo = WriteOptions()
        wo.sync = True
    latency = []
    cpu, start = process_time(), clock()
    for i in range(0,n,batch):
        t = clock()
        pairs = [(keys[j%size], values[j%size]+j.to_bytes(8,"big")) for j in range(i,i+batch)]
        if sqlite:
            db.execute("BEGIN")
            db.executemany("INSERT OR REPLACE INTO cache VALUES(?,?)", pairs)
            db.execute("COMMIT")
        else:
            wb = WriteBatch(raw_mode=True)
            for k,v in pairs:
                wb.put(k,v)
            db.write(wb,wo)
        latency.append(clock()-t)
    elapsed, cpu = clock()-start, process_time()-cpu
    t = clock()
    if not sqlite:
        db.flush()
    db.close()
    close_ms = (clock()-t)*1000
    disk_bytes = disk()
    db = sql_open() if sqlite else Rdict("store",opt)
    if tuned:
        db.execute("PRAGMA cache_size=-65536")
    def get(k):
        if sqlite:
            return db.execute("SELECT v FROM cache WHERE k=?", (k,)).fetchone()[0]
        return db[k]
    ids = random.Random(77).choices(range(size), k=50000)
    t = clock()
    for i in ids:
        assert get(keys[i]) == values[i]+(i+3*size).to_bytes(8,"big")
    read_s = clock()-t
    count = db.execute("SELECT count(*) FROM cache").fetchone()[0] if sqlite else sum(1 for _ in db.keys())
    assert count == size
    for i,k in enumerate(keys):
        assert get(k) == values[i]+(i+3*size).to_bytes(8,"big")
    db.close()
    return dict(n=n,batch=batch,write_s=elapsed,cpu_s=cpu,close_ms=close_ms,
                rows_s=n/elapsed,p99_ms=percentile(latency,.99)*1000,
                gets_s=len(ids)/read_s,bytes=disk_bytes)


def measure(fn, expected):
    times = []
    for _ in range(4):
        t = clock()
        result = fn()
        times.append((clock()-t)*1000)
        assert result == expected, (result[:2],expected[:2])
    return [times[0], statistics.median(times[1:])]


def analytics(engine, source, n):
    expected = json.loads(source.with_suffix(".json").read_text())
    group = """SELECT path, count(*), sum(ms), sum(CASE WHEN status>=500 THEN 1 ELSE 0 END)
               FROM logs GROUP BY path ORDER BY path"""
    window = """SELECT path, count(*), sum(ms) FROM logs
                WHERE seq>=700000 AND seq<800000 GROUP BY path ORDER BY path"""
    sqlite = engine == "sqlite"
    if sqlite:
        db = sql_open()
        p95 = """WITH ranked AS (
          SELECT path,ms,row_number() OVER(PARTITION BY path ORDER BY ms) AS pos,
          count(*) OVER(PARTITION BY path) AS total FROM logs)
          SELECT path,ms FROM ranked WHERE pos=(total*95+99)/100 ORDER BY path"""
    else:
        import duckdb
        db = duckdb.connect("store.db" if engine != "csv" else ":memory:", config={"threads":1 if engine=="duck1" else 4})
        p95 = "SELECT path,quantile_disc(ms,0.95) FROM logs GROUP BY path ORDER BY path"
    start = clock()
    if sqlite:
        db.execute("CREATE TABLE logs(seq INTEGER PRIMARY KEY,path TEXT,status INTEGER,ms INTEGER,tag TEXT)")
        with source.open() as f:
            reader = csv.reader(f)
            next(reader)
            db.execute("BEGIN")
            db.executemany("INSERT INTO logs VALUES(?,?,?,?,?)", reader)
            db.execute("COMMIT")
        db.execute("CREATE INDEX stats ON logs(path,ms,status)")
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
    else:
        op = "TABLE" if engine != "csv" else "VIEW"
        db.execute(f"CREATE {op} logs AS SELECT * FROM read_csv('{source.as_posix().replace(chr(39),chr(39)*2)}', header=true, columns={{'seq':'BIGINT','path':'VARCHAR','status':'INTEGER','ms':'INTEGER','tag':'VARCHAR'}})")
        if engine != "csv":
            db.execute("CHECKPOINT")
    load_s = clock()-start
    result = dict(n=n,load_s=load_s,bytes=disk(),source_bytes=source.stat().st_size)
    for label, sql in zip(("group","window","p95"), (group,window,p95)):
        result[label] = measure(lambda: [list(r) for r in db.execute(sql).fetchall()],expected[label])
    if sqlite:
        def indexed():
            totals = db.execute("SELECT path,count(*) FROM logs GROUP BY path ORDER BY path")
            return [[p, db.execute("SELECT ms FROM logs WHERE path=? ORDER BY ms LIMIT 1 OFFSET ?",
                                    (p,(total*95+99)//100-1)).fetchone()[0]] for p,total in totals]
        result["indexed"] = measure(indexed,expected["p95"])
    db.close()
    if engine != "csv":
        db = sql_open() if sqlite else duckdb.connect("store.db",read_only=True)
        for label, sql in zip(("group","window","p95"), (group,window,p95)):
            assert [list(r) for r in db.execute(sql).fetchall()] == expected[label]
        db.close()
    return result


def logs(path, n):
    rng = random.Random(777)
    durations = [[] for _ in range(64)]
    errors = [0]*64
    window = [[] for _ in range(64)]
    with path.open("w") as f:
        f.write("seq,path,status,ms,tag\n")
        for i in range(n):
            p, ms, err = rng.randrange(64), rng.randrange(1,5001), rng.randrange(20)==0
            durations[p].append(ms)
            errors[p] += err
            if 700000 <= i < 800000:
                window[p].append(ms)
            f.write(f"{i},/api/{p:02},{500 if err else 200},{ms},{i:032x}\n")
    expected = dict(group=[],window=[],p95=[])
    for p, data in enumerate(durations):
        key = f"/api/{p:02}"
        expected["group"].append([key,len(data),sum(data),errors[p]])
        expected["window"].append([key,len(window[p]),sum(window[p])])
        expected["p95"].append([key,percentile(data,.95)])
    path.with_suffix(".json").write_text(json.dumps(expected))


def suite(extra=False):
    with tempfile.TemporaryDirectory(prefix="toolbox-rd-") as folder:
        root = Path(folder)
        if not extra:
            fixture(root/"sealed",102400)
            logs(root/"logs.csv",1000000)
        for r in range(3):
            cases = [
                ("kv",25600,1,["sqlite","rocks","sqlite8","rowid"],"sealed"),
                ("kv",102400,32,["rowid","sqlite8","rocks","sqlite"],"sealed"),
                ("cache",524288,128,["sqlite","rocks"],"sealed"),
                ("analysis",1000000,0,["sqlite","duck","csv","duck1"],"logs.csv")]
            if extra:
                cases = [("cache",524288,128,["tuned","rocks"],"unused")]
            for kind, n, batch, order, src in cases:
                for engine in order[r%len(order):]+order[:r%len(order)]:
                    print(r,kind,engine,n,file=sys.stderr,flush=True)
                    with tempfile.TemporaryDirectory(dir=root) as cwd:
                        subprocess.run([sys.executable,"-B",str(Path(__file__).resolve()),kind,engine,
                                        str(root/src),str(n),str(batch),str(r)],cwd=cwd,check=True)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions are required")
    if len(sys.argv)==1 or sys.argv[1:] == ["--tuned"]:
        suite(len(sys.argv)>1)
    else:
        kind,engine,src,n,batch,r = sys.argv[1:]
        if any(Path.cwd().iterdir()):
            raise RuntimeError("Empty temporary directory required")
        if kind == "kv":
            result = kv(engine,Path(src),int(n),int(batch))
        elif kind == "cache":
            result = cache(engine,int(n),int(batch))
        else:
            result = analytics(engine,Path(src),int(n))
        result.update(kind=kind,engine=engine,trial=int(r),rss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
        print(json.dumps(result),flush=True)
