import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace

from voice_worker.review_access import ReviewAccessStore
from voice_worker.server import make_server
from voice_worker.store import Conflict,Store


class ReviewAccessTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='disco-entry-consent-')
        self.store=Store(Path(self.temp.name),[{'id':'room','name':'客厅'}])
        self.access=ReviewAccessStore(self.store)
        self.context={'tenantId':'household','actorUserId':'alice','requiredUserIds':['alice','bob']}

    def tearDown(self):
        self.store.close();self.temp.cleanup()

    def body(self,actor='alice',**values):return {**self.context,'actorUserId':actor,**values}

    def grant(self):
        request=self.access.request(self.body())
        self.access.decide(request['id'],self.body(approved=True))
        return self.access.decide(request['id'],self.body('bob',approved=True))

    def test_one_shared_entrance_requires_both_explicit_decisions(self):
        self.assertFalse(self.access.check(self.body())['approved'])
        request=self.access.request(self.body())
        self.assertEqual(request['scope'],'entry')
        self.assertNotIn('recordingIds',request)
        self.assertTrue(all(item['approved'] is None for item in request['decisions']))
        self.assertEqual(request['id'],self.access.request(self.body('bob'))['id'])
        for _ in range(2):self.access.decide(request['id'],self.body(approved=True))
        self.assertFalse(self.access.check(self.body())['approved'])
        self.access.decide(request['id'],self.body('bob',approved=True))
        self.assertTrue(self.access.check(self.body())['approved'])
        self.assertTrue(self.access.check(self.body('bob'))['approved'])

    def test_entrance_permission_is_not_bound_to_recordings_dates_or_rooms(self):
        self.grant()
        reloaded=ReviewAccessStore(self.store)
        for selection in ({},{'recordingIds':['old','new']},{'utteranceId':'other-day'}):
            self.assertTrue(reloaded.check(self.body(**selection))['approved'])
        self.assertFalse(reloaded.check(self.body(tenantId='other'))['approved'])
        self.assertFalse(reloaded.check(self.body(requiredUserIds=['alice','new-bob']))['approved'])
        self.assertFalse(reloaded.check(self.body('stranger'))['approved'])
        self.assertEqual(reloaded.list(self.body(tenantId='other')),{'items':[]})

    def test_end_replay_closes_the_whole_entrance_and_requires_new_two_person_approval(self):
        request=self.grant()
        self.assertEqual(self.access.decide(request['id'],self.body(approved=False))['status'],'revoked')
        self.assertFalse(self.access.check(self.body())['approved'])
        self.assertFalse(self.access.check(self.body('bob'))['approved'])
        self.assertEqual(self.access.list(self.body()),{'items':[]})
        with self.assertRaises(Conflict):self.access.decide(request['id'],self.body('bob',approved=True))
        fresh=self.access.request(self.body())
        self.assertNotEqual(fresh['id'],request['id'])
        self.assertTrue(all(item['approved'] is None for item in fresh['decisions']))
        self.assertEqual(self.access.decide(fresh['id'],self.body('bob',approved=False))['status'],'rejected')

    def test_other_accounts_tenants_and_incomplete_configuration_cannot_approve(self):
        request=self.access.request(self.body())
        with self.assertRaises(PermissionError):self.access.decide(request['id'],self.body('stranger',approved=True))
        with self.assertRaises(KeyError):self.access.decide(request['id'],self.body(tenantId='other',approved=True))
        for required in ([],['alice'],['alice','alice'],['alice','bob','third']):
            with self.assertRaises(PermissionError):self.access.check(self.body(requiredUserIds=required))

    def test_legacy_recording_grants_never_open_the_entrance(self):
        tenant,actor,required,policy=self.access.context(self.body())
        with self.store.tx() as db:
            db.execute('''INSERT INTO review_access(id,tenant_id,policy,selection_hash,requested_by,created_at,decisions,status,scope)
                VALUES ('legacy',?,?,?,?,?,?,?,?)''',(tenant,policy,'old-recording',actor,'2026-11-01T00:00:00Z',json.dumps({'alice':True,'bob':True}),'approved','recordings'))
        self.assertFalse(self.access.check(self.body())['approved'])
        self.assertEqual(self.access.list(self.body()),{'items':[]})
        with self.assertRaises(KeyError):self.access.decide('legacy',self.body(approved=True))

    def test_existing_recording_scope_schema_migrates_without_opening_the_entrance(self):
        with tempfile.TemporaryDirectory(prefix='disco-entry-migration-') as folder:
            store=Store(Path(folder),[{'id':'room','name':'客厅'}])
            try:
                with store.tx() as db:
                    db.execute('''CREATE TABLE review_access(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,
                        policy TEXT NOT NULL,selection_hash TEXT NOT NULL,requested_by TEXT NOT NULL,
                        created_at TEXT NOT NULL,decisions TEXT NOT NULL,status TEXT NOT NULL)''')
                    _,_,_,policy=self.access.context(self.body())
                    db.execute("INSERT INTO review_access VALUES ('legacy','household',?,'old','alice','2026-11-01','{\"alice\":true,\"bob\":true}','approved')",(policy,))
                migrated=ReviewAccessStore(store)
                self.assertEqual(store.one("SELECT scope FROM review_access WHERE id='legacy'")['scope'],'recordings')
                self.assertFalse(migrated.check(self.body())['approved'])
                self.assertEqual(migrated.request(self.body())['scope'],'entry')
            finally:store.close()

    def test_export_uses_the_same_entrance_and_is_revoked_together(self):
        with self.assertRaises(PermissionError):self.access.require_export(self.body(filters={'q':'anything'}))
        request=self.grant()
        self.access.require_export(self.body(filters={'q':'anything'}))
        self.access.decide(request['id'],self.body('bob',approved=False))
        with self.assertRaises(PermissionError):self.access.require_export(self.body())

    def test_http_service_requires_a_device_token_and_two_account_approvals(self):
        server=make_server(SimpleNamespace(store=self.store,token='device-secret'),'127.0.0.1',0)
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        def post(path,body,token='device-secret'):
            request=urllib.request.Request(f'http://127.0.0.1:{server.server_port}{path}',data=json.dumps(body).encode(),
                headers={'Authorization':'Bearer '+token,'Content-Type':'application/json'})
            return urllib.request.urlopen(request,timeout=5)
        try:
            with self.assertRaises(urllib.error.HTTPError) as denied:post('/v1/review-access/check',self.body(),'wrong')
            self.assertEqual(denied.exception.code,401)
            with post('/v1/review-access/requests',self.body()) as response:request=json.load(response)
            with post(f"/v1/review-access/{request['id']}/decision",self.body(approved=True)) as response:response.read()
            with post('/v1/review-access/check',self.body()) as response:self.assertFalse(json.load(response)['approved'])
            with post(f"/v1/review-access/{request['id']}/decision",self.body('bob',approved=True)) as response:response.read()
            with post('/v1/review-access/check',self.body()) as response:self.assertTrue(json.load(response)['approved'])
            with post('/v1/review-access/export',self.body(filters={'format':'txt'})) as response:self.assertEqual(response.status,200)
        finally:
            server.shutdown();server.server_close();thread.join()


if __name__=='__main__':unittest.main()
