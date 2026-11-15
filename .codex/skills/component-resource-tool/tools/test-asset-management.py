"""Exercise mutation endpoints with an isolated temporary store, never production assets."""
import tempfile, threading, json, urllib.request, urllib.error
from pathlib import Path
import server

with tempfile.TemporaryDirectory(prefix='asset-management-test-') as temp:
    base=Path(temp);server.STORE=base/'assets';server.PROJECTS=base/'projects'
    server.STORE.mkdir();server.PROJECTS.mkdir()
    key='a'*24;folder=server.STORE/key;folder.mkdir()
    (folder/'asset.json').write_text(json.dumps({'id':key,'name':'fixture','created':'2026-01-01'}))
    (folder/'fixture.png').write_bytes(b'fixture')
    http=server.ThreadingHTTPServer(('127.0.0.1',0),server.Handler)
    threading.Thread(target=http.serve_forever,daemon=True).start()
    def post(route,body):
        request=urllib.request.Request(f'http://127.0.0.1:{http.server_port}'+route,data=json.dumps(body).encode(),headers={'Content-Type':'application/json'})
        try:
            with urllib.request.urlopen(request) as response:return response.status,json.load(response)
        except urllib.error.HTTPError as e:return e.code,json.load(e)
    try:
        assert post('/api/asset-visibility',{'assetId':key,'hidden':True})[0]==200
        assert server.listing()[0]['hidden'] is True
        assert (folder/'fixture.png').read_bytes()==b'fixture'
        assert post('/api/asset-visibility',{'assetId':key,'hidden':False})[0]==200
        project=server.PROJECTS/('b'*32);(project/'versions').mkdir(parents=True)
        (project/'versions'/'0001.json').write_text(json.dumps({'name':'history fixture','items':[{'assetId':key}]}))
        code,data=post('/api/asset-delete',{'assetId':key});assert code==409 and data['references'] and folder.exists()
        (project/'versions'/'0001.json').write_text(json.dumps({'items':[]}))
        assert post('/api/asset-delete',{'assetId':'../escape'})[0]==400
        assert post('/api/asset-delete',{'assetId':key})[0]==200
        assert not folder.exists()
        assert post('/api/asset-delete',{'assetId':key})[0]==400
        print('PASS: hide, restore, bytes preserved, history protection, path validation, delete, repeat-delete')
    finally:http.shutdown();http.server_close()
