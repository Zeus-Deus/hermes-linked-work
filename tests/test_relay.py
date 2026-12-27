import tempfile
import unittest
from contextlib import asynccontextmanager
from pathlib import Path

import coordinator as lw


class RelayTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.path = Path(root.name)
        self.request = dict(batch='one', parent_install='here', jobs=[
            dict(install='there', profile='tester', title='Build', task='Run tests')])
        self.calls = []
        calls = self.calls

        class Parent:
            async def rpc(self, method, **params):
                calls.append((method,params))
                if method=='session.resume':
                    return {'session_id':'local-parent','stored_session_id':'local-parent'}
                if method=='prompt.submit':
                    return {'admission_id':'accepted'}
                raise AssertionError(method)

        @asynccontextmanager
        async def connect(peer):
            self.assertIsNone(peer, 'the coordinator must not dial the Desktop worker')
            yield Parent()

        self.runner = lw.Coordinator(self.path, 'here', [], connect)
        self.assertTrue(hasattr(self.runner,'relay'), 'no Desktop relay protocol')
        self.parent = 'local-parent'
        self.key, = self.runner.db.reserve(self.parent,self.request,relay=True)

    async def test_result_wakes_parent_then_followup_stays_in_relay(self):
        self.assertEqual(self.runner.db.due(),[])
        event = dict(key=self.key, turn=1, stored='local-worker', admission='worker-request')
        self.assertEqual(self.runner.relay(self.parent,event)['state'],'running')
        answer = dict(event,outcome='completed',reply='Tests passed')
        self.runner.relay(self.parent,answer)
        self.assertEqual(self.runner.db.due(),[self.key])
        await self.runner.step(self.key)
        self.assertIn('Tests passed',self.calls[-1][1]['text'])
        with self.assertRaises(ValueError):
            self.runner.relay(self.parent,answer)
        self.runner.manage(self.parent,'one',1,'follow_up','Run lint')
        self.assertEqual(self.runner.db.due(),[])
        self.assertEqual(self.runner.relay(self.parent,dict(key=self.key))['task'],'Run lint')
        with self.assertRaises(ValueError):
            self.runner.relay(self.parent,dict(event,turn=2,stored='wrong'))
        self.runner.relay(self.parent,dict(event,turn=2,admission='another'))
        self.runner.manage(self.parent,'one',1,'stop')
        self.assertEqual(self.runner.db.due(),[])
        self.assertEqual(self.runner.relay(self.parent,dict(key=self.key))['state'],'stopping')

    async def test_reject_other_sessions_cross_mode_and_stale_answers(self):
        with self.assertRaises(ValueError):
            self.runner.db.reserve(self.parent,self.request)
        with self.assertRaises(ValueError):
            self.runner.relay('local-unrelated',dict(key=self.key))
        event = dict(key=self.key,turn=1,stored='local-worker',admission='job')
        self.runner.relay(self.parent,event)
        for bad in [dict(turn=2),dict(admission='other'),dict(stored='wrong'),dict(ssh='host')]:
            with self.assertRaises(ValueError):
                self.runner.relay(self.parent,{**event,'outcome':'completed','reply':'No',**bad})
        self.assertEqual(self.runner.db.due(),[])
