"""Substring candidate index, including one/two-character Chinese queries.

Posting lists contain the current corrected text only. SQL triggers keep every
writer (including maintenance scripts) consistent without a Python SQL function.
The final instr check preserves exact substring semantics for longer phrases.
"""

VERSION = "1"


def install(db):
    db.execute("CREATE TABLE IF NOT EXISTS utterance_terms (term TEXT NOT NULL, utterance_id TEXT NOT NULL REFERENCES utterances(id) ON DELETE CASCADE, PRIMARY KEY(term,utterance_id)) WITHOUT ROWID")
    db.execute("CREATE INDEX IF NOT EXISTS utterance_terms_owner ON utterance_terms(utterance_id)")
    insert = """
      INSERT OR IGNORE INTO utterance_terms(term,utterance_id)
      SELECT term,NEW.id FROM (
        WITH RECURSIVE positions(i) AS (
          SELECT 1 WHERE length(NEW.text)>0
          UNION ALL SELECT i+1 FROM positions WHERE i<length(NEW.text)
        )
        SELECT substr(NEW.text,i,1) AS term FROM positions
        UNION SELECT substr(NEW.text,i,2) FROM positions WHERE i<length(NEW.text)
      );
      INSERT OR IGNORE INTO utterance_terms(term,utterance_id)
      SELECT char(0),NEW.id WHERE instr(NEW.text,char(0))>0;
    """
    db.execute("CREATE TRIGGER IF NOT EXISTS utterance_terms_insert AFTER INSERT ON utterances BEGIN " + insert + " END")
    db.execute("CREATE TRIGGER IF NOT EXISTS utterance_terms_update AFTER UPDATE OF text,id ON utterances BEGIN DELETE FROM utterance_terms WHERE utterance_id=OLD.id; " + insert + " END")
    db.execute("CREATE TRIGGER IF NOT EXISTS utterance_terms_delete AFTER DELETE ON utterances BEGIN DELETE FROM utterance_terms WHERE utterance_id=OLD.id; END")
    version = db.execute("SELECT value FROM settings WHERE key='textIndexVersion'").fetchone()
    if not version or version[0] != VERSION:
        db.execute("DELETE FROM utterance_terms")
        for ident, text in db.execute("SELECT id,text FROM utterances"):
            # SQLite TEXT length stops at NUL. Keep a rare-row posting so the
            # final instr can still match the suffix without scanning the corpus.
            terms = set(text) | {text[i:i+2] for i in range(len(text)-1)}
            db.executemany("INSERT INTO utterance_terms(term,utterance_id) VALUES (?,?)", ((term, ident) for term in terms))
        db.execute("INSERT INTO settings(key,value) VALUES ('textIndexVersion',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (VERSION,))
    # Accepted review words are indexed separately; original ASR/person data is
    # never rewritten. The query validates the current source and job status.
    db.execute("CREATE TABLE IF NOT EXISTS review_terms (term TEXT NOT NULL, utterance_id TEXT NOT NULL REFERENCES review_outputs(utterance_id) ON DELETE CASCADE, PRIMARY KEY(term,utterance_id)) WITHOUT ROWID")
    db.execute("CREATE INDEX IF NOT EXISTS review_terms_owner ON review_terms(utterance_id)")
    review_insert = insert.replace('utterance_terms', 'review_terms').replace('NEW.text', 'NEW.corrected_text').replace('NEW.id', 'NEW.utterance_id')
    db.execute("CREATE TRIGGER IF NOT EXISTS review_terms_insert AFTER INSERT ON review_outputs BEGIN " + review_insert + " END")
    db.execute("CREATE TRIGGER IF NOT EXISTS review_terms_update AFTER UPDATE ON review_outputs BEGIN DELETE FROM review_terms WHERE utterance_id=OLD.utterance_id; " + review_insert + " END")
    db.execute("CREATE TRIGGER IF NOT EXISTS review_terms_delete AFTER DELETE ON review_outputs BEGIN DELETE FROM review_terms WHERE utterance_id=OLD.utterance_id; END")
    if not db.execute("SELECT 1 FROM settings WHERE key='reviewTextIndexVersion'").fetchone():
        for ident, text in db.execute("SELECT utterance_id,corrected_text FROM review_outputs"):
            terms = set(text) | {text[i:i+2] for i in range(len(text)-1)}
            db.executemany("INSERT OR IGNORE INTO review_terms(term,utterance_id) VALUES (?,?)", ((term, ident) for term in terms))
        db.execute("INSERT INTO settings(key,value) VALUES ('reviewTextIndexVersion','1')")


def recording_predicate(query):
    if not isinstance(query, str) or not 1 <= len(query) <= 500 or '\0' in query:
        raise ValueError("检索词需为 1 到 500 字")
    terms = sorted(set(query[i:i+2] for i in range(len(query)-1))) if len(query) > 1 else [query]
    placeholders = ','.join('?' for _ in terms)
    sql = """r.id IN (
      SELECT u.recording_id FROM utterances u
      WHERE u.id IN (
        SELECT utterance_id FROM utterance_terms WHERE term IN (""" + placeholders + """)
        GROUP BY utterance_id HAVING COUNT(*)=?
        UNION SELECT utterance_id FROM utterance_terms WHERE term=char(0)
      ) AND instr(u.text,?)>0
      UNION
      SELECT u.recording_id FROM utterances u
      JOIN review_outputs o ON o.utterance_id=u.id AND o.source_version=u.version AND o.source_text=u.text
      JOIN review_jobs j ON j.id=o.job_id AND j.status='ready'
      WHERE o.uncertain=0 AND o.text_manual=0
      AND NOT EXISTS(SELECT 1 FROM corrections c WHERE c.utterance_id=u.id
        AND json_valid(c.before_json) AND json_valid(c.after_json)
        AND json_extract(c.before_json,'$.text') IS NOT json_extract(c.after_json,'$.text'))
      AND o.utterance_id IN (
        SELECT utterance_id FROM review_terms WHERE term IN (""" + placeholders + """)
        GROUP BY utterance_id HAVING COUNT(*)=?
        UNION SELECT utterance_id FROM review_terms WHERE term=char(0)
      ) AND instr(o.corrected_text,?)>0
    )"""
    return sql, (terms + [len(terms), query]) * 2
