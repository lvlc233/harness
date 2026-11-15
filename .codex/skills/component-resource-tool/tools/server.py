from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlparse, unquote, parse_qs
from PIL import Image
import json, base64, hashlib, io, mimetypes, threading, datetime, re
import xml.etree.ElementTree as ET
import uuid, math, shutil
import template_store
import source_management, sys
from package_intake import Intake
TEMPLATES=Path(__file__).resolve().parent/"模板"

ROOT = Path(__file__).resolve().parent
STORE = ROOT / '素材'
LOCK = threading.Lock()
STORE.mkdir(exist_ok=True)
SOURCES = ROOT / '原图档案'
SOURCES.mkdir(exist_ok=True)
PROJECTS=ROOT/'作品'
PROJECTS.mkdir(exist_ok=True)

def package_visible(record):
    return not record.get('package') or (ROOT/'资源包'/record['package']/'accepted.json').is_file()

def sources():
    return sorted([v for p in SOURCES.glob('*/source.json') if package_visible(v:=json.loads(p.read_text(encoding='utf-8')))],key=lambda s:s['created'],reverse=True)

def write_meta(path, data):
    temp=path.with_suffix('.tmp')
    temp.write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding='utf-8')
    temp.replace(path)

def find_source(key):
    return next((s for s in sources() if s['id']==key),None)

def listing():
    result = []
    for p in STORE.glob('*/asset.json'):
        record=json.loads(p.read_text(encoding='utf-8'))
        if package_visible(record):result.append(record)
    return sorted(result, key=lambda a: a['created'], reverse=True)

def asset_path(key):
    if not isinstance(key,str) or not re.fullmatch(r'[a-f0-9]{24}',key):raise ValueError('组件标识无效')
    path=STORE/key
    if path.is_symlink() or path.resolve().parent!=STORE.resolve():raise ValueError('组件路径无效')
    if not (path/'asset.json').is_file():raise ValueError('组件不存在')
    return path

def asset_usage(key):
    refs=[]
    for folder in PROJECTS.iterdir():
        if not folder.is_dir():continue
        paths=[folder/'project.json',*folder.glob('versions/*.json')]
        matched=[];name=folder.name
        for path in paths:
            if not path.exists():continue
            data=json.loads(path.read_text(encoding='utf-8'))
            if any(i.get('assetId')==key for i in data.get('items',[])):
                matched.append('当前作品' if path.name=='project.json' else '历史版本 '+path.stem)
                name=data.get('name',name)
        if matched:refs.append({'id':folder.name,'name':name,'references':matched})
    for path in TEMPLATES.glob("*.json"):
        data=json.loads(path.read_text(encoding="utf-8"))
        if any(i.get("assetId")==key for i in data.get("items",[])):refs.append({"id":data["id"],"name":data["name"],"references":["模板"]})
    return refs

def remove_asset(key):
    # Caller holds LOCK, shared with project saving and asset writes.
    folder=asset_path(key)
    refs=asset_usage(key)
    if refs:return refs
    if any(p.is_symlink() for p in folder.rglob('*')):raise ValueError('组件目录含链接，不能删除')
    shutil.rmtree(folder)
    return []

def validate_font_style(css):
    pattern=r'@font-face\s*\{([^{}]*)\}'
    blocks=re.findall(pattern,css,re.I)
    if not blocks or re.sub(pattern,'',css,flags=re.I).strip():raise ValueError('SVG 样式仅支持内嵌字体声明')
    rules={
        'font-family':r"(?:[a-zA-Z][a-zA-Z0-9 _-]*|'[a-zA-Z][a-zA-Z0-9 _-]*'|\"[a-zA-Z][a-zA-Z0-9 _-]*\")",
        'src':r"""url\(\s*(['"]?)data:font/(?:woff2?|ttf|otf);base64,[a-zA-Z0-9+/=]+\1\s*\)(?:\s*format\(\s*(['"])(?:woff2?|truetype|opentype)\2\s*\))?""",
        'font-weight':r'(?:normal|bold|[1-9]00)',
        'font-style':r'(?:normal|italic|oblique)',
        'font-display':r'(?:auto|block|swap|fallback|optional)',
    }
    for block in blocks:
        seen=set()
        for field in re.split(r';(?=\s*[a-z-]+\s*:)',block.strip().rstrip(';'),flags=re.I):
            key,sep,value=field.partition(':');key=key.strip().lower();value=value.strip()
            if not sep or key in seen or key not in rules or not re.fullmatch(rules[key],value):raise ValueError('SVG 含不支持的字体声明')
            seen.add(key)
        if not {'font-family','src'}<=seen:raise ValueError('SVG 字体声明不完整')

