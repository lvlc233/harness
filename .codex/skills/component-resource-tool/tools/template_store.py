import json, uuid, datetime, math, re, copy

def validate(data, assets):
    if not isinstance(data.get('name'),str) or not 0<len(data['name'].strip())<=100:raise ValueError('请填写模板名称')
    items=data.get('items')
    if not isinstance(items,list) or not 1<=len(items)<=100:raise ValueError('请选择1–100个组件')
    known={a['id'] for a in assets}
    for i in items:
        if i.get('type') not in ['asset','image','text']:raise ValueError('组件类型无效')
        if i['type']=='asset' and i.get('assetId') not in known:raise ValueError('模板引用的素材不存在')
        for k in ['x','y','w','h','rotation','opacity']:
            v=i.get(k)
            if not isinstance(v,(int,float)) or isinstance(v,bool) or not math.isfinite(v):raise ValueError('组件参数无效')
        if not 1<=i['w']<=16000 or not 1<=i['h']<=16000 or not 0<=i['opacity']<=1:raise ValueError('组件尺寸无效')
        if i['type']=='image' and not re.fullmatch(r'data:image/(png|webp|jpeg);base64,[A-Za-z0-9+/=]+',i.get('image','')):raise ValueError('图片格式无效')
    for k in ['width','height']:
        if not isinstance(data.get(k),(int,float)) or not math.isfinite(data[k]) or not 0<data[k]<=50000:raise ValueError('模板边界无效')

def save(root,data,assets,write):
    validate(data,assets);root.mkdir(exist_ok=True)
    result=copy.deepcopy(data);result.update(id=uuid.uuid4().hex,kind='selection',name=data['name'].strip(),created=datetime.datetime.now().isoformat())
    write(root/(result['id']+'.json'),result);return result

def ensure_sources(root,sources,assets,write):
    root.mkdir(exist_ok=True)
    for source in sources:
        key='source-'+source['id'];path=root/(key+'.json')
        if path.exists():continue
        selected=[a for a in assets if a.get('sourceId')==source['id'] and a.get('placement') and not a.get('excludeFromSourceTemplate')]
        if not selected:continue
        selected.sort(key=lambda a:a['placement'].get('order',0));items=[]
        for a in selected:
            p=a['placement'];x,y,w,h=p['bounds'];i=dict(id=uuid.uuid4().hex,type='asset',name=a['name'],assetId=a['id'],x=x*p['sourceWidth'],y=y*p['sourceHeight'],w=w*p['sourceWidth'],h=h*p['sourceHeight'],rotation=0,opacity=1,visible=True,texts=[],assetHashes=a.get('hashes',[]))
            if a.get('editable'):
                i['capability']=copy.deepcopy(a['editable']);i['parameters']=copy.deepcopy(a['editable'].get('baseline',{}).get('parameters',{f['key']:f['default'] for f in a['editable']['fields']}));i['componentBaseline']=copy.deepcopy(i['parameters'])
            items.append(i)
        write(path,dict(id=key,name=source['name']+' · 来源模板',sourceId=source['id'],kind='source',width=source['width'],height=source['height'],items=items,created=datetime.datetime.now().isoformat()))
