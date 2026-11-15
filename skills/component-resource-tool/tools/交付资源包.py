"""Finalize a local package; checks are performed by the running tool."""
import argparse,hashlib,json,time
from pathlib import Path
p=argparse.ArgumentParser();p.add_argument('folder');p.add_argument('--wait',type=float,default=10);args=p.parse_args()
root=Path(__file__).resolve().parent;folder=Path(args.folder).resolve()
if folder.parent!= (root/'交付区').resolve():p.error('资源包须是交付区的直接子目录')
raw=(folder/'manifest.json').read_bytes();json.loads(raw)
start=time.time();(folder/'READY').write_text(hashlib.sha256(raw).hexdigest(),encoding='ascii')
receipt=root/'接收记录'/(hashlib.sha256(folder.name.encode()).hexdigest()[:24]+'.json')
until=time.monotonic()+min(max(args.wait,0),30)
while time.monotonic()<until:
    if receipt.exists() and receipt.stat().st_mtime>=start:
        result=json.loads(receipt.read_text(encoding='utf-8'));print(json.dumps(result,ensure_ascii=False));raise SystemExit(0 if result['status']=='accepted' else 1)
    time.sleep(.25)
print(json.dumps({'status':'pending','message':'已交付；工具未响应或仍在处理。启动server.py后会自动接收。无需重复制作。'},ensure_ascii=False))
