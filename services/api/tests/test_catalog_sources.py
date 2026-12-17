import asyncio
from datetime import UTC,datetime
from uuid import UUID
import pytest
from opengeo_api.catalog_sources import source_reference,source_groups
from opengeo_api.ingestion import CatalogFilters,Page,PostgresIngestionRepository
from opengeo_api.tenant_database import TenantContext

URL='https://kspservices.big.go.id/satupeta/rest/services/PUBLIK/KEHUTANAN/MapServer'

def test_source_identities_are_urls_not_access_workspace_or_layer_titles():
    a=source_reference(URL+'/4','arcgis');b=source_reference(URL+'/7','arcgis')
    assert a['key']==b['key']==URL
    assert a['provider']=='BIG / KSP One Map' and a['label']=='Forestry'
    assert source_reference(URL.replace('KEHUTANAN','OTHER')+'/4','arcgis')['key']!=a['key']
    for u in [URL+'?token=x',URL+'#secret','https://user:secret@example.org/MapServer','https://a.local/MapServer','https://x.org:bad/MapServer','https://storage.opengeo.tools/private.tif']:
        assert source_reference(u,'arcgis') is None
    now=datetime.now(UTC);rows=source_groups([(UUID(int=1),URL+'/4','arcgis',10,now),(UUID(int=1),URL+'/7','arcgis',20,now)])
    assert len(rows)==1 and rows[0]['count']==30

class Capture:
    async def run(self,context,operation):return await operation(self)
    async def fetch_one(self,*args):return ('member',)
    async def fetch_all(self,sql,parameters):
        self.sql=sql;self.parameters=parameters
        assert sql.count('%s')==len(parameters)
        return []

@pytest.mark.parametrize('folders',[False,True])
def test_matching_scope_source_predicate_and_global_order_share_the_authorized_query(folders):
    executor=Capture();repository=PostgresIngestionRepository(executor,None)
    context=TenantContext(UUID(int=1),UUID(int=2));filters=CatalogFilters(source_url=URL,format='arcgis',sort_by='name',sort_desc=False)
    if folders:asyncio.run(repository.catalog_source_groups(context,filters))
    else:asyncio.run(repository.search_datasets(context,Page(1,24),filters))
    sql=executor.sql
    assert 'DISTINCT ON (project_dataset.dataset_id)' in sql
    assert "source.credential_mode::text='none'" in sql
    assert 'caller_project_membership.role IS NOT NULL' in sql
    assert "strpos(source_revision.catalog_url, rtrim(%s, '/') || '/')=1" in sql
    assert executor.parameters.count(URL)==4
    if folders:assert 'GROUP BY project_dataset.project_id' in sql and 'LIMIT %s OFFSET %s' not in sql
    else:assert 'ORDER BY lower(dataset.name) ASC NULLS LAST, dataset.id LIMIT %s OFFSET %s' in sql
