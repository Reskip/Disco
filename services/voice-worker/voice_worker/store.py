import contextlib
import datetime as dt
import json
import re
import sqlite3
import threading
import time
import uuid
from pathlib import Path

from . import review_store, text_index


def utc_now():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds")


class Conflict(Exception):
    pass


class Store:
    def __init__(self, root, cameras, utc_offset=8):
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        for directory in ("state", "audio", "transcripts", "spool"):
            (self.root / directory).mkdir(exist_ok=True)
        self.lock = threading.RLock()
        self.review_lock = threading.Lock()
        self.timezone = dt.timezone(dt.timedelta(hours=utc_offset))
        self.db = sqlite3.connect(self.root / "state" / "state.sqlite", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS cameras (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, desired_state TEXT NOT NULL DEFAULT 'paused',
          state TEXT NOT NULL DEFAULT 'paused', last_audio_at TEXT, error TEXT);
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY, camera_id TEXT NOT NULL, started_at TEXT NOT NULL,
          ended_at TEXT, reason TEXT, sample_count INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS recordings (
          id TEXT PRIMARY KEY, camera_id TEXT NOT NULL, session_id TEXT NOT NULL,
          started_at TEXT NOT NULL, ended_at TEXT NOT NULL, duration REAL NOT NULL,
          sample_offset INTEGER NOT NULL, path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'saved', task_id TEXT, error TEXT,
          attempt INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, next_poll REAL NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS attempts (
          recording_id TEXT NOT NULL, attempt INTEGER NOT NULL, day TEXT NOT NULL,
          reserved_seconds REAL NOT NULL, actual_seconds REAL, task_id TEXT, state TEXT NOT NULL,
          created_at TEXT NOT NULL, PRIMARY KEY(recording_id, attempt));
        CREATE TABLE IF NOT EXISTS utterances (
          id TEXT PRIMARY KEY, recording_id TEXT NOT NULL REFERENCES recordings(id),
          start_seconds REAL NOT NULL, end_seconds REAL NOT NULL,
          text TEXT NOT NULL, original_text TEXT NOT NULL, person TEXT NOT NULL DEFAULT '未知',
          speaker_local_id TEXT, version INTEGER NOT NULL DEFAULT 1);
        CREATE INDEX IF NOT EXISTS utterances_recording ON utterances(recording_id);
        CREATE INDEX IF NOT EXISTS recordings_queue ON recordings(state, next_poll);
        CREATE INDEX IF NOT EXISTS recordings_date ON recordings(started_at);
        CREATE INDEX IF NOT EXISTS recordings_start_time ON recordings(julianday(started_at));
        CREATE INDEX IF NOT EXISTS recordings_duration ON recordings(duration);
        CREATE TABLE IF NOT EXISTS corrections (
          id TEXT PRIMARY KEY, utterance_id TEXT NOT NULL, version INTEGER NOT NULL,
          before_json TEXT NOT NULL, after_json TEXT NOT NULL, created_at TEXT NOT NULL,
          actor_user_id TEXT);
        CREATE TABLE IF NOT EXISTS cleanup_queue (
          recording_id TEXT PRIMARY KEY, next_attempt REAL NOT NULL DEFAULT 0,
          failures INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS commands (
          id TEXT PRIMARY KEY, camera_id TEXT NOT NULL, action TEXT NOT NULL,
          response_json TEXT NOT NULL, created_at TEXT NOT NULL);
        """)
        if "actor_user_id" not in {row[1] for row in self.db.execute("PRAGMA table_info(corrections)")}:
            self.db.execute("ALTER TABLE corrections ADD COLUMN actor_user_id TEXT")
        if "asr_provider" not in {row[1] for row in self.db.execute("PRAGMA table_info(recordings)")}:
            self.db.execute("ALTER TABLE recordings ADD COLUMN asr_provider TEXT")
        if "vad_speech_frames" not in {row[1] for row in self.db.execute("PRAGMA table_info(recordings)")}:
            self.db.execute("ALTER TABLE recordings ADD COLUMN vad_speech_frames INTEGER")
        if "identity_revision" not in {row[1] for row in self.db.execute("PRAGMA table_info(recordings)")}:
            self.db.execute("ALTER TABLE recordings ADD COLUMN identity_revision INTEGER NOT NULL DEFAULT -1")
        utterance_columns = {row[1] for row in self.db.execute("PRAGMA table_info(utterances)")}
        migrate_legacy_identity = "identity_source" not in utterance_columns
        for name, definition in (("person_id", "TEXT"), ("identity_source", "TEXT NOT NULL DEFAULT 'unknown'"), ("match_score", "REAL")):
            if name not in utterance_columns:
                self.db.execute("ALTER TABLE utterances ADD COLUMN " + name + " " + definition)
        if "provider" not in {row[1] for row in self.db.execute("PRAGMA table_info(attempts)")}:
            self.db.execute("ALTER TABLE attempts ADD COLUMN provider TEXT NOT NULL DEFAULT 'paraformer'")
        review_store.install(self.db)
        with self.tx() as db:
            text_index.install(db)
            # Old attempted/uploaded jobs belong to the old provider; never send
            # their IDs, cleanup commands or retries to a different cloud.
            db.execute("UPDATE recordings SET asr_provider='paraformer' WHERE asr_provider IS NULL AND (attempt>0 OR task_id IS NOT NULL OR state IN ('uploading','upload_failed') OR EXISTS(SELECT 1 FROM cleanup_queue q WHERE q.recording_id=recordings.id))")
            # Remove only the obsolete local ceiling; other settings and all
            # archives remain intact. A legacy waiting row with a cloud task
            # resumes that task instead of creating another paid submission.
            db.execute("DELETE FROM settings WHERE key='dailyLimitSeconds'")
            db.execute("UPDATE recordings SET state=CASE WHEN task_id IS NULL THEN 'saved' ELSE 'submitted' END,error=NULL,next_poll=0 WHERE state='quota_wait'")
            if migrate_legacy_identity:
                # Legacy corrections did not record which fields were supplied.
                # Preserve them once, never freeze modern text-only corrections.
                db.execute("UPDATE utterances SET identity_source='manual' WHERE identity_source='unknown' AND (person<>'未知' OR EXISTS(SELECT 1 FROM corrections c WHERE c.utterance_id=utterances.id))")
            for camera in cameras:
                db.execute("INSERT INTO cameras(id,name) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name",
                           (camera["id"], camera["name"]))
            # A submission may have reached the service before this process died.
            db.execute("UPDATE recordings SET state='submission_unknown', error='提交期间进程中断，需核查，禁止自动重提' WHERE state='submitting'")
            db.execute("UPDATE recordings SET state='saved' WHERE state='uploading'")
            db.execute("UPDATE cameras SET state=CASE WHEN desired_state='recording' THEN 'reconnecting' ELSE 'paused' END")
            db.execute("UPDATE sessions SET ended_at=?,reason='worker_restart' WHERE ended_at IS NULL", (utc_now(),))

    @contextlib.contextmanager
    def tx(self):
        with self.lock:
            try:
                self.db.execute("BEGIN IMMEDIATE")
                yield self.db
                self.db.commit()
            except BaseException:
                self.db.rollback()
                raise

    def rows(self, sql, args=()):
        with self.lock:
            return [dict(row) for row in self.db.execute(sql, args)]

    def one(self, sql, args=()):
        rows = self.rows(sql, args)
        return rows[0] if rows else None

    def day(self):
        return dt.datetime.now(self.timezone).date().isoformat()

    def usage(self):
        used = self.one("SELECT COALESCE(SUM(reserved_seconds),0) AS seconds, COALESCE(SUM(actual_seconds),0) AS actual FROM attempts WHERE day=?", (self.day(),))
        return {"date": self.day(), "submittedSeconds": used["seconds"], "actualSeconds": used["actual"]}

    def control(self, camera_id, action, command_id):
        if action not in ("pause", "resume") or not isinstance(command_id, str) or not 1 <= len(command_id) <= 100:
            raise ValueError("需要 action=pause/resume 和 commandId")
        with self.tx() as db:
            existing = db.execute("SELECT * FROM commands WHERE id=?", (command_id,)).fetchone()
            if existing:
                if existing["camera_id"] != camera_id or existing["action"] != action:
                    raise Conflict("commandId 已用于不同命令")
                return json.loads(existing["response_json"])
            if not db.execute("SELECT id FROM cameras WHERE id=?", (camera_id,)).fetchone():
                raise KeyError(camera_id)
            desired = "recording" if action == "resume" else "paused"
            db.execute("UPDATE cameras SET desired_state=? WHERE id=?", (desired, camera_id))
            response = {"commandId": command_id, "cameraId": camera_id, "desiredState": desired, "acknowledged": False}
            db.execute("INSERT INTO commands VALUES (?,?,?,?,?)", (command_id, camera_id, action, json.dumps(response), utc_now()))
            return response

    def camera_status(self, camera_id, state, error=None, last_audio_at=None):
        with self.tx() as db:
            db.execute("UPDATE cameras SET state=?,error=?,last_audio_at=COALESCE(?,last_audio_at) WHERE id=?",
                       (state, error, last_audio_at, camera_id))

    def new_session(self, camera_id):
        session_id, started_at = str(uuid.uuid4()), utc_now()
        with self.tx() as db:
            db.execute("INSERT INTO sessions(id,camera_id,started_at) VALUES (?,?,?)", (session_id, camera_id, started_at))
        return session_id, started_at

    def finish_session(self, session_id, sample_count, reason):
        with self.tx() as db:
            db.execute("UPDATE sessions SET ended_at=?,sample_count=?,reason=? WHERE id=?", (utc_now(), sample_count, reason, session_id))

    def register_recording(self, metadata):
        columns = ("id", "camera_id", "session_id", "started_at", "ended_at", "duration", "sample_offset", "path", "sha256", "created_at", "vad_speech_frames")
        with self.tx() as db:
            db.execute("INSERT OR IGNORE INTO recordings(" + ",".join(columns) + ") VALUES (" + ",".join("?" for _ in columns) + ")",
                       tuple(metadata.get(key) for key in columns))

    def recording(self, recording_id):
        return self.one("SELECT r.*,c.name AS camera_name FROM recordings r JOIN cameras c ON c.id=r.camera_id WHERE r.id=?", (recording_id,))

    @staticmethod
    def public_recording(row):
        return {"id": row["id"], "cameraId": row["camera_id"], "cameraName": row.get("camera_name", row["camera_id"]),
                "startedAt": row["started_at"], "endedAt": row["ended_at"], "durationSeconds": row["duration"],
                "state": row["state"], "taskId": row["task_id"], "error": row["error"], "createdAt": row["created_at"],
                "utteranceCount": row.get("utterance_count", 0), "captureSessionId": row["session_id"],
                "sampleOffset": row["sample_offset"], "sampleRate": 16000}

    @staticmethod
    def public_utterance(row):
        return {"id": row["id"], "recordingId": row["recording_id"], "startSeconds": row["start_seconds"],
                "endSeconds": row["end_seconds"], "text": row["text"], "originalText": row["original_text"],
                "person": row["person"], "speakerLocalId": row["speaker_local_id"], "version": row["version"],
                "personId": row.get("person_id"), "identitySource": row.get("identity_source", "unknown"),
                "matchScore": row.get("match_score")}

    def utterances(self, recording_id):
        return [review_store.projection(self, self.public_utterance(row)) for row in self.rows("SELECT * FROM utterances WHERE recording_id=? ORDER BY start_seconds", (recording_id,))]

    def search(self, params):
        if params.get("context_for"):
            return self.conversation_context(params["context_for"])
        clauses, values = [], []
        for key, operator in (("date_from", ">="), ("date_to", "<")):
            if params.get(key):
                date = dt.date.fromisoformat(params[key])
                if key == "date_to":
                    date += dt.timedelta(days=1)
                timestamp = dt.datetime.combine(date, dt.time(), self.timezone).astimezone(dt.timezone.utc).isoformat(timespec="milliseconds")
                clauses.append("r.started_at " + operator + " ?")
                values.append(timestamp)
        if params.get("camera_id"):
            clauses.append("r.camera_id=?")
            values.append(params["camera_id"])
        if params.get("person"):
            clauses.append("EXISTS(SELECT 1 FROM utterances u WHERE u.recording_id=r.id AND u.person=?)")
            values.append(params["person"])
        if params.get("q"):
            predicate, arguments = text_index.recording_predicate(params["q"])
            clauses.append(predicate)
            values.extend(arguments)
        if "has_text" in params:
            flag = params["has_text"]
            if flag is True or flag in ("true", "1"):
                prefix = ""
            elif flag is False or flag in ("false", "0"):
                prefix = "NOT "
            else:
                raise ValueError("has_text 必须为 true 或 false")
            clauses.append(prefix + "(r.state<>'not_speech' AND EXISTS(SELECT 1 FROM utterances u WHERE u.recording_id=r.id AND length(trim(u.text, ' ' || char(9) || char(10) || char(13) || char(12288)))>0))")
        where = " WHERE " + " AND ".join(clauses) if clauses else ""
        total = self.one("SELECT COUNT(*) AS n FROM recordings r" + where, values)["n"]
        limit = max(1, min(1000, int(params.get("limit", 100))))
        offset = max(0, int(params.get("offset", 0)))
        rows = self.rows("SELECT r.*,c.name AS camera_name,(SELECT COUNT(*) FROM utterances u WHERE u.recording_id=r.id) AS utterance_count FROM recordings r JOIN cameras c ON c.id=r.camera_id" + where + " ORDER BY r.started_at DESC LIMIT ? OFFSET ?", values + [limit, offset])
        return {"items": [self.public_recording(row) for row in rows], "total": total, "limit": limit, "offset": offset}

    def conversation_context(self, identifiers):
        """Only expand indexed time intervals around hits, never load all transcripts.

        The metadata budget is separate from the model's transcript budget. It
        keeps a result playable even when an adjacent clip has no query word.
        """
        ids = identifiers.split(',') if isinstance(identifiers, str) else []
        if not 1 <= len(ids) <= 80 or any(not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', ident) for ident in ids):
            raise ValueError('检索上下文标识无效')
        found = {}
        truncated = False
        maximum = 1000
        max_duration = self.one("SELECT COALESCE(MAX(duration),0) AS seconds FROM recordings")["seconds"]
        for ident in ids:
            if ident in found:
                continue
            seed = self.one("SELECT *,julianday(started_at) AS clock FROM recordings WHERE id=?", (ident,))
            if not seed or seed['state'] == 'not_speech':
                continue
            instant = dt.datetime.fromisoformat(seed['started_at'])
            local_day = instant.astimezone(self.timezone).date()
            midnight = dt.datetime.combine(local_day, dt.time(), self.timezone)
            day_start = midnight.timestamp()/86400 + 2440587.5
            day_end = day_start+1
            start, end = seed['clock'], seed['clock']+seed['duration']/86400
            scanned_start = scanned_end = start
            while True:
                # Read only the advancing ends, not every row in the growing
                # conversation. MAX(duration) is a single indexed lookup; it
                # bounds the earlier start window without losing long clips.
                # Each rows() call holds the DB lock briefly, not this loop.
                rows = []
                upper = end+60/86400+1e-9
                # Revisit the strip between the old and new left boundary:
                # a newly reached long clip can contain a short clip whose end
                # failed the previous overlap test. Each newly exposed strip
                # is revisited once, rather than the whole conversation.
                for low, high in ((max(day_start, start-(max_duration+60)/86400-1e-9), scanned_start),
                                  (scanned_end, upper)):
                    rows.extend(self.rows("""SELECT r.*,c.name AS camera_name,
                        julianday(r.started_at) AS clock,
                        (SELECT COUNT(*) FROM utterances u WHERE u.recording_id=r.id) AS utterance_count
                        FROM recordings r INDEXED BY recordings_start_time JOIN cameras c ON c.id=r.camera_id
                        WHERE julianday(r.started_at)>=? AND julianday(r.started_at)<=?
                        AND julianday(r.started_at)<?
                        AND julianday(r.started_at)+r.duration/86400.0>=?
                        AND r.state<>'not_speech'
                        AND EXISTS(SELECT 1 FROM utterances u WHERE u.recording_id=r.id AND length(trim(u.text, ' ' || char(9) || char(10) || char(13) || char(12288)))>0)
                        ORDER BY julianday(r.started_at) LIMIT 1001""", (low, high, day_end, start-60/86400-1e-9)))
                if len(set(found).union(row['id'] for row in rows))>maximum:
                    truncated = True
                    break
                for row in rows:
                    found[row['id']] = row
                if not rows:
                    break
                next_start = min(start, min(row['clock'] for row in rows))
                next_end = max(end, max(row['clock']+row['duration']/86400 for row in rows))
                if next_start == start and next_end == end:
                    break
                start, end, scanned_start, scanned_end = next_start, next_end, start, upper
        result = sorted(found.values(), key=lambda row: row['started_at'])
        return {'items': [self.public_recording(row) for row in result], 'total': len(result)+(1 if truncated else 0), 'limit': maximum, 'offset': 0}

    def activity(self, params):
        today = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).date()
        def day(value):
            if not isinstance(value, str):
                raise ValueError("日期格式无效")
            parsed = dt.date.fromisoformat(value)
            if parsed.isoformat() != value:
                raise ValueError("日期格式无效")
            return parsed
        last = day(params.get("date_to") or today.isoformat())
        first = day(params["date_from"]) if params.get("date_from") else last - dt.timedelta(days=89)
        span = (last-first).days
        if span < 0 or span >= 366:
            raise ValueError("日期范围需为一到366天")
        # SQLite first resolves the source timezone, then adds the utterance
        # offset and the Beijing clock. A chunk crossing midnight contributes
        # each sentence to its real local start date, not the chunk's date.
        expression = "date(r.started_at, printf('%+.6f seconds',u.start_seconds), '+8 hours')"
        rows = self.rows("SELECT " + expression + " AS day,COUNT(*) AS n FROM utterances u JOIN recordings r ON r.id=u.recording_id WHERE r.state<>'not_speech' AND length(trim(u.text, ' ' || char(9) || char(10) || char(13) || char(12288)))>0 AND " + expression + " BETWEEN ? AND ? GROUP BY " + expression,
                         (first.isoformat(), last.isoformat()))
        counts = {row["day"]: row["n"] for row in rows}
        return {"items": [{"date": (first+dt.timedelta(days=offset)).isoformat(), "count": counts.get((first+dt.timedelta(days=offset)).isoformat(), 0)} for offset in range(span+1)]}

    def correct(self, utterance_id, changes):
        if isinstance(changes.get("expectedVersion"), bool) or not isinstance(changes.get("expectedVersion"), int):
            raise ValueError("需要 expectedVersion")
        actor = changes.get("actorUserId")
        if actor is not None and (not isinstance(actor, str) or not 1 <= len(actor) <= 256):
            raise ValueError("修订者标识无效")
        if not any(key in changes for key in ("text", "person", "personId")):
            raise ValueError("需要 text、person 或 personId")
        for key, maximum in (("text", 20000), ("person", 100)):
            if key in changes and (not isinstance(changes[key], str) or len(changes[key]) > maximum):
                raise ValueError("修正内容无效")
        if "person" in changes and not changes["person"].strip():
            raise ValueError("人物名称不能为空")
        person_id = changes.get("personId")
        if person_id is not None and (not isinstance(person_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", person_id)):
            raise ValueError("人物标识无效")
        with self.tx() as db:
            before = db.execute("SELECT * FROM utterances WHERE id=?", (utterance_id,)).fetchone()
            if not before:
                raise KeyError(utterance_id)
            before = dict(before)
            if before["version"] != changes["expectedVersion"]:
                raise Conflict("内容已变更，请刷新后再修改")
            identity_changed = "person" in changes or "personId" in changes
            person = changes.get("person", "未知" if "personId" in changes else before["person"])
            if person_id is not None:
                table = db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='speaker_profiles'").fetchone()
                profile = db.execute("SELECT id,name FROM speaker_profiles WHERE id=?", (person_id,)).fetchone() if table else None
                if profile is None:
                    raise KeyError(person_id)
                person = profile["name"]
            db.execute("UPDATE utterances SET text=?,person=?,version=version+1,identity_source=?,person_id=?,match_score=? WHERE id=?",
                       (changes.get("text", before["text"]), person,
                        "manual" if identity_changed else before["identity_source"],
                        person_id if identity_changed else before["person_id"],
                        None if identity_changed else before["match_score"], utterance_id))
            after = dict(db.execute("SELECT * FROM utterances WHERE id=?", (utterance_id,)).fetchone())
            db.execute("INSERT INTO corrections(id,utterance_id,version,before_json,after_json,created_at,actor_user_id) VALUES (?,?,?,?,?,?,?)", (str(uuid.uuid4()), utterance_id, after["version"], json.dumps(before, ensure_ascii=False), json.dumps(after, ensure_ascii=False), utc_now(), actor))
            return self.public_utterance(after)

    def prepare_submission(self, recording_id, provider, direct_upload=False):
        with self.tx() as db:
            row = db.execute("SELECT state,asr_provider FROM recordings WHERE id=?", (recording_id,)).fetchone()
            if not row or row["state"] != "saved" or row["asr_provider"] not in (None, provider):
                return False
            db.execute("UPDATE recordings SET asr_provider=?,state=? WHERE id=?", (provider, row["state"] if direct_upload else "uploading", recording_id))
            return True

    def reserve_submission(self, recording_id, provider="paraformer"):
        with self.tx() as db:
            row = db.execute("SELECT * FROM recordings WHERE id=?", (recording_id,)).fetchone()
            if not row or row["state"] not in ("saved", "uploading") or row["asr_provider"] not in (None, provider):
                return None
            attempt = row["attempt"] + 1
            db.execute("INSERT INTO attempts(recording_id,attempt,day,reserved_seconds,state,created_at,provider) VALUES (?,?,?,?,'submitting',?,?)", (recording_id, attempt, self.day(), row["duration"], utc_now(), provider))
            db.execute("UPDATE recordings SET state='submitting',attempt=?,asr_provider=?,error=NULL WHERE id=?", (attempt, provider, recording_id))
            return attempt

    def set_state(self, recording_id, state, error=None, task_id=None, next_poll=0):
        with self.tx() as db:
            db.execute("UPDATE recordings SET state=?,error=?,task_id=COALESCE(?,task_id),next_poll=? WHERE id=?", (state, error, task_id, next_poll, recording_id))
            if state in ("submitted", "submission_unknown", "result_unknown", "failed", "completed"):
                db.execute("UPDATE attempts SET state=?,task_id=COALESCE(?,task_id) WHERE recording_id=? AND attempt=(SELECT attempt FROM recordings WHERE id=?)", (state, task_id, recording_id, recording_id))
            if state in ("failed", "upload_failed") and db.execute("SELECT asr_provider FROM recordings WHERE id=?", (recording_id,)).fetchone()[0] != "tencent":
                db.execute("INSERT OR IGNORE INTO cleanup_queue(recording_id) VALUES (?)", (recording_id,))

    def enqueue_cleanup(self, recording_id):
        with self.tx() as db:
            if db.execute("SELECT asr_provider FROM recordings WHERE id=?", (recording_id,)).fetchone()[0] != "tencent":
                db.execute("INSERT OR IGNORE INTO cleanup_queue(recording_id) VALUES (?)", (recording_id,))

    def retry(self, recording_id):
        with self.tx() as db:
            row = db.execute("SELECT state FROM recordings WHERE id=?", (recording_id,)).fetchone()
            if not row:
                raise KeyError(recording_id)
            if row["state"] not in ("failed", "upload_failed"):
                raise Conflict("仅明确失败的任务可重试；提交或结果不明须先核查")
            db.execute("UPDATE recordings SET state='saved',task_id=NULL,error=NULL,next_poll=0 WHERE id=?", (recording_id,))
        return {"id": recording_id, "state": "saved"}

    def save_result(self, recording_id, result, usage=None):
        recording = self.recording(recording_id)
        if not recording:
            raise KeyError(recording_id)
        with self.tx() as db:
            if db.execute("SELECT state FROM recordings WHERE id=?", (recording_id,)).fetchone()[0] == "completed":
                return
            for transcript in result.get("transcripts", []):
                for number, sentence in enumerate(transcript.get("sentences", [])):
                    begin = max(0, float(sentence.get("begin_time", 0)) / 1000)
                    end = min(recording["duration"], float(sentence.get("end_time", 0)) / 1000)
                    if end < begin:
                        continue
                    text = str(sentence.get("text", ""))
                    utterance_id = str(uuid.uuid5(uuid.NAMESPACE_URL, recording_id + ":" + str(transcript.get("channel_id", 0)) + ":" + str(number)))
                    db.execute("INSERT OR IGNORE INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text,speaker_local_id) VALUES (?,?,?,?,?,?,?)", (utterance_id, recording_id, begin, end, text, text, str(sentence["speaker_id"]) if "speaker_id" in sentence else None))
            db.execute("UPDATE recordings SET state='completed',error=NULL WHERE id=?", (recording_id,))
            db.execute("UPDATE attempts SET state='completed',actual_seconds=? WHERE recording_id=? AND attempt=?", (usage, recording_id, recording["attempt"]))
            if recording["asr_provider"] != "tencent":
                db.execute("INSERT OR IGNORE INTO cleanup_queue(recording_id) VALUES (?)", (recording_id,))

    def close(self):
        with self.lock:
            self.db.close()
