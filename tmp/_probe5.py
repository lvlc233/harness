from PIL import Image
for n in ["v2-mobile","v2-dark","v2-light-2"]:
    im=Image.open(rf"G:\work\harness\tmp\ui-baseline\{n}.png")
    print(n, im.mode, im.size, "frames", getattr(im,"n_frames",1), "info", {k:v for k,v in im.info.items() if k!="icc_profile"})
    px=im.convert("RGBA").load()
    print("  (200,400)",px[200,400],"(5,5)",px[5,5],"(360,700)",px[360,700])
im=Image.open(r"G:\work\harness\tmp\ui-baseline\v2-mobile.png").convert("RGB")
im.crop((0,0,390,130)).resize((1170,390),Image.NEAREST).save(r"G:\work\harness\tmp\_crop-mobile2.png")
