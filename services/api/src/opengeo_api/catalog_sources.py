"""Read-only Catalog organization from recorded, credential-free source addresses."""
import re
from typing import Any
from urllib.parse import urlsplit

# Shared SQL expression for resource rows, source facets and filtering. A source
# address never carries credentials, query tokens, storage objects or local hosts.
CATALOG_URL_SQL = """CASE WHEN source.access_mode::text='direct_browser'
 AND source.credential_mode::text='none'
 AND revision.source_url ~ '^https://[A-Za-z0-9.-]+[.][A-Za-z]{2,}/[A-Za-z0-9_./~{}:-]*$'
 AND revision.source_url !~* '(^https://(storage[.]opengeo[.]tools|[^/]*[.](localhost|local|internal))/|/([.][.]?)(/|$))'
 AND (caller_project_membership.role IS NOT NULL OR EXISTS (
   SELECT 1 FROM app.organization_memberships source_member
   WHERE source_member.organization_id=dataset.organization_id
     AND source_member.user_id=app.current_user_id() AND source_member.role='admin'))
 THEN revision.source_url ELSE NULL END"""

PROVIDERS = {
    'kspservices.big.go.id': 'BIG / KSP One Map',
    'geoservices.big.go.id': 'BIG / Ina-Geoportal',
    'geoportal.big.go.id': 'BIG / Ina-Geoportal',
    'sigap.kehutanan.go.id': 'Ministry of Forestry / SIGAP',
    'gis.massgis.state.ma.us': 'MassGIS',
    'copernicus-dem-30m.s3.eu-central-1.amazonaws.com': 'Copernicus DEM',
}
THEMES = {
    'BATAS_WILAYAH': 'Territorial and administrative boundaries',
    'KAWASAN_KHUSUS_DAN_TRANSMIGRASI': 'Special areas and transmigration',
    'KEHUTANAN': 'Forestry', 'PERENCANAAN_RUANG': 'Spatial planning',
    'PERIZINAN_DAN_PERTANAHAN': 'Permits and land affairs',
    'SARANA_PRASARANA': 'Infrastructure and facilities',
    'SUMBER_DAYA_ALAM_DAN_LINGKUNGAN': 'Natural resources and environment',
}

def source_reference(url: Any, source_type: str) -> dict[str, Any] | None:
    if not isinstance(url, str) or len(url)>2048:
        return None
    try:
        parsed=urlsplit(url)
        port=parsed.port
    except ValueError:
        return None
    if (parsed.scheme!='https' or not parsed.hostname or parsed.query or parsed.fragment
        or parsed.username or parsed.password or port or '%' in url
        or not re.fullmatch(r'/[A-Za-z0-9_./~{}:-]*',parsed.path)
        or any(p in ('.','..') for p in parsed.path.split('/'))
        or parsed.hostname=='storage.opengeo.tools'
        or re.search(r'\.(localhost|local|internal)$',parsed.hostname)):
        return None
    origin='https://'+parsed.hostname
    match=re.fullmatch(r'(.*/(MapServer|FeatureServer|ImageServer))(?:/([0-9]+))?/?',parsed.path)
    provider=PROVIDERS.get(parsed.hostname,parsed.hostname)
    if match:
        service=origin+match[1]
        raw=match[1].rstrip('/').split('/')[-2]
        label=THEMES.get(raw,raw.replace('_',' '))
        kind=match[2]
    elif source_type=='wfs':
        service=url.rstrip('/');label=parsed.path.rstrip('/').split('/')[-1] or 'WFS';kind='WFS'
    else:
        # File/tile distributions share their recorded endpoint's origin; that
        # grouping is a browsing aid, not an assertion of common ownership.
        service=origin
        label='Copernicus GLO-30 Public' if parsed.hostname in PROVIDERS and source_type=='cog' else 'Files and map services'
        kind=source_type
    return {'key':service,'provider_key':origin,'provider':provider,'label':label,
            'url':service,'layer_url':url,'kind':kind}


def source_groups(rows: list[tuple[Any,...]]) -> list[dict[str,Any]]:
    groups:dict[str,dict[str,Any]]={}
    for workspace,url,kind,count,modified in rows:
        source=source_reference(url,str(kind))
        key=source['key'] if source else 'workspace:'+str(workspace)
        row=groups.setdefault(key,{'key':key,'source':source,'workspace_id':None if source else str(workspace),'count':0,'updated_at':modified})
        row['count']+=count
        if modified>row['updated_at']:row['updated_at']=modified
    return sorted(groups.values(),key=lambda r:((r['source'] or {}).get('provider','~'),(r['source'] or {}).get('label',r['key'])))
