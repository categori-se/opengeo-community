import importlib.util,json,sys,types,unittest
from pathlib import Path
from unittest.mock import patch,MagicMock

SPEC=importlib.util.spec_from_file_location('gate',Path(__file__).with_name('handler.py'))
gate=importlib.util.module_from_spec(SPEC)
# These control tests replace aws() at the boundary. Keep them runnable in the
# API's locked environment, which intentionally does not install the Lambda SDK.
# An accidental real SDK call must fail instead of discovering credentials.
sdk=types.SimpleNamespace(client=MagicMock(side_effect=AssertionError('AWS SDK calls are forbidden in gate unit tests')))
sdk_error=type('OfflineClientError',(Exception,),{})
with patch.dict(sys.modules,{'boto3':sdk,'botocore':types.ModuleType('botocore'),
        'botocore.config':types.SimpleNamespace(Config=lambda **options:options),
        'botocore.exceptions':types.SimpleNamespace(ClientError=sdk_error)}):
    SPEC.loader.exec_module(gate)

class GateTests(unittest.TestCase):
    def setUp(self):
        self.config={'armed':True,'queue_url':'https://sqs.us-east-1.amazonaws.com/123/q','commands':{'job.v1':'job_id'}}
        self.body=json.dumps({'schema':'job.v1','job_id':'2ed990ec-cf65-47bf-8511-d2646942e70d'})

    def test_establishes_recovery_before_enqueue(self):
        order=[];sqs=MagicMock();sqs.send_message.side_effect=lambda **kw:order.append('enqueue')
        with patch.object(gate,'schedule_check',side_effect=lambda *a,**k:order.append('schedule')),patch.object(gate,'set_enabled',side_effect=lambda *a:order.append('enable')),patch.object(gate,'aws',return_value=sqs):
            result=gate.handle({'schema':'opengeo.event-gate.command.v1','body':self.body},self.config)
        self.assertEqual(order,['schedule','enable','enqueue']);self.assertTrue(result['accepted'])
        self.assertEqual(sqs.send_message.call_args.kwargs['MessageBody'],self.body)

    def test_invalid_job_never_wakes_or_enqueues(self):
        with patch.object(gate,'aws') as aws,patch.object(gate,'schedule_check') as schedule:
            for value in ['{}',json.dumps({'schema':'job.v1','job_id':'invalid'}),json.dumps({'schema':'job.v1','job_id':'2ed990ec-cf65-47bf-8511-d2646942e70d','url':'https://evil'})]:
                with self.assertRaises((ValueError,TypeError,KeyError)):gate.handle({'schema':'opengeo.event-gate.command.v1','body':value},self.config)
            schedule.assert_not_called();aws.assert_not_called()

    def test_busy_or_delayed_jobs_keep_consumer_enabled(self):
        with patch.object(gate,'pending',return_value=True),patch.object(gate,'schedule_check') as schedule,patch.object(gate,'set_enabled') as enable:
            gate.handle({'schema':'opengeo.event-gate.check.v1','confirm':True},self.config)
            enable.assert_called_once_with(self.config,True);schedule.assert_called_once()

    def test_first_empty_observation_does_not_disable(self):
        with patch.object(gate,'pending',return_value=False),patch.object(gate,'schedule_check') as schedule,patch.object(gate,'set_enabled') as enable:
            gate.handle({'schema':'opengeo.event-gate.check.v1'},self.config)
            enable.assert_not_called();self.assertTrue(schedule.call_args.kwargs['confirm'])

    def test_unarmed_gate_never_sleeps_old_producers(self):
        with patch.object(gate,'set_enabled') as enable,patch.object(gate,'pending') as pending:
            result=gate.handle({'schema':'opengeo.event-gate.check.v1','confirm':True},{**self.config,'armed':False})
            self.assertFalse(result['armed']);enable.assert_not_called();pending.assert_not_called()

    def test_arrival_during_sleep_transition_wakes_consumer(self):
        with patch.object(gate,'pending',side_effect=[False,True]),patch.object(gate,'schedule_check'),patch.object(gate,'set_enabled') as enable:
            gate.handle({'schema':'opengeo.event-gate.check.v1','confirm':True},self.config)
            self.assertEqual([c.args[1] for c in enable.call_args_list],[False,True])

    def test_final_empty_check_removes_all_future_timers(self):
        with patch.object(gate,'pending',return_value=False),patch.object(gate,'schedule_check') as schedule,patch.object(gate,'set_enabled') as enable,patch.object(gate,'cancel_checks') as cancel:
            gate.handle({'schema':'opengeo.event-gate.check.v1','verify':True},self.config)
            enable.assert_called_once_with(self.config,False);cancel.assert_called_once_with(self.config);schedule.assert_not_called()

if __name__=='__main__':unittest.main()
