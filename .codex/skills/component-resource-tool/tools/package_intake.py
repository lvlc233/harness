"""Local immutable resource deliveries. No package code runs in Python."""
import json, hashlib, datetime, re, shutil, threading, time
from pathlib import Path

class Intake:
    def __init__(self, root, lock, inspect):
        self.root, self.lock, self.inspect = root, lock, inspect
        self.inbox=root/'交付区'; self.archive=root/'资源包'; self.receipts=root/'接收记录'
        for p in [self.inbox,self.archive,self.receipts]: p.mkdir(exist_ok=True)
        self.seen={}

    def write(self,path,obj):
        tmp=path.with_suffix('.tmp');tmp.write_text(json.dumps(obj,ensure_ascii=False,indent=2),encoding='utf-8');tmp.replace(path)

    def file(self,folder,name):
        if not isinstance(name,str) or not name: raise ValueError('缺少文件路径')
        if Path(name).as_posix() in ['manifest.json','READY','accepted.json']:raise ValueError('文件路径占用交付保留名称')
        p=(folder/name).resolve()
        if not p.is_relative_to(folder.resolve()) or not p.is_file():raise ValueError('文件不存在或越界：'+name)
        if any(x.is_symlink() for x in [folder/name,*(folder/name).parents]):raise ValueError('资源包不支持符号链接')
        if p.stat().st_size>25_000_000:raise ValueError('单文件超过25MB：'+name)
        return p

    def accept(self,folder):
        raw=(folder/'manifest.json').read_bytes();digest=hashlib.sha256(raw).hexdigest()
        if (folder/'READY').read_text().strip()!=digest:raise ValueError('READY 与 manifest.json 不匹配；完成写入后再交付')
        m=json.loads(raw)
        if m.get('format')!=1:raise ValueError('仅支持资源包 format=1')
        if not re.fullmatch(r'[a-zA-Z0-9_-]{1,80}',m.get('id','')) or not re.fullmatch(r'[a-zA-Z0-9_.-]{1,40}',str(m.get('version',''))):raise ValueError('包 id/version 无效')
        if not isinstance(m.get('name'),str) or not m['name'].strip():raise ValueError('缺少资源包名称')
        json.dumps(m,allow_nan=False)
        records=m.get('components',[])
        if not isinstance(records,list) or not 1<=len(records)<=100:raise ValueError('每包需要1–100个组件')
        files={}; checks=[]; ids=set()
        def read(name):
            data=self.file(folder,name).read_bytes();files[name]=data;return data
        source=m.get('source',{}); source_data=read(source['file']); source_ext=Path(source['file']).suffix[1:].lower()
        sw,sh=self.inspect(source_data,source_ext)
        for c in records:
            if not re.fullmatch(r'[a-zA-Z0-9_-]{1,80}',c.get('id','')) or c['id'] in ids:raise ValueError('组件id重复或无效')
            ids.add(c['id'])
            if not isinstance(c.get('name'),str) or not c['name']:raise ValueError('组件缺少名称')
            data=read(c['file']);ext=Path(c['file']).suffix[1:].lower()
            if ext not in ['png','webp','jpeg','jpg','svg']:raise ValueError('组件文件需为PNG/WebP/JPEG/SVG')
            w,h=self.inspect(data,ext)
            if 'preview' in c:self.inspect(read(c['preview']),Path(c['preview']).suffix[1:].lower())
            pos=c.get('position')
            if not isinstance(pos,list) or len(pos)!=2 or not all(isinstance(v,(int,float)) and abs(v)<=30000 for v in pos):raise ValueError('组件需要有效position:[x,y]')
            if 'runtime' in c:
                html=read(c['runtime']).decode('utf-8')
                if not isinstance(c.get('state',{}),dict):raise ValueError('state必须为JSON对象')
            checks.append((c,w,h,ext))
        if sum(map(len,files.values()))>100_000_000:raise ValueError('资源包超过100MB')
        content=hashlib.sha256(raw+b''.join(k.encode()+hashlib.sha256(v).digest() for k,v in sorted(files.items()))).hexdigest()
        key=hashlib.sha256((m['id']+'@'+str(m['version'])).encode()).hexdigest()[:24]
        if (self.root/"已删除资源包"/(key+".json")).exists():raise ValueError("该版本已由用户删除；如需重新交付请提高version")
        dest=self.archive/key
        if (dest/'accepted.json').exists():
            old=json.loads((dest/'accepted.json').read_text(encoding='utf-8'))
            if old['hash']!=content:raise ValueError('同id/version已交付不同内容；请提高version，不覆盖旧资源')
            return dict(status='accepted',duplicate=True,package=key,name=m['name'],assets=old['assets'])
        dest.mkdir(exist_ok=True)
        for name,data in files.items():
            out=dest/name;out.parent.mkdir(parents=True,exist_ok=True);out.write_bytes(data)
        (dest/'manifest.json').write_bytes(raw)
        sid=hashlib.sha256((key+':source').encode()).hexdigest()[:24];sf=self.root/'原图档案'/sid;sf.mkdir(exist_ok=True)
        source_name='原图.'+source_ext;(sf/source_name).write_bytes(source_data)
        now=datetime.datetime.now().isoformat();source_url=f'原图档案/{sid}/{source_name}'
        self.write(sf/'source.json',dict(id=sid,name=source.get('name',m['name']),width=sw,height=sh,created=now,image=source_url,sha256=hashlib.sha256(source_data).hexdigest(),package=key))
        assets=[];items=[]
        for order,(c,w,h,ext) in enumerate(checks):
            aid=hashlib.sha256((key+':'+c['id']).encode()).hexdigest()[:24];af=self.root/'素材'/aid;af.mkdir(exist_ok=True)
            filename='原件.'+ext;(af/filename).write_bytes(files[c['file']]);preview=f'素材/{aid}/{filename}'
            if 'preview' in c:
                pn='预览'+Path(c['preview']).suffix;(af/pn).write_bytes(files[c['preview']]);preview=f'素材/{aid}/{pn}'
            x,y=c['position'];placement=dict(sourceWidth=sw,sourceHeight=sh,bounds=[x/sw,y/sh,w/sw,h/sh],order=order,kind='source-package')
            a=dict(id=aid,name=c['name'],width=w,height=h,created=now,category=c.get('category','未分类'),method=c.get('method','资源包交付'),tags=[],hashes=[hashlib.sha256(files[c['file']]).hexdigest()],preview=preview,files=[dict(format=ext.upper(),path=f'素材/{aid}/{filename}')],sourceId=sid,source=source_url,placement=placement,note=c.get('note',''),package=key,excludeFromSourceTemplate=True)
            item=dict(id=aid,type='asset',name=c['name'],assetId=aid,x=x,y=y,w=w,h=h,rotation=0,opacity=1,visible=True,texts=[])
            if 'runtime' in c:
                capability=dict(renderer='package-v1',version=1,runtime=f'资源包/{key}/{c["runtime"]}',width=w,height=h,fields=[],baseline=dict(parameters=c.get('state',{}),note='恢复资源包交付基准'))
                a['editable']=capability;item.update(capability=capability,parameters=c.get('state',{}),componentBaseline=c.get('state',{}))
            self.write(af/'asset.json',a);assets.append(aid);items.append(item)
        tf=self.root/'模板';tf.mkdir(exist_ok=True)
        self.write(tf/(key+'.json'),dict(id=key,name=m['name']+' · 来源模板',kind='source',sourceId=sid,width=sw,height=sh,items=items,created=now,package=key))
        self.write(dest/'accepted.json',dict(hash=content,assets=assets,created=now))
        return dict(status='accepted',duplicate=False,package=key,name=m['name'],assets=assets)

    def scan(self):
        for ready in self.inbox.glob('*/READY'):
            folder=ready.parent;rid=hashlib.sha256(folder.name.encode()).hexdigest()[:24]
            try:
                signature=tuple((str(p.relative_to(folder)),p.stat().st_mtime_ns,p.stat().st_size) for p in sorted(folder.rglob('*')) if p.is_file())
                if self.seen.get(folder.name)==signature:continue
                self.seen[folder.name]=signature
                with self.lock:result=self.accept(folder)
            except Exception as e:result=dict(status='error',error=str(e))
            self.write(self.receipts/(rid+'.json'),dict(folder=folder.name,updated=datetime.datetime.now().isoformat(),**result))

    def status(self):return [json.loads(p.read_text(encoding='utf-8')) for p in self.receipts.glob('*.json')]
    def start(self):
        def loop():
            while True:
                try:self.scan()
                except Exception:pass
                time.sleep(2)
        threading.Thread(target=loop,daemon=True).start()
