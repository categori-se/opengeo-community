"""Optional event-gated delivery for exact operator-configured SQS destinations."""
import hashlib
import json
import os
import re
from datetime import UTC
from urllib.parse import quote, urlsplit
from xml.etree import ElementTree

def dispatch_via_event_gate(dispatcher, fields):
    if fields.get('Action') != 'SendMessage':
        return None
    configured=os.environ.get('OPEN_GEO_EVENT_GATE_TARGETS')
    if not configured:
        return None
    from opengeo_api.processing_dispatch import ProcessingDispatchUnavailable
    from opengeo_api.user_dataset_verification_runtime import _signed_headers
    try:
        targets=json.loads(configured)
        if not isinstance(targets,dict):raise ValueError('invalid target map')
        target=targets.get(dispatcher._url)
        if target is None:return None
        match=re.fullmatch(r'arn:aws:lambda:([a-z0-9-]+):([0-9]{12}):function:(opengeo-[a-z0-9-]+-event-gate)',target)
        queue=urlsplit(dispatcher._url)
        account=queue.path.strip('/').split('/')[0]
        if not match or match[1]!=dispatcher._region or match[2]!=account:
            raise ValueError('event gate must match queue account/region')
        message=fields['MessageBody']
        if not isinstance(message,str) or len(message.encode())>8192:raise ValueError('command too large')
        body=json.dumps({'schema':'opengeo.event-gate.command.v1','body':message},separators=(',',':')).encode()
        host=f'lambda.{dispatcher._region}.amazonaws.com'
        # The validated ARN already pins account and region. Invoke by its safe
        # function name so the wire path and SigV4 canonical path are identical;
        # encoded ARN colons require an additional URI-encoding pass for signing.
        path='/2015-03-31/functions/'+quote(match[3],safe='-_.~')+'/invocations'
        headers=_signed_headers(method='POST',canonical_uri=path,canonical_query='',host=host,
            region=dispatcher._region,service='lambda',credentials=dispatcher._credentials.load(),
            body=body,now=dispatcher._now().astimezone(UTC),extra_headers={'content-type':'application/json','x-amz-invocation-type':'Event'})
        status,response=dispatcher._transport.call('https://'+host+path,headers,body,dispatcher._timeout)
        if status!=202 or len(response)>4096:raise ValueError('event not accepted')
    except Exception as error:
        raise ProcessingDispatchUnavailable('event-gated dispatch unavailable') from error
    # Dispatch callers need only an accepted identity, never an SQS receipt handle.
    root=ElementTree.Element('SendMessageResponse')
    ElementTree.SubElement(root,'MessageId').text=hashlib.sha256(message.encode()).hexdigest()
    return root
