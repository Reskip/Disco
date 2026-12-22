"""Household-wide replay entrance, opened only after both accounts approve."""
import hashlib
import json
import re
import uuid

from .store import Conflict, utc_now


def identifier(value):
    if not isinstance(value,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}',value):
        raise ValueError('invalid consent identifier')
    return value


class ReviewAccessStore:
    def __init__(self,store):
        self.store=store
        with store.tx() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS review_access (
                  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, policy TEXT NOT NULL,
                  selection_hash TEXT NOT NULL, requested_by TEXT NOT NULL,
                  created_at TEXT NOT NULL, decisions TEXT NOT NULL, status TEXT NOT NULL,
                  scope TEXT NOT NULL DEFAULT 'recordings');
                CREATE INDEX IF NOT EXISTS review_access_scope
                  ON review_access(tenant_id,policy,selection_hash,status);
                CREATE TABLE IF NOT EXISTS review_access_recordings (
                  request_id TEXT NOT NULL REFERENCES review_access(id) ON DELETE CASCADE,
                  recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
                  PRIMARY KEY(request_id,recording_id));
            ''')
            if 'scope' not in {row[1] for row in db.execute('PRAGMA table_info(review_access)')}:
                db.execute("ALTER TABLE review_access ADD COLUMN scope TEXT NOT NULL DEFAULT 'recordings'")

    def context(self,body):
        tenant=identifier(body.get('tenantId'))
        actor=identifier(body.get('actorUserId'))
        required=body.get('requiredUserIds')
        if not isinstance(required,list) or len(required)!=2:
            raise PermissionError('consent policy unavailable')
        required=sorted(set(identifier(user) for user in required))
        if len(required)!=2:
            raise PermissionError('consent policy unavailable')
        policy=hashlib.sha256(json.dumps(required,separators=(',',':')).encode()).hexdigest()
        return tenant,actor,required,policy

    def public(self,row,actor,required):
        decisions=json.loads(row['decisions'])
        return {'id':row['id'],'scope':'entry','requestedBy':row['requested_by'],'createdAt':row['created_at'],
                'status':row['status'],'myDecision':decisions.get(actor),
                'decisions':[{'userId':user,'approved':decisions.get(user)} for user in required]}

    def check(self,body):
        tenant,actor,required,policy=self.context(body)
        if actor not in required:
            return {'approved':False}
        rows=self.store.rows("SELECT decisions FROM review_access WHERE tenant_id=? AND policy=? AND scope='entry' AND status='approved'",(tenant,policy))
        return {'approved':any(all(json.loads(row['decisions']).get(user) is True for user in required) for row in rows)}

    def request(self,body):
        tenant,actor,required,policy=self.context(body)
        with self.store.tx() as db:
            row=db.execute("SELECT * FROM review_access WHERE tenant_id=? AND policy=? AND scope='entry' AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1",(tenant,policy)).fetchone()
            if row is None:
                request_id=str(uuid.uuid4())
                # Creating an application never implies the requester's consent.
                db.execute('''INSERT INTO review_access(id,tenant_id,policy,selection_hash,requested_by,created_at,decisions,status,scope)
                    VALUES (?,?,?,?,?,?,?,?,?)''',(request_id,tenant,policy,'entry',actor,utc_now(),'{}','pending','entry'))
                row=db.execute('SELECT * FROM review_access WHERE id=?',(request_id,)).fetchone()
            return self.public(row,actor,required)

    def list(self,body):
        tenant,actor,required,policy=self.context(body)
        rows=self.store.rows("SELECT * FROM review_access WHERE tenant_id=? AND policy=? AND scope='entry' AND status IN ('pending','approved') ORDER BY created_at DESC",(tenant,policy))
        return {'items':[self.public(row,actor,required) for row in rows]}

    def decide(self,request_id,body):
        tenant,actor,required,policy=self.context(body)
        if actor not in required:
            raise PermissionError('not a consent participant')
        approved=body.get('approved')
        if type(approved) is not bool:
            raise ValueError('invalid consent decision')
        with self.store.tx() as db:
            row=db.execute("SELECT * FROM review_access WHERE id=? AND tenant_id=? AND policy=? AND scope='entry'",(identifier(request_id),tenant,policy)).fetchone()
            if not row:
                raise KeyError('request')
            if row['status'] in ('rejected','revoked'):
                raise Conflict('request closed')
            decisions=json.loads(row['decisions'])
            decisions[actor]=approved
            status=('revoked' if row['status']=='approved' else 'rejected') if not approved else (
                'approved' if all(decisions.get(user) is True for user in required) else 'pending')
            db.execute('UPDATE review_access SET decisions=?,status=? WHERE id=?',(json.dumps(decisions),status,request_id))
            return self.public(db.execute('SELECT * FROM review_access WHERE id=?',(request_id,)).fetchone(),actor,required)

    def require(self,body):
        if not self.check(body)['approved']:
            raise PermissionError('both participants must approve')

    def require_export(self,body):
        self.require(body)