def inspect(data, ext):
    if ext == 'svg':
        if b'<!DOCTYPE' in data.upper() or b'<!ENTITY' in data.upper():
            raise ValueError('SVG 不支持文档实体')
        el = ET.fromstring(data)
        if el.tag.split('}')[-1] != 'svg': raise ValueError('不是 SVG 文件')
        for node in el.iter():
            if node.tag.split('}')[-1] in ['script','foreignObject','animate','set','animateTransform']:
                raise ValueError('SVG 含不支持的动态内容')
            if node.tag.split('}')[-1]=='style':validate_font_style(node.text or '')
            for k,v in node.attrib.items():
                key=k.split('}')[-1].lower()
                if key.startswith('on'): raise ValueError('SVG 含事件脚本')
                if key in ['href','src'] and not (v.startswith('#') or re.fullmatch(r'data:image/(png|webp|jpeg);base64,[A-Za-z0-9+/=]+',v)):
                    raise ValueError('SVG 只能引用内部或内嵌图像')
                if 'url(' in v.lower() and re.search(r'url\(\s*[\'"]?(?!#)',v,re.I): raise ValueError('SVG 含外部样式引用')
        vb=el.get('viewBox','').split()
        w=float(re.sub(r'px$','',el.get('width',vb[2] if len(vb)==4 else '0')))
        h=float(re.sub(r'px$','',el.get('height',vb[3] if len(vb)==4 else '0')))
        if not (0<w<=30000 and 0<h<=30000): raise ValueError('SVG 需要有效的像素尺寸或 viewBox')
        return round(w), round(h)
    im=Image.open(io.BytesIO(data)); im.verify()
    im=Image.open(io.BytesIO(data))
    if im.format not in ['PNG','WEBP','JPEG']: raise ValueError('不支持的图像格式')
    if im.width*im.height>50000000: raise ValueError('图片超过 5000 万像素')
    return im.size

