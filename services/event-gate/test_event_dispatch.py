import datetime,importlib.util,json,os,sys,types,unittest
from pathlib import Path
from unittest.mock import MagicMock,patch
PATH=Path(__file__).parents[1]/'api/src/opengeo_api/event_dispatch.py'
spec=importlib.util.spec_from_file_location('event_dispatch',PATH);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
class DispatchError(RuntimeError):pass

class DispatchTests(unittest.TestCase):
    def setUp(self):
        self.queue='https://sqs.us-east-1.amazonaws.com/123456789012/jobs'
        self.target='arn:aws:lambda:us-east-1:123456789012:function:opengeo-production-source-event-gate'
        self.dispatch=types.SimpleNamespace(_url=self.queue,_region='us-east-1',_credentials=MagicMock(),_transport=MagicMock(),_now=lambda:datetime.datetime.now(datetime.timezone.utc),_timeout=5)
        self.dispatch._transport.call.return_value=(202,b'')
        self.sign=MagicMock(return_value={'signed':'headers'})
        self.modules={'opengeo_api.processing_dispatch':types.SimpleNamespace(ProcessingDispatchUnavailable=DispatchError),'opengeo_api.user_dataset_verification_runtime':types.SimpleNamespace(_signed_headers=self.sign)}

    def test_queue_visibility_and_unconfigured_queues_keep_existing_path(self):
        with patch.dict(os.environ,{'OPEN_GEO_EVENT_GATE_TARGETS':json.dumps({self.queue:self.target})}),patch.dict(sys.modules,self.modules):
            self.assertIsNone(module.dispatch_via_event_gate(self.dispatch,{'Action':'ChangeMessageVisibility'}))
            self.dispatch._url=self.queue+'-other'
            self.assertIsNone(module.dispatch_via_event_gate(self.dispatch,{'Action':'SendMessage'}))
        self.dispatch._transport.call.assert_not_called()

    def test_only_accepted_async_event_acknowledges_dispatch(self):
        body='{"schema":"job.v1","job_id":"id"}'
        with patch.dict(os.environ,{'OPEN_GEO_EVENT_GATE_TARGETS':json.dumps({self.queue:self.target})}),patch.dict(sys.modules,self.modules):
            result=module.dispatch_via_event_gate(self.dispatch,{'Action':'SendMessage','MessageBody':body})
            self.assertTrue(result.find('MessageId').text)
            sent=json.loads(self.dispatch._transport.call.call_args.args[2]);self.assertEqual(sent['body'],body)
            self.assertEqual(self.sign.call_args.kwargs['service'],'lambda')
            self.assertEqual(self.sign.call_args.kwargs['extra_headers']['x-amz-invocation-type'],'Event')
            self.dispatch._transport.call.return_value=(403,b'forbidden')
            with self.assertRaises(DispatchError):module.dispatch_via_event_gate(self.dispatch,{'Action':'SendMessage','MessageBody':body})

    def test_cross_account_target_never_receives_command(self):
        with patch.dict(os.environ,{'OPEN_GEO_EVENT_GATE_TARGETS':json.dumps({self.queue:self.target.replace('123456789012','999999999999')})}),patch.dict(sys.modules,self.modules):
            with self.assertRaises(DispatchError):module.dispatch_via_event_gate(self.dispatch,{'Action':'SendMessage','MessageBody':'{}'})
        self.dispatch._transport.call.assert_not_called()

if __name__=='__main__':unittest.main()
