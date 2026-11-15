"""Source deletion with dependency checks and rollback before final cleanup."""
import json, re, shutil, uuid
from pathlib import Path

def plan(app, key):
    if not isinstance(key,str) or not re.fullmatch(r"[a-f0-9]{24}",key):raise ValueError("原图标识无效")
    source=app.find_source(key)
    if not source:raise ValueError("原图不存在")
    assets=[a for a in app.listing() if a.get("sourceId")==key]
    owned=[]
    for path in app.TEMPLATES.glob("*.json"):
        data=json.loads(path.read_text(encoding="utf-8"))
        if data.get("kind")=="source" and data.get("sourceId")==key:owned.append((path,data))
    owned_ids={d["id"] for _,d in owned};refs=[]
    for a in assets:
        for ref in app.asset_usage(a["id"]):
            if ref["references"]==["模板"] and ref["id"] in owned_ids:continue
            refs.append(dict(component=a["name"],componentId=a["id"],**ref))
    return source,assets,owned,refs

def draft_ids(app):
    ids=set()
    for path in (app.ROOT/"工作台引用").glob("*.json"):
        ids.update(json.loads(path.read_text(encoding="utf-8")).get("assets",[]))
    return ids

def preview(app,key):
    source,assets,owned,refs=plan(app,key)
    used={r["componentId"] for r in refs}|draft_ids(app)
    retained=sum(a["id"] in used for a in assets)
    return dict(name=source["name"],components=len(assets),templates=len(owned),references=refs,retained=retained,impacts=impact_scenes(app,{a["id"] for a in assets}))

def remove(app,key):
    source,assets,owned,refs=plan(app,key)
    used={r["componentId"] for r in refs}|draft_ids(app)
    retained=[a for a in assets if a["id"] in used]
    removed=[a for a in assets if a["id"] not in used]
    targets=[app.SOURCES/key,*[app.asset_path(a["id"]) for a in removed],*[p for p,_ in owned]]
    packages={a.get("package") for a in assets}|{source.get("package")};packages.discard(None)
    removed_ids={a["id"] for a in removed};retired=[]
    tombstones=set()
    for package in packages:
        if not re.fullmatch(r"[a-f0-9]{24}",package):raise ValueError("资源包标识无效")
        tombstones.add(package)
        if any(a.get("package")==package and a["id"] not in removed_ids for a in app.listing()):continue
        if any(s.get("package")==package and s["id"]!=key for s in app.sources()):continue
        archive=app.ROOT/"资源包"/package
        if archive.exists():targets.append(archive);retired.append(package)
    root=app.ROOT.resolve()
    for path in targets:
        if path.is_symlink() or not path.resolve().is_relative_to(root):raise ValueError("删除路径越界或包含链接")
        if path.is_dir() and any(p.is_symlink() for p in path.rglob("*")):raise ValueError("删除目录含链接")
    staging=app.ROOT/"删除暂存"/uuid.uuid4().hex;staging.mkdir(parents=True)
    moved=[];markers=[];modified=[]
    try:
        for a in retained:
            path=app.asset_path(a["id"])/"asset.json"
            modified.append((path,a.copy()))
            app.write_meta(path,dict(a,retired=True,hidden=True,sourceId=None,source=None,removedSourceId=key))
        for package in tombstones:
            marker=app.ROOT/"已删除资源包"/(package+".json");marker.parent.mkdir(exist_ok=True)
            if not marker.exists():app.write_meta(marker,dict(sourceId=key));markers.append(marker)
        for i,path in enumerate(targets):
            dest=staging/str(i);path.rename(dest);moved.append((path,dest))
    except Exception:
        for path,dest in reversed(moved):dest.rename(path)
        for path,old in modified:app.write_meta(path,old)
        for marker in markers:marker.unlink(missing_ok=True)
        shutil.rmtree(staging)
        raise
    # All visible records have now been removed together. Cleanup can be retried if the OS locks a file.
    pending=False
    try:shutil.rmtree(staging)
    except OSError:pending=True
    return dict(deleted=True,components=len(assets),retained=len(retained),templates=len(owned),cleanupPending=pending)


def save_draft(app,obj):
    key=obj.get("session")
    ids=obj.get("assets")
    if not isinstance(key,str) or not re.fullmatch(r"[a-f0-9]{32}",key):raise ValueError("工作台会话标识无效")
    if not isinstance(ids,list) or len(ids)>10000 or any(not isinstance(i,str) or not re.fullmatch(r"[a-f0-9]{24}",i) for i in ids):raise ValueError("工作台引用无效")
    folder=app.ROOT/"工作台引用";folder.mkdir(exist_ok=True)
    path=folder/(key+".json");stamp=obj.get("updated",0)
    if not isinstance(stamp,int) or stamp<0:raise ValueError("引用时间无效")
    previous=json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    if previous.get("updated",0)>stamp:return
    record=dict(assets=sorted(set(ids)),updated=stamp)
    if "snapshot" in previous and previous.get("assets")==record["assets"]:record["snapshot"]=previous["snapshot"]
    if isinstance(obj.get("snapshot"),dict) and len(json.dumps(obj["snapshot"]))<15_000_000:record["snapshot"]=obj["snapshot"]
    app.write_meta(path,record)

def collect(app):
    # Called only after a new dependency snapshot is recorded, never by file age.
    pinned=draft_ids(app)
    for a in app.listing():
        if not a.get("retired") or a["id"] in pinned or app.asset_usage(a["id"]):continue
        app.remove_asset(a["id"])

    for marker in (app.ROOT/"已删除资源包").glob("*.json"):
        package=marker.stem
        if not re.fullmatch(r"[a-f0-9]{24}",package):continue
        if any(a.get("package")==package for a in app.listing()) or any(s.get("package")==package for s in app.sources()):continue
        path=app.ROOT/"资源包"/package
        if path.exists() and not path.is_symlink() and path.resolve().is_relative_to(app.ROOT.resolve()) and not any(p.is_symlink() for p in path.rglob("*")):shutil.rmtree(path)


def impact_scenes(app,ids):
    scenes=[]
    def add(data,label,kind):
        affected=[dict(id=i.get("id"),name=i.get("name","组件"),x=i.get("x",0),y=i.get("y",0),w=i.get("w",0),h=i.get("h",0),rotation=i.get("rotation",0)) for i in data.get("items",[]) if i.get("assetId") in ids]
        if affected:scenes.append(dict(name=label,kind=kind,state={k:data[k] for k in ['width','height','transparent','background','items'] if k in data},affected=affected,preview=data.get('preview','')))
    for folder in app.PROJECTS.iterdir():
        if not folder.is_dir():continue
        current=folder/'project.json'
        if current.exists():
            data=json.loads(current.read_text(encoding='utf-8'));add(data,data.get('name',folder.name),'当前作品')
        for path in sorted(folder.glob('versions/*.json'),reverse=True):
            data=json.loads(path.read_text(encoding='utf-8'))
            if any(i.get('assetId') in ids for i in data.get('items',[])):
                add(data,data.get('name',folder.name)+' · v'+str(data.get('revision',path.stem)),'最近受影响的历史版本');break
    for path in app.TEMPLATES.glob('*.json'):
        data=json.loads(path.read_text(encoding='utf-8'))
        if data.get('kind')!='source':add(data,data.get('name',path.stem),'手动模板')
    for path in (app.ROOT/'工作台引用').glob('*.json'):
        data=json.loads(path.read_text(encoding='utf-8'))
        if data.get('snapshot'):add(data['snapshot'],data['snapshot'].get('name','工作台草稿'),'未保存工作台／当前画面')
    return scenes