class Handler(BaseHTTPRequestHandler):
    def json_response(self, obj, code=200):
        b=json.dumps(obj,ensure_ascii=False).encode()
        self.send_response(code); self.send_header('Content-Type','application/json; charset=utf-8'); self.send_header('Content-Length',str(len(b))); self.end_headers();self.wfile.write(b)
    def do_GET(self):
        url=urlparse(self.path)
        if url.path=='/api/deliveries':return self.json_response(intake.status())
        if url.path=='/api/history':return self.json_response(json.loads((ROOT/'history-catalog.json').read_text(encoding='utf-8')))
        if url.path.startswith('/history-files/'):
            mapping=json.loads((ROOT/'history-files.json').read_text(encoding='utf-8'))
            path=mapping.get(unquote(url.path))
            if not path or not Path(path).is_file():return self.send_error(404)
            target=Path(path);data=target.read_bytes()
            self.send_response(200);self.send_header('Content-Type',(mimetypes.guess_type(target.name)[0] or 'application/octet-stream')+('; charset=utf-8' if target.suffix in ['.html','.css','.js','.md'] else ''))
            self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data);return

        if url.path=='/api/templates':
            with LOCK:template_store.ensure_sources(TEMPLATES,sources(),listing(),write_meta)
            return self.json_response([v for p in TEMPLATES.glob('*.json') if package_visible(v:=json.loads(p.read_text(encoding='utf-8')))])
        if url.path=='/api/assets':
            with LOCK:result=[a for a in listing() if not a.get('retired') or parse_qs(url.query).get('includeRetired')==['1']]
            return self.json_response(result)
        if url.path=='/api/asset-usage':
            try:
                key=parse_qs(url.query).get('id',[''])[0];asset_path(key)
                return self.json_response({'references':asset_usage(key)})
            except ValueError as e:return self.json_response({'error':str(e)},400)
        if url.path=='/api/source-delete-preview':
            try:
                with LOCK:result=source_management.preview(sys.modules[__name__],parse_qs(url.query).get('id',[''])[0])
                return self.json_response(result)
            except ValueError as e:return self.json_response({'error':str(e)},400)
        if url.path=='/api/sources': return self.json_response(sources())
        if url.path=='/api/projects':
            records=[json.loads(p.read_text(encoding='utf-8')) for p in PROJECTS.glob('*/project.json')]
            return self.json_response([{'id':p['id'],'name':p['name'],'revision':p['revision'],'updated':p['updated'],'number':p.get('number',''),'preview':p.get('preview','')} for p in sorted(records,key=lambda p:p['updated'],reverse=True)])
        if url.path.startswith('/api/projects/'):
            key=url.path.rsplit('/',1)[-1]
            if not re.fullmatch(r'[a-f0-9]{32}',key):return self.send_error(404)
            version=parse_qs(url.query).get('version',[''])[0]
            if version and not re.fullmatch(r'[0-9]{4,8}',version):return self.send_error(400)
            if parse_qs(url.query).get('versions')==['1']:
                versions=[]
                for v in sorted((PROJECTS/key/'versions').glob('*.json'),reverse=True):
                    d=json.loads(v.read_text(encoding='utf-8'));versions.append({'version':v.stem,'revision':d.get('revision'),'updated':d.get('updated'),'preview':d.get('preview','')})
                return self.json_response(versions)
            p=PROJECTS/key/'versions'/(version+'.json') if version else PROJECTS/key/'project.json'
            if not p.exists():return self.send_error(404)
            return self.json_response(json.loads(p.read_text(encoding='utf-8')))
        routes={'/history':'history.html','/history/':'history.html','/':'home.html','/library':'index.html','/library/':'index.html','/workbench':'workbench.html','/workbench/':'workbench.html'}
        target=ROOT/routes[url.path] if url.path in routes else (ROOT/unquote(url.path).lstrip('/')).resolve()
        if not target.is_relative_to(ROOT) or not target.is_file() or target.suffix in ['.py','.pyc']: return self.send_error(404)
        data=target.read_bytes();self.send_response(200)
        self.send_header('Content-Type',mimetypes.guess_type(target.name)[0] or 'application/octet-stream')
        self.send_header('X-Content-Type-Options','nosniff')
        if target.suffix=='.svg':self.send_header('Content-Security-Policy',"sandbox; default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'")
        if url.query=='download=1':self.send_header('Content-Disposition','attachment')
        self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
    def do_POST(self):
        if self.path not in ['/api/component-check','/api/templates','/api/assets','/api/sources','/api/link-source','/api/asset-category','/api/source-name','/api/projects','/api/asset-visibility','/api/asset-delete','/api/source-delete','/api/workbench-usage']: return self.send_error(404)
        origin=self.headers.get('Origin')
        if origin and origin!='http://'+self.headers.get('Host',''): return self.json_response({'error':'来源不匹配'},403)
        try:
            length=int(self.headers.get('Content-Length','0'))
            if not 0<length<35000000:raise ValueError('文件过大，单件限 20MB')
            obj=json.loads(self.rfile.read(length))
            if self.path=='/api/component-check':
                asset=next((a for a in listing() if a['id']==obj.get('assetId')),None)
                if not asset or not asset.get('package'):raise ValueError('组件不存在')
                if obj.get('state') not in ['ready','error']:raise ValueError('检查状态无效')
                with LOCK:
                    for receipt in intake.receipts.glob('*.json'):
                        record=json.loads(receipt.read_text(encoding='utf-8'))
                        if record.get('package')==asset['package']:
                            checks=record.setdefault('runtime',{});checks[asset['id']]={'state':obj['state'],'message':str(obj.get('message',''))[:500]};write_meta(receipt,record)
                return self.json_response({'ok':True})
            if self.path=='/api/templates':
                with LOCK:result=template_store.save(TEMPLATES,obj,listing(),write_meta)
                return self.json_response(result,201)
            if self.path=='/api/asset-visibility':
                if not isinstance(obj.get('hidden'),bool):raise ValueError('屏蔽状态无效')
                with LOCK:
                    folder=asset_path(obj.get('assetId'));asset=json.loads((folder/'asset.json').read_text(encoding='utf-8'))
                    asset['hidden']=obj['hidden'];write_meta(folder/'asset.json',asset)
                return self.json_response({'asset':asset})
            if self.path=='/api/workbench-usage':
                with LOCK:
                    source_management.save_draft(sys.modules[__name__],obj)
                    source_management.collect(sys.modules[__name__])
                return self.json_response({'ok':True})
            if self.path=='/api/source-delete':
                with LOCK:
                    for draft in obj.get('drafts',[]):source_management.save_draft(sys.modules[__name__],draft)
                    result=source_management.remove(sys.modules[__name__],obj.get('sourceId'))
                if not result['deleted']:return self.json_response(dict(error='组件仍被作品或手动模板引用，请先解除引用。',**result),409)
                return self.json_response(result)
            if self.path=='/api/asset-delete':
                with LOCK:
                    refs=remove_asset(obj.get('assetId'))
                if refs:return self.json_response({'error':'已有作品或历史版本引用此组件，请使用屏蔽。','references':refs},409)
                return self.json_response({'deleted':obj['assetId']})
            if self.path=='/api/projects':
                name=obj.get('name','').strip()
                if not name or len(name)>100:raise ValueError('作品名称需要 1–100 字')
                if not isinstance(obj.get('number',''),str) or len(obj.get('number',''))>60:raise ValueError('编号最多60字')
                preview=obj.get('preview','')
                if not isinstance(preview,str) or len(preview)>2_000_000 or (preview and not re.fullmatch(r'data:image/png;base64,[A-Za-z0-9+/=]+',preview)):raise ValueError('预览格式无效')
                for k in ['width','height']:
                    if not isinstance(obj.get(k),int) or not 100<=obj[k]<=4000:raise ValueError('画布尺寸需在100–4000像素之间')
                if not isinstance(obj.get('items'),list) or len(obj['items'])>100:raise ValueError('图层数量过多')
                known={a['id'] for a in listing()};ids=set()
                for i in obj['items']:
                    if not isinstance(i.get('id'),str) or i['id'] in ids:raise ValueError('图层标识无效')
                    ids.add(i['id'])
                    if i.get('type') not in ['asset','image','text']:raise ValueError('图层类型无效')
                    if i['type']=='asset' and i.get('assetId') not in known:raise ValueError('组件已不存在')
                    for k in ['x','y','w','h','rotation','opacity']:
                        if not isinstance(i.get(k),(int,float)) or not math.isfinite(i[k]):raise ValueError('图层参数无效')
                    if not 1<=i['w']<=16000 or not 1<=i['h']<=16000 or not 0<=i['opacity']<=1:raise ValueError('尺寸或透明度超出范围')
                    if i['type']=='image' and not re.fullmatch(r'data:image/(png|webp|jpeg);base64,[A-Za-z0-9+/=]+',i.get('image','')):raise ValueError('外部图像格式无效')
                with LOCK:
                    known={a['id'] for a in listing()}
                    if any(i.get('type')=='asset' and i.get('assetId') not in known for i in obj['items']):raise ValueError('组件已不存在，请重新加载素材库')
                    key=obj.get('id') or uuid.uuid4().hex
                    if not re.fullmatch(r'[a-f0-9]{32}',key):raise ValueError('作品标识无效')
                    folder=PROJECTS/key;current=folder/'project.json'
                    old=json.loads(current.read_text(encoding='utf-8')) if current.exists() else None
                    if old and obj.get('revision')!=old['revision']:return self.json_response({'error':'作品已被其他页面更新，请重新打开后修改'},409)
                    revision=old['revision']+1 if old else 1
                    obj.update(id=key,revision=revision,updated=datetime.datetime.now().isoformat(),name=name)
                    (folder/'versions').mkdir(parents=True,exist_ok=True)
                    write_meta(folder/'versions'/f'{revision:04d}.json',obj)
                    write_meta(current,obj)
                return self.json_response(obj)
            if self.path=='/api/asset-category':
                with LOCK:
                    asset=next((a for a in listing() if a['id']==obj.get('assetId')),None)
                    if not asset:raise ValueError('组件不存在')
                    category=obj.get('category')
                    if category not in ['背景','卡框与窗口','铭牌与底板','装饰','文字','未分类']:raise ValueError('请选择有效组件类型')
                    asset['category']=category
                    write_meta(STORE/asset['id']/'asset.json',asset)
                return self.json_response({'asset':asset})
            if self.path=='/api/source-name':
                with LOCK:
                    source=find_source(obj.get('sourceId'))
                    if not source:raise ValueError('原图不存在')
                    name=obj.get('name')
                    if not isinstance(name,str) or not name.strip() or len(name.strip())>100:raise ValueError('请输入 1–100 字的名称')
                    source['name']=name.strip()
                    write_meta(SOURCES/source['id']/'source.json',source)
                return self.json_response({'source':source})
            if self.path=='/api/link-source':
                with LOCK:
                    asset=next((a for a in listing() if a['id']==obj.get('assetId')),None)
                    if not asset:raise ValueError('组件不存在')
                    source=find_source(obj.get('sourceId')) if obj.get('sourceId') else None
                    if obj.get('sourceId') and not source:raise ValueError('原图不存在')
                    if asset.get('sourceId') != obj.get('sourceId'):
                        asset.pop('sourceRegion',None)
                    asset['sourceId']=source['id'] if source else None
                    asset['source']=source['image'] if source else None
                    write_meta(STORE/asset['id']/'asset.json',asset)
                return self.json_response({'asset':asset})
            name=str(obj.get('name','未命名')).strip()[:100] or '未命名'
            ext=str(obj.get('ext','')).lower()
            if ext not in ['png','webp','jpg','jpeg','svg']: raise ValueError('请选择 PNG、WebP、JPG 或 SVG')
            data=base64.b64decode(obj['data'],validate=True)
            if len(data)>20*1024*1024:raise ValueError('文件超过 20MB')
            w,h=inspect(data,ext);sha=hashlib.sha256(data).hexdigest();key=sha[:24]
            with LOCK:
                if self.path=='/api/sources':
                    existing=next((s for s in sources() if s['sha256']==sha),None)
                    if existing:return self.json_response({'source':existing,'duplicate':True})
                    folder=SOURCES/key;folder.mkdir(exist_ok=True)
                    filename='原图.'+ext;(folder/filename).write_bytes(data)
                    source={'id':key,'name':name,'width':w,'height':h,'sha256':sha,'created':datetime.datetime.now().isoformat(),'image':f'原图档案/{key}/{filename}'}
                    write_meta(folder/'source.json',source)
                    return self.json_response({'source':source,'duplicate':False},201)
                source=find_source(obj.get('sourceId')) if obj.get('sourceId') else None
                if obj.get('sourceId') and not source:raise ValueError('原图不存在')
                for asset in listing():
                    if sha in asset.get('hashes',[]):return self.json_response({'asset':asset,'duplicate':True})
                folder=STORE/key;folder.mkdir(exist_ok=True)
                filename='原件.'+ext;(folder/filename).write_bytes(data)
                category=obj.get('category','未分类')
                if category not in ['背景','卡框与窗口','铭牌与底板','装饰','文字','未分类']:category='未分类'
                asset={'id':key,'name':name,'category':category,'method':'用户导入','width':w,'height':h,'created':datetime.datetime.now().isoformat(),'tags':[],'hashes':[sha],'preview':f'素材/{key}/{filename}','files':[{'format':ext.upper(),'path':f'素材/{key}/{filename}'}],'source':None,'note':'保留上传文件原件；导入不改变像素与透明通道。'}
                asset['sourceId']=source['id'] if source else None
                asset['source']=source['image'] if source else None
                temp=folder/'asset.tmp';temp.write_text(json.dumps(asset,ensure_ascii=False,indent=2),encoding='utf-8');temp.replace(folder/'asset.json')
            self.json_response({'asset':asset,'duplicate':False},201)
        except Exception as e:self.json_response({'error':str(e)},400)

intake=Intake(ROOT,LOCK,inspect)

if __name__=='__main__':
    intake.start()
    print('资产库：http://127.0.0.1:8772',flush=True)
    ThreadingHTTPServer(('127.0.0.1',8772),Handler).serve_forever()
