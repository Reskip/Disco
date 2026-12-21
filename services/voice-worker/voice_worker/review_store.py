"""Durable, leased text review. Model proposals never modify ASR or identities."""
import datetime as dt
import hashlib
import json
import math
import re
import time

MAX_SOURCE_BYTES = 44000
MAX_BATCH_SECONDS = 600
NUMBER_TOKENS = r'[0-9]+(?:[.,][0-9]+)*|[零〇一二三四五六七八九十百千万亿两点]+'
MANUAL_TEXT_SQL = "EXISTS(SELECT 1 FROM corrections c WHERE c.utterance_id=u.id AND json_valid(c.before_json) AND json_valid(c.after_json) AND json_extract(c.before_json,'$.text') IS NOT json_extract(c.after_json,'$.text'))"


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def install(db):
    db.executescript("""
    CREATE TABLE IF NOT EXISTS review_dirty (recording_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS review_jobs (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, snapshot TEXT NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt REAL NOT NULL DEFAULT 0, lease_token TEXT, lease_until REAL NOT NULL DEFAULT 0,
      result TEXT, updated_at REAL NOT NULL);
    CREATE INDEX IF NOT EXISTS review_jobs_queue ON review_jobs(status,next_attempt);
    CREATE TABLE IF NOT EXISTS review_outputs (
      utterance_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, source_version INTEGER NOT NULL,
      source_text TEXT NOT NULL, corrected_text TEXT NOT NULL, uncertain INTEGER NOT NULL,
      media_likely INTEGER, text_manual INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS review_source_members (utterance_id TEXT PRIMARY KEY, job_id TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS review_corrections_utterance ON corrections(utterance_id);
    """)
    for event, owner in (("INSERT", "NEW"), ("UPDATE", "NEW"), ("DELETE", "OLD")):
        db.execute("CREATE TRIGGER IF NOT EXISTS review_utterance_" + event.lower() + " AFTER " + event + " ON utterances BEGIN INSERT INTO review_dirty(recording_id) VALUES (" + owner + ".recording_id) ON CONFLICT(recording_id) DO UPDATE SET revision=revision+1; END")
    db.execute("CREATE TRIGGER IF NOT EXISTS review_recording_complete AFTER UPDATE OF state ON recordings WHEN NEW.state='completed' BEGIN INSERT INTO review_dirty(recording_id) VALUES (NEW.id) ON CONFLICT(recording_id) DO UPDATE SET revision=revision+1; END")
    # First deployment only: current conversations, not an unbounded paid backfill.
    if not db.execute("SELECT 1 FROM settings WHERE key='reviewSchemaVersion'").fetchone():
        db.execute("INSERT OR IGNORE INTO review_dirty(recording_id) SELECT id FROM recordings WHERE state='completed' AND julianday(started_at)>=julianday('now','-2 hours')")
        db.execute("INSERT INTO settings(key,value) VALUES ('reviewSchemaVersion','1')")
    db.commit()


def projection(store, utterance):
    item = dict(utterance)
    manual = bool(store.one("SELECT "+MANUAL_TEXT_SQL+" AS manual FROM utterances u WHERE id=?", (item["id"],))["manual"])
    item.update(displayText=item["text"], textSource="manual" if manual else "asr")
    row = store.one("SELECT o.* FROM review_outputs o JOIN review_jobs j ON j.id=o.job_id WHERE o.utterance_id=? AND j.status='ready'", (item["id"],))
    if row and row["source_version"] == item["version"] and row["source_text"] == item["text"]:
        item["review"] = {"uncertain": bool(row["uncertain"]), "mediaLikely": None if row["media_likely"] is None else bool(row["media_likely"])}
        if not manual and not row["text_manual"] and not row["uncertain"]:
            item.update(displayText=row["corrected_text"], textSource="review")
    return item


