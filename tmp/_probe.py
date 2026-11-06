from PIL import Image
import sys
def edges(img, y, tol=6):
    px = img.convert("RGB").load()
    w,h = img.size
    base = px[5,y]
    run=[]
    for x in range(w):
        c=px[x,y]
        if sum(abs(c[i]-base[i]) for i in range(3))>tol:
            run.append(x)
    # compress into spans
    spans=[]
    for x in run:
        if spans and x-spans[-1][1]<=1: spans[-1][1]=x
        else: spans.append([x,x])
    return base, [s for s in spans if s[1]-s[0]>=0]
for name,ys in [("v2-dark",[245,267,350,520,150]),("v2-light-2",[245,267,350,520,150])]:
    img=Image.open(rf"G:\work\harness\tmp\ui-baseline\{name}.png")
    print("==",name,img.size)
    for y in ys:
        b,s=edges(img,y)
        print(y,"bg",b,"first/last:",s[:3],"..." ,s[-2:] if len(s)>3 else "")
