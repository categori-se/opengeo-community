"""Wake SQS consumers on demand and stop polling after the queue drains.

There is no recurring schedule. One-shot checks exist only during a job burst.
Commands and work stay in durable AWS queues; no payloads or tokens are logged.
"""
import datetime as dt
import json
import os
import re
import uuid

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

SDK=Config(connect_timeout=3,read_timeout=10,retries={'mode':'standard','max_attempts':3})
def aws(service):return boto3.client(service,config=SDK)

def schedule_check(config, *, confirm=False, verify=False, seconds=300):
    scheduler=aws('scheduler');prefix=config['schedule_prefix']+'-'
    now=dt.datetime.now(dt.timezone.utc)
    # A wake burst shares its pending check. Unique names avoid racing Scheduler's
    # deletion of an already-fired one-shot schedule with an update of that name.
    for item in scheduler.list_schedules(GroupName=config['schedule_group'],NamePrefix=prefix,MaxResults=100).get('Schedules',[]):
        try:existing=scheduler.get_schedule(GroupName=config['schedule_group'],Name=item['Name'])
        except ClientError as error:
            if error.response['Error']['Code']=='ResourceNotFoundException':continue
            raise
        expression=existing['ScheduleExpression']
        when=dt.datetime.fromisoformat(expression[3:-1]).replace(tzinfo=dt.timezone.utc)
        payload=json.loads(existing['Target']['Input'])
        if when>now+dt.timedelta(seconds=15) and (not confirm or payload.get('confirm')) and (not verify or payload.get('verify')):
            return
    when=(now+dt.timedelta(seconds=seconds)).strftime('%Y-%m-%dT%H:%M:%S')
    scheduler.create_schedule(Name=prefix+uuid.uuid4().hex[:16],GroupName=config['schedule_group'],
        ScheduleExpression='at('+when+')',ScheduleExpressionTimezone='UTC',
        FlexibleTimeWindow={'Mode':'OFF'},ActionAfterCompletion='DELETE',
        Target={'Arn':config['function_arn'],'RoleArn':config['scheduler_role_arn'],
            'Input':json.dumps({'schema':'opengeo.event-gate.check.v1','confirm':confirm,'verify':verify}),
            'RetryPolicy':{'MaximumEventAgeInSeconds':3600,'MaximumRetryAttempts':3},
            'DeadLetterConfig':{'Arn':config['failure_queue_arn']}})

def pending(config):
    a=aws('sqs').get_queue_attributes(QueueUrl=config['queue_url'],AttributeNames=[
        'ApproximateNumberOfMessages','ApproximateNumberOfMessagesNotVisible','ApproximateNumberOfMessagesDelayed'])['Attributes']
    return any(int(a.get(k,'0'))>0 for k in [
        'ApproximateNumberOfMessages','ApproximateNumberOfMessagesNotVisible','ApproximateNumberOfMessagesDelayed'])

def cancel_checks(config):
    scheduler=aws('scheduler')
    for item in scheduler.list_schedules(GroupName=config['schedule_group'],NamePrefix=config['schedule_prefix']+'-',MaxResults=100).get('Schedules',[]):
        try:scheduler.delete_schedule(GroupName=config['schedule_group'],Name=item['Name'])
        except ClientError as error:
            if error.response['Error']['Code']!='ResourceNotFoundException':raise

def set_enabled(config,enabled):
    lam=aws('lambda');mapping=lam.get_event_source_mapping(UUID=config['mapping_id'])
    if mapping['EventSourceArn']!=config['queue_arn'] or mapping['FunctionArn']!=config['worker_arn']:
        raise ValueError('mapping identity mismatch')
    state=mapping['State']
    if state==('Enabled' if enabled else 'Disabled'):return
    if state==('Enabling' if enabled else 'Disabling'):return
    if state not in ['Enabled','Disabled']:raise RuntimeError('mapping transition pending')
    lam.update_event_source_mapping(UUID=config['mapping_id'],Enabled=enabled)

def command_body(event,config):
    body=event.get('body')
    if not isinstance(body,str) or len(body.encode())>8192:raise ValueError('invalid command size')
    command=json.loads(body)
    if not isinstance(command,dict):raise ValueError('invalid command')
    schema_key='schema' if 'schema' in command else 'schema_version'
    schema=command.get(schema_key)
    id_key=config['commands'].get(schema)
    if not id_key or set(command)!={schema_key,id_key}:raise ValueError('invalid command shape')
    uuid.UUID(command[id_key])
    return body

def handle(event,config):
    if not isinstance(event,dict):raise ValueError('invalid event')
    schema=event.get('schema')
    if schema=='opengeo.event-gate.command.v1':
        body=command_body(event,config)
        # Establish durable follow-up BEFORE enqueueing a job. A crash after
        # SendMessage is therefore covered by a future check as well as retries.
        schedule_check(config)
        set_enabled(config,True)
        aws('sqs').send_message(QueueUrl=config['queue_url'],MessageBody=body)
        return {'accepted':True}
    if schema=='opengeo.event-gate.wake.v1':
        schedule_check(config)
        set_enabled(config,True)
        return {'wake':True}
    if schema!='opengeo.event-gate.check.v1':raise ValueError('unknown event')
    if not config.get('armed',False):
        return {'armed':False}
    if pending(config):
        schedule_check(config)
        set_enabled(config,True)
        return {'pending':True}
    if event.get('verify'):
        # Last delayed follow-up after disabling: then absolutely no idle timer.
        set_enabled(config,False)
        cancel_checks(config)
        return {'sleeping':True}
    if not event.get('confirm'):
        schedule_check(config,confirm=True,seconds=60)
        return {'confirming_empty':True}
    # Two empty observations reduce the risk of acting on approximate counts.
    # A final one-shot check catches a message appearing during this transition.
    schedule_check(config,verify=True,seconds=60)
    set_enabled(config,False)
    if pending(config):
        set_enabled(config,True)
        return {'pending':True}
    return {'sleeping':True}

def lambda_handler(event,context):
    del context
    return handle(event,json.loads(os.environ['OPEN_GEO_EVENT_GATE_CONFIG']))
