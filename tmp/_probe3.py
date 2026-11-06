from PIL import Image
pts = {
 "pane-bg":(1350,600),"bubble":(700,150),"tool-card":(700,300),"approval":(700,470),
 "btn-allow":(340,360+189-0),"hdr-note":(1300,28)
}
for name in ["v2-dark","v2-light-2"]:
    im=Image.open(rf"G:\work\harness\tmp\ui-baseline\{name}.png").convert("RGB")
    px=im.load()
    print("==",name)
    for k,(x,y) in {"pane-bg":(1350,600),"bubble":(700,150),"tool-card":(900,300),"approval":(700,470),"allow-btn":(350,559),"deny-btn":(430,559),"statusbar-text":(720,880)}.items():
        print(f"  {k:10s} {px[x,y]}")
    # sample dark text pixel of allow button label