class ReviewStore:
    def __init__(self, store, clock=time.time):
        self.store, self.clock = store, clock

    def enqueue(self, ids):
        if not isinstance(ids, list) or not 1 <= len(ids) <= 80 or any(not isinstance(ident, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", ident) for ident in ids):
            raise ValueError("复核录音标识无效")
        with self.store.tx() as db:
            for ident in set(ids):
                if not db.execute("SELECT 1 FROM recordings WHERE id=?", (ident,)).fetchone():
                    raise KeyError(ident)
                db.execute("INSERT INTO review_dirty(recording_id) VALUES (?) ON CONFLICT(recording_id) DO UPDATE SET revision=revision+1", (ident,))
        return {"queued": len(set(ids))}

    def acoustics(self, row):
        result = {"rmsDbfs": None, "speechRatio": None, "acousticScope": "recording", "rmsKind": "max_speech_segment_rms_dbfs"}
        try:
            path = (self.store.root / row["path"]).with_suffix(".json").resolve()
            path.relative_to((self.store.root / "audio").resolve())
            if path.stat().st_size > 1024 * 1024:
                return result
            gate = json.loads(path.read_text(encoding="utf-8")).get("speech_gate", {})
            for key, source, low, high in (("rmsDbfs", "maxSpeechRmsDbfs", -160, 0), ("speechRatio", "speechRatio", 0, 1)):
                value = gate.get(source)
                if not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value) and low <= value <= high:
                    result[key] = value
        except (OSError, ValueError, TypeError, AttributeError):
            pass
        return result

    def sources(self, rows):
        sources = []
        for row in rows:
            acoustic = self.acoustics(row)
            start = dt.datetime.fromisoformat(row["started_at"])
            for utterance in self.store.rows("SELECT u.*,"+MANUAL_TEXT_SQL+" AS corrected FROM utterances u WHERE recording_id=? ORDER BY start_seconds,id", (row["id"],)):
                if not utterance["text"].strip():
                    continue
                sources.append({"id": utterance["id"], "utteranceId": utterance["id"], "recordingId": row["id"],
                    "version": utterance["version"], "text": utterance["text"], "originalText": utterance["original_text"],
                    "textManual": bool(utterance["corrected"]),
                    "person": utterance["person"], "personId": utterance["person_id"], "identitySource": utterance["identity_source"],
                    "matchScore": utterance["match_score"], "matchScoreKind": "cosine_similarity", "speakerLocalId": utterance["speaker_local_id"],
                    "absoluteStartAt": (start+dt.timedelta(seconds=utterance["start_seconds"])).isoformat(timespec="milliseconds"),
                    "startSeconds": utterance["start_seconds"], "endSeconds": utterance["end_seconds"], **acoustic})
        return sorted(sources, key=lambda item: (item["absoluteStartAt"], item["id"]))

    def snapshot(self, rows, sources=None):
        sources = self.sources(rows) if sources is None else sources
        ids = [row["id"] for row in rows]
        payload = {"recordingIds": ids, "sources": sources}
        return {"id": hashlib.sha256(encoded([ids, [source['id'] for source in sources]]).encode()).hexdigest(),
                "date": dt.datetime.fromisoformat(rows[0]["started_at"]).astimezone(self.store.timezone).date().isoformat(),
                "inputFingerprint": hashlib.sha256(encoded(payload).encode()).hexdigest(), **payload}

    def refresh(self):
        dirty = self.store.rows("SELECT d.*,r.started_at FROM review_dirty d JOIN recordings r ON r.id=d.recording_id ORDER BY r.started_at DESC LIMIT 200")
        revisions = {row["recording_id"]: row["revision"] for row in dirty}
        days = {dt.datetime.fromisoformat(row["started_at"]).astimezone(self.store.timezone).date() for row in dirty}
        for day in days:
            start = dt.datetime.combine(day, dt.time(), self.store.timezone)
            rows = self.store.rows("SELECT * FROM recordings WHERE julianday(started_at)>=julianday(?) AND julianday(started_at)<julianday(?) AND state NOT IN ('not_speech','failed','upload_failed','submission_unknown','result_unknown') ORDER BY julianday(started_at),id LIMIT 10001", (start.isoformat(), (start+dt.timedelta(days=1)).isoformat()))
            if len(rows) > 10000:
                continue
            groups, group, end = [], [], 0
            for row in rows:
                begun = dt.datetime.fromisoformat(row["started_at"]).timestamp()
                if group and begun > end+60:
                    groups.append(group)
                    group = []
                group.append(row)
                end = max(end, begun+row["duration"]) if len(group)>1 else begun+row["duration"]
            if group:
                groups.append(group)
            for group in groups:
                if not any(row["id"] in revisions for row in group):
                    continue
                batches, batch = [], []
                for row in group:
                    span = dt.datetime.fromisoformat(row["started_at"]).timestamp()-dt.datetime.fromisoformat(batch[0]["started_at"]).timestamp() if batch else 0
                    if batch and span >= MAX_BATCH_SECONDS:
                        batches.append((batch, True))
                        batch = []
                    batch.append(row)
                if batch:
                    end = max(dt.datetime.fromisoformat(row["started_at"]).timestamp()+row["duration"] for row in batch)
                    first = dt.datetime.fromisoformat(batch[0]["started_at"]).timestamp()
                    batches.append((batch, end <= self.clock()-60 or end-first >= MAX_BATCH_SECONDS))
                divided = []
                for batch, settled in batches:
                    # Old sealed windows need no transcript or sidecar reads.
                    if not settled or not any(row['id'] in revisions for row in batch) or any(row['state'] != 'completed' for row in batch):
                        continue
                    sources = self.sources(batch)
                    pack = []
                    for source in sources:
                        if pack and (len(pack) >= 200 or len(encoded(pack+[source]).encode()) > MAX_SOURCE_BYTES):
                            owners = {item['recordingId'] for item in pack}
                            divided.append(([row for row in batch if row['id'] in owners], pack, settled))
                            pack = []
                        pack.append(source)
                    if pack:
                        owners = {item['recordingId'] for item in pack}
                        divided.append(([row for row in batch if row['id'] in owners], pack, settled))
                    if not sources:
                        divided.append((batch, [], settled))
                for batch, sources, settled in divided:
                    # The complete time window was selected above. A changed
                    # sentence can move byte-pack boundaries for other owners.
                    snapshot = self.snapshot(batch, sources)
                    too_large = len(encoded(sources).encode()) > MAX_SOURCE_BYTES
                    with self.store.tx() as db:
                        current = db.execute("SELECT fingerprint FROM review_jobs WHERE id=?", (snapshot["id"],)).fetchone()
                        if sources and (not current or current["fingerprint"] != snapshot["inputFingerprint"]):
                            for source in sources:
                                old = db.execute("SELECT job_id FROM review_source_members WHERE utterance_id=?", (source["id"],)).fetchone()
                                if old and old["job_id"] != snapshot["id"]:
                                    db.execute("UPDATE review_jobs SET status='superseded',lease_token=NULL,lease_until=0 WHERE id=?", (old["job_id"],))
                                db.execute("INSERT INTO review_source_members VALUES (?,?) ON CONFLICT(utterance_id) DO UPDATE SET job_id=excluded.job_id", (source["id"], snapshot["id"]))
                            db.execute("INSERT INTO review_jobs(id,fingerprint,snapshot,status,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint,snapshot=excluded.snapshot,status=excluded.status,attempts=0,next_attempt=0,lease_token=NULL,lease_until=0,result=NULL,updated_at=excluded.updated_at", (snapshot["id"], snapshot["inputFingerprint"], encoded(snapshot), "too_large" if too_large else "queued", self.clock()))
                # Persist every subpack before acknowledging its source event.
                # A crash between packs leaves the event for idempotent replay.
                completed = {row['id'] for batch, _sources, _settled in divided for row in batch}
                with self.store.tx() as db:
                    for ident in completed:
                        if ident in revisions:
                            db.execute("DELETE FROM review_dirty WHERE recording_id=? AND revision=?", (ident, revisions[ident]))
        # Rejected noise cannot keep an otherwise empty queue dirty forever.
        with self.store.tx() as db:
            db.execute("DELETE FROM review_dirty WHERE recording_id IN (SELECT id FROM recordings WHERE state IN ('not_speech','failed','upload_failed','submission_unknown','result_unknown'))")

    def pending(self, limit=1):
        limit = max(1, min(5, int(limit)))
        if self.store.review_lock.acquire(blocking=False):
            try:
                self.refresh()
            finally:
                self.store.review_lock.release()
        with self.store.tx() as db:
            db.execute("UPDATE review_jobs SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'queued' END,lease_token=NULL,lease_until=0,next_attempt=? WHERE status='running' AND lease_until<=?", (self.clock()+60, self.clock()))
            rows = db.execute("SELECT snapshot FROM review_jobs WHERE status='queued' AND attempts<3 AND next_attempt<=? ORDER BY updated_at LIMIT ?", (self.clock(), limit)).fetchall()
        return {"items": [json.loads(row["snapshot"]) for row in rows]}

    def get(self, ident):
        row = self.store.one("SELECT * FROM review_jobs WHERE id=?", (ident,))
        if not row:
            raise KeyError(ident)
        return {**json.loads(row["snapshot"]), "status": row["status"], "attempts": row["attempts"], "result": json.loads(row["result"]) if row["result"] else None}

    def topics(self, recording_ids):
        if not recording_ids:
            return []
        marks = ','.join('?' for _ in recording_ids)
        jobs = self.store.rows("SELECT DISTINCT j.result,j.snapshot FROM review_jobs j JOIN review_outputs o ON o.job_id=j.id JOIN utterances u ON u.id=o.utterance_id WHERE j.status='ready' AND u.recording_id IN ("+marks+")", recording_ids)
        topics, seen = [], set()
        for job in jobs:
            snapshot = json.loads(job["snapshot"])
            # A manual edit invalidates the whole topic, including other clips.
            if any(not (live := self.store.one("SELECT version,text FROM utterances WHERE id=?", (source["id"],))) or live['version'] != source['version'] or live['text'] != source['text'] for source in snapshot['sources']):
                continue
            for topic in json.loads(job["result"])["topics"]:
                key = encoded(topic)
                if key not in seen:
                    seen.add(key)
                    topics.append(topic)
        return topics

    def claim(self, ident, body):
        from .store import Conflict
        token, lease = body.get("jobToken"), body.get("leaseSeconds", 360)
        if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", token) or isinstance(lease, bool) or not isinstance(lease, int) or not 30 <= lease <= 600:
            raise ValueError("复核租约无效")
        with self.store.tx() as db:
            row = db.execute("SELECT * FROM review_jobs WHERE id=?", (ident,)).fetchone()
            if not row:
                raise KeyError(ident)
            if row["fingerprint"] != body.get("inputFingerprint"):
                raise Conflict("原文已变更")
            if row["status"] == "running" and row["lease_token"] == token and row["lease_until"] > self.clock():
                return {**json.loads(row["snapshot"]), "jobToken": token}
            if row["status"] != "queued" or row["attempts"] >= 3 or row["next_attempt"] > self.clock():
                raise Conflict("复核已被领取")
            db.execute("UPDATE review_jobs SET status='running',attempts=attempts+1,lease_token=?,lease_until=?,updated_at=? WHERE id=?", (token, self.clock()+lease, self.clock(), ident))
        return {**json.loads(row["snapshot"]), "jobToken": token}

    def lease(self, db, ident, body):
        from .store import Conflict
        row = db.execute("SELECT * FROM review_jobs WHERE id=?", (ident,)).fetchone()
        if not row:
            raise KeyError(ident)
        if row["status"] != "running" or row["fingerprint"] != body.get("inputFingerprint") or row["lease_token"] != body.get("jobToken") or row["lease_until"] <= self.clock():
            raise Conflict("复核租约或原文已变更")
        return row

    def complete(self, ident, body):
        from .store import Conflict
        with self.store.tx() as db:
            row = self.lease(db, ident, body)
            snapshot = json.loads(row["snapshot"])
            sources = {source["id"]: source for source in snapshot["sources"]}
            for source in sources.values():
                live = db.execute("SELECT * FROM utterances WHERE id=?", (source["id"],)).fetchone()
                fields = (("version", "version"), ("text", "text"), ("original_text", "originalText"),
                          ("person", "person"), ("person_id", "personId"), ("identity_source", "identitySource"),
                          ("match_score", "matchScore"), ("speaker_local_id", "speakerLocalId"))
                if not live or any(live[column] != source[key] for column, key in fields):
                    raise Conflict("原文已修改，复核结果未应用")
            result = self.validate(body.get("result"), sources)
            for proposed in result["utterances"]:
                source = sources[proposed["sourceId"]]
                db.execute("INSERT INTO review_outputs VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(utterance_id) DO UPDATE SET job_id=excluded.job_id,source_version=excluded.source_version,source_text=excluded.source_text,corrected_text=excluded.corrected_text,uncertain=excluded.uncertain,media_likely=excluded.media_likely,text_manual=excluded.text_manual", (source["id"], ident, source["version"], source["text"], proposed["correctedText"], proposed["uncertain"], proposed["mediaLikely"], source["textManual"]))
            db.execute("UPDATE review_jobs SET status='ready',result=?,lease_token=NULL,lease_until=0,updated_at=? WHERE id=?", (encoded(result), self.clock(), ident))
        return self.get(ident)

    @staticmethod
    def validate(result, sources):
        if not isinstance(result, dict) or set(result) != {"utterances", "topics"} or not isinstance(result["utterances"], list) or len(result["utterances"]) != len(sources):
            raise ValueError("复核逐句结果无效")
        seen = set()
        for item in result["utterances"]:
            if not isinstance(item, dict) or set(item) != {"sourceId", "correctedText", "uncertain", "mediaLikely"}:
                raise ValueError("复核字段无效")
            ident, text = item["sourceId"], item["correctedText"]
            if not isinstance(ident, str) or ident not in sources or ident in seen or not isinstance(text, str) or not text.strip() or len(text)>20000 or not isinstance(item["uncertain"], bool) or item["mediaLikely"] is not None and not isinstance(item["mediaLikely"], bool):
                raise ValueError("复核逐句内容无效")
            if '\0' in text or sources[ident]['textManual'] and text != sources[ident]['text'] or re.findall(NUMBER_TOKENS, text) != re.findall(NUMBER_TOKENS, sources[ident]['text']):
                raise ValueError("复核不得改变人工原文或数字")
            seen.add(ident)
        if not isinstance(result["topics"], list) or len(result["topics"])>8:
            raise ValueError("复核话题无效")
        for item in result["topics"]:
            if not isinstance(item, dict) or set(item) != {"text", "sourceIds"} or not isinstance(item["text"], str) or not 1<=len(item["text"])<=600 or not item['text'].strip() or '\0' in item['text'] or not isinstance(item["sourceIds"], list) or not 1 <= len(item['sourceIds']) <= 200 or any(not isinstance(ident, str) or ident not in sources for ident in item["sourceIds"]):
                raise ValueError("复核话题引用无效")
        if len(encoded(result).encode()) > 256000:
            raise ValueError("复核结果过大")
        return result

    def fail(self, ident, body):
        with self.store.tx() as db:
            row = self.lease(db, ident, body)
            db.execute("UPDATE review_jobs SET status=?,next_attempt=?,lease_token=NULL,lease_until=0,updated_at=? WHERE id=?", ("failed" if row["attempts"] >= 3 else "queued", self.clock()+60*2**(row["attempts"]-1), self.clock(), ident))
        return {"status": "failed" if row["attempts"] >= 3 else "queued"}
