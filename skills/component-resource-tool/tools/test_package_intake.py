import unittest,tempfile,json,hashlib,threading,shutil
from pathlib import Path
from package_intake import Intake
from server import inspect

class PackageTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name)
        for name in ['素材','原图档案','模板']:(self.root/name).mkdir()
        self.intake=Intake(self.root,threading.Lock(),inspect)
        self.p=self.intake.inbox/'delivery';self.p.mkdir()
        self.svg='<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="20" height="20"/></svg>'
        (self.p/'a.svg').write_text(self.svg)
        self.manifest=dict(format=1,id='test',version='1',name='test',source=dict(file='a.svg'),components=[dict(id='shape',name='shape',file='a.svg',position=[12,25])])
        self.publish()
    def tearDown(self):self.tmp.cleanup()
    def publish(self):
        raw=json.dumps(self.manifest).encode();(self.p/'manifest.json').write_bytes(raw);(self.p/'READY').write_text(hashlib.sha256(raw).hexdigest())
    def receipt(self):return self.intake.status()[0]
    def test_ready_idempotence_version(self):
        (self.p/'READY').unlink();self.intake.scan();self.assertEqual(self.intake.status(),[])
        self.publish();self.intake.scan();first=self.receipt();self.assertEqual(first['status'],'accepted')
        shutil.copytree(self.p,self.intake.inbox/'duplicate');self.intake.scan();self.assertEqual(len(list((self.root/'素材').iterdir())),1)
        old=(self.root/'素材'/first['assets'][0]/'原件.svg').read_bytes()
        (self.p/'a.svg').write_text(self.svg.replace('20','30'));self.intake.scan();self.assertEqual(next(r for r in self.intake.status() if r['folder']=='delivery')['status'],'error')
        self.assertEqual((self.root/'素材'/first['assets'][0]/'原件.svg').read_bytes(),old)
        self.manifest['version']='2';self.publish();self.intake.scan();self.assertEqual(len(list((self.root/'素材').iterdir())),2)
    def test_failure_retry_and_template(self):
        self.manifest['components'][0]['file']='missing.svg';self.publish();self.intake.scan();self.assertEqual(self.receipt()['status'],'error')
        self.assertEqual(list((self.root/'素材').iterdir()),[])
        (self.p/'missing.svg').write_text(self.svg);self.intake.scan();self.assertEqual(self.receipt()['status'],'accepted')
        template=json.loads(next((self.root/'模板').glob('*.json')).read_text());self.assertEqual(template['items'][0]['x'],12)
    def test_escape_and_invalid_state(self):
        outside=self.root/'outside.svg';outside.write_text(self.svg)
        self.manifest['components'][0]['file']='../../outside.svg';self.publish();self.intake.scan();self.assertEqual(self.receipt()['status'],'error')
    def test_same_manifest_unfinished(self):
        (self.p/'READY').write_text('wrong');self.intake.scan();self.assertEqual(self.receipt()['status'],'error')
        self.publish();self.intake.scan();self.assertEqual(self.receipt()['status'],'accepted')

    def test_html_documented_limit(self):
        (self.p/'runtime.html').write_text('<script>window.component={}</script>'+(' '*4_100_000))
        self.manifest['components'][0].update(runtime='runtime.html',state={})
        self.publish();self.intake.scan();self.assertEqual(self.receipt()['status'],'accepted')
    def test_embedded_font_svg(self):
        style='<style>@font-face{font-family:Pack;src:url(data:font/woff2;base64,AAAA)}</style>'
        self.assertEqual(inspect(self.svg.replace('<rect',style+'<rect').encode(),'svg'),(200,200))
        for css in ['@font-face{font-family:Pack;src:url(https://example.com/font)}','text{display:none}']:
            with self.assertRaises(ValueError):inspect(self.svg.replace('<rect','<style>'+css+'</style><rect').encode(),'svg')

if __name__=='__main__':unittest.main()
