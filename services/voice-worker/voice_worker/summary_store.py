"""NAS-owned daily summaries; compare-and-swap prevents two daemon jobs winning."""
import datetime as dt
import json
import re
import hashlib

from .store import Conflict, utc_now

class SummaryStore:
    def __init__(self, store):
        self.store = store
        with store.tx() as db:
            db.execute("CREATE TABLE IF NOT EXISTS daily_summaries (day TEXT NOT NULL, camera_id TEXT NOT NULL, version INTEGER NOT NULL, document TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(day,camera_id))")

    def scope(self, day, camera_id=None):
        if not isinstance(day, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
            raise ValueError("invalid summary date")
        if dt.date.fromisoformat(day).isoformat() != day:
            raise ValueError("invalid summary date")
        if camera_id is not None and (not isinstance(camera_id, str) or not self.store.one("SELECT id FROM cameras WHERE id=?", (camera_id,))):
            raise KeyError("camera")
        return day, camera_id or ""

    def get(self, day, camera_id=None):
        day, camera = self.scope(day, camera_id)
        row = self.store.one("SELECT * FROM daily_summaries WHERE day=? AND camera_id=?", (day, camera))
        if not row:
            raise KeyError("summary")
        return {**json.loads(row["document"]), "date": day, "cameraId": camera or None, "version": row["version"], "updatedAt": row["updated_at"]}

    def snapshot(self, day, camera_id=None):
        day, camera = self.scope(day, camera_id)
        start = dt.datetime.combine(dt.date.fromisoformat(day), dt.time(), self.store.timezone)
        end = start + dt.timedelta(days=1)
        sources, recordings, completed = [], 0, 0
        # One SQLite lock gives a consistent revision across corrections and
        # speaker assignments. A recording crossing midnight contributes only
        # the utterances whose actual start falls on this local calendar day.
        with self.store.lock:
            rows = self.store.rows("SELECT r.*,c.name AS camera_name FROM recordings r JOIN cameras c ON c.id=r.camera_id WHERE r.started_at<? AND r.started_at>=?" + (" AND r.camera_id=?" if camera else "") + " ORDER BY r.started_at,r.id", (end.astimezone(dt.timezone.utc).isoformat(timespec="milliseconds"), (start-dt.timedelta(hours=6)).astimezone(dt.timezone.utc).isoformat(timespec="milliseconds")) + ((camera,) if camera else ()))
            for row in rows:
                # A local detector conclusively rejected this raw archive. It
                # is retained for diagnostics, not a conversation awaiting ASR.
                if row["state"] == "not_speech":
                    continue
                begun = dt.datetime.fromisoformat(row["started_at"])
                if begun + dt.timedelta(seconds=row["duration"]) <= start:
                    continue
                recordings += 1
                completed += row["state"] == "completed"
                for utterance in self.store.utterances(row["id"]):
                    absolute = begun + dt.timedelta(seconds=utterance["startSeconds"])
                    if not start <= absolute < end or not utterance["text"].strip():
                        continue
                    sources.append({"id": utterance["id"], "recordingId": row["id"],
                                    "utteranceId": utterance["id"], "version": utterance["version"],
                                    "cameraId": row["camera_id"], "cameraName": row["camera_name"],
                                    "absoluteStartAt": absolute.isoformat(timespec="milliseconds"),
                                    "startSeconds": utterance["startSeconds"], "endSeconds": utterance["endSeconds"],
                                    "text": utterance["text"], "person": utterance["person"],
                                    "identitySource": utterance.get("identitySource", "unknown"),
                                    "matchScore": utterance.get("matchScore"),
                                    "displayText": utterance.get("displayText", utterance["text"]),
                                    "textSource": utterance.get("textSource", "asr"),
                                    "review": utterance.get("review")})
        sources.sort(key=lambda item: (item["absoluteStartAt"], item["id"]))
        fingerprint = hashlib.sha256()
        # Keep every source without allocating another full-day encoded copy
        # just to calculate its canonical revision fingerprint.
        encoder = json.JSONEncoder(ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
        for chunk in encoder.iterencode(sources):
            fingerprint.update(chunk.encode("utf-8"))
        from .review_store import ReviewStore
        reviews = ReviewStore(self.store)
        recording_ids = sorted({source["recordingId"] for source in sources})
        source_ids = {source["id"] for source in sources}
        review_topics, seen_topics = [], set()
        # SQL parameter limits apply per query, not to a day's archive. A topic
        # spanning multiple query batches is still returned only once.
        for offset in range(0, len(recording_ids), 500):
            for topic in reviews.topics(recording_ids[offset:offset+500]):
                key = json.dumps(topic, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                if key not in seen_topics and all(ident in source_ids for ident in topic["sourceIds"]):
                    review_topics.append(topic)
                    seen_topics.add(key)
        snapshot = {"date": day, "cameraId": camera or None, "sources": sources, "reviewTopics": review_topics,
                    "inputFingerprint": fingerprint.hexdigest(),
                    "coverage": {"recordings": recordings, "completedRecordings": completed,
                                 "pendingRecordings": recordings-completed, "utterances": len(sources)}}
        return snapshot

    def put(self, day, camera_id, body):
        day, camera = self.scope(day, camera_id)
        expected, document = body.get("expectedVersion"), body.get("document")
        if isinstance(expected, bool) or not isinstance(expected, int) or expected < 0 or not isinstance(document, dict):
            raise ValueError("invalid summary update")
        if document.get("status") not in ("empty", "queued", "running", "ready", "stale", "failed"):
            raise ValueError("invalid summary state")
        encoded = json.dumps(document, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        with self.store.tx() as db:
            row = db.execute("SELECT version FROM daily_summaries WHERE day=? AND camera_id=?", (day, camera)).fetchone()
            current = row["version"] if row else 0
            if current != expected:
                raise Conflict("摘要已更新，请刷新")
            db.execute("INSERT INTO daily_summaries(day,camera_id,version,document,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(day,camera_id) DO UPDATE SET version=excluded.version,document=excluded.document,updated_at=excluded.updated_at", (day, camera, current + 1, encoded, utc_now()))
        return self.get(day, camera_id)
