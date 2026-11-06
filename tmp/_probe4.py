from PIL import Image
for name in ["v2-dark","v2-light-2"]:
    im=Image.open(rf"G:\work\harness\tmp\ui-baseline\{name}.png").convert("RGB")
    im.crop((290,430,1120,600)).resize((1245,255)).save(rf"G:\work\harness\tmp\_crop-{name}.png")
im=Image.open(r"G:\work\harness\tmp\ui-baseline\v2-dark.png").convert("RGB")
im.crop((276,100,1260,320)).save(r"G:\work\harness\tmp\_crop-top.png")
im=Image.open(r"G:\work\harness\tmp\ui-baseline\v2-mobile.png").convert("RGB")
print(im.size)
im.crop((0,0,390,120)).resize((780,240)).save(r"G:\work\harness\tmp\_crop-mobile.png")
