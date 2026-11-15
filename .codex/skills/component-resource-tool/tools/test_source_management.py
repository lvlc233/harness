import unittest, tempfile, json, hashlib, threading
from pathlib import Path
from unittest.mock import patch
import server, source_management
from package_intake import Intake

class SourceDeleteTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();root=Path(self.tmp.name).resolve()
        self.patches=[]
        for name,folder in [('ROOT',''),('STORE','素材'),('SOURCES','原图档案'),('PROJECTS','作品'),('TEMPLATES','模板')]:
            value=root/folder;value.mkdir(exist_ok=True);p=patch.object(server,name,value);p.start();self.patches.append(p)
        self.intake=Intake(root,threading.Lock(),server.inspect);self.delivery=self.intake.inbox/'test';self.delivery.mkdir()
        (self.delivery/'a.svg').write_text('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="50"/>')
        manifest=dict(format=1,id='delete-test',version=1,name='test',source=dict(file='a.svg'),components=[dict(id='shape',name='shape',file='a.svg',position=[0,0])])
        raw=json.dumps(manifest).encode();(self.delivery/'manifest.json').write_bytes(raw);(self.delivery/'READY').write_text(hashlib.sha256(raw).hexdigest())
        result=self.intake.accept(self.delivery);self.package=result['package'];self.asset=result['assets'][0];self.source=server.sources()[0]['id']
    def tearDown(self):
        for p in reversed(self.patches):p.stop()
        self.tmp.cleanup()
    def test_cascade_and_no_resurrection(self):
        path=server.STORE/self.asset/'asset.json';data=json.loads(path.read_text(encoding="utf-8"));data['hidden']=True;server.write_meta(path,data)
        self.assertEqual(source_management.preview(server,self.source)['components'],1)
        self.assertTrue(source_management.remove(server,self.source)['deleted'])
        self.assertEqual(server.sources(),[]);self.assertEqual(server.listing(),[]);self.assertEqual(list(server.TEMPLATES.glob('*.json')),[])
        self.assertFalse((server.ROOT/'资源包'/self.package).exists())
        with self.assertRaisesRegex(ValueError,'已由用户删除'):self.intake.accept(self.delivery)
    def test_history_reference_retained(self):
        folder=server.PROJECTS/'work'/'versions';folder.mkdir(parents=True)
        (folder/'1.json').write_text(json.dumps(dict(name='saved work',items=[dict(assetId=self.asset)])))
        result=source_management.remove(server,self.source)
        self.assertTrue(result['deleted']);self.assertEqual(result['retained'],1);self.assertTrue(server.asset_path(self.asset).exists());self.assertEqual(server.sources(),[]);self.assertTrue(server.listing()[0]['retired'])
    def test_selection_template_retained(self):
        server.write_meta(server.TEMPLATES/'manual.json',dict(id='manual',kind='selection',name='manual',items=[dict(assetId=self.asset)]))
        self.assertEqual(source_management.remove(server,self.source)['retained'],1)
        self.assertTrue((server.TEMPLATES/'manual.json').exists())
        self.assertTrue((server.ROOT/'资源包'/self.package).exists())
    def test_draft_retained_then_collected(self):
        session='a'*32
        source_management.save_draft(server,dict(session=session,assets=[self.asset],updated=2))
        self.assertEqual(source_management.remove(server,self.source)['retained'],1)
        source_management.save_draft(server,dict(session=session,assets=[],updated=1))
        source_management.collect(server)
        self.assertTrue(server.asset_path(self.asset).exists())
        source_management.save_draft(server,dict(session=session,assets=[],updated=3))
        source_management.collect(server)
        self.assertEqual(server.listing(),[])
        self.assertFalse((server.ROOT/'资源包'/self.package).exists())
    def test_impact_preview_locations_and_draft_snapshot(self):
        item=dict(id='layer-one',assetId=self.asset,name='Used shape',x=23,y=41,w=40,h=50,rotation=12)
        scene=dict(name='Saved composition',width=200,height=300,items=[item])
        folder=server.PROJECTS/'test';folder.mkdir()
        server.write_meta(folder/'project.json',scene)
        session='c'*32
        source_management.save_draft(server,dict(session=session,assets=[self.asset],updated=1,snapshot=scene))
        source_management.save_draft(server,dict(session=session,assets=[self.asset],updated=2))
        impacts=source_management.preview(server,self.source)['impacts']
        self.assertEqual(len(impacts),2)
        self.assertEqual(impacts[0]['affected'][0]['x'],23)
        self.assertEqual(impacts[0]['affected'][0]['rotation'],12)
        self.assertEqual(impacts[1]['state']['items'][0]['id'],'layer-one')
        source_management.save_draft(server,dict(session=session,assets=[],updated=3))
        self.assertEqual(len(source_management.preview(server,self.source)['impacts']),1)

    def test_bad_id(self):
        with self.assertRaises(ValueError):source_management.remove(server,'../素材')

if __name__=='__main__':unittest.main()
