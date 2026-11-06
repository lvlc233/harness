from PIL import Image
def spans(img,y,x0=276,tol=8):
    px=img.convert("RGB").load(); w,h=img.size
    base=px[1340,y]
    run=[]
    for x in range(x0,1400):
        c=px[x,y]
        if sum(abs(c[i]-base[i]) for i in range(3))>tol: run.append(x)
    out=[]
    for x in run:
        if out and x-out[-1][1]<=2: out[-1][1]=x
        else: out.append([x,x])
    return base,[s for s in out if s[1]-s[0]>1]
for name,rows in [("v2-dark",[150,244,266,348,455,470,520,840]),("v2-light-2",[150,244,266,348,455,470,520,840])]:
    img=Image.open(rf"G:\work\harness\tmp\ui-baseline\{name}.png")
    print("==",name)
    for y in rows:
        b,s=spans(img,y)
        print(f" y={y} base={b} spans={s[:2]} ... {s[-2:]}")
