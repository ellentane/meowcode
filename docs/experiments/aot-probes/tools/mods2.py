import struct,sys,urllib.request
BASE="https://downloads.claude.ai/claude-code-releases"
def rng(u,a,n):
    r=urllib.request.Request(u,headers={"Range":f"bytes={a}-{a+n-1}","User-Agent":"range-probe"})
    return urllib.request.urlopen(r,timeout=90).read()
v,plat,off=sys.argv[1],sys.argv[2],int(sys.argv[3])
u=f"{BASE}/{v}/{plat}/"+("claude.exe" if plat.startswith("win") else "claude")
head=rng(u,off,8); n,=struct.unpack_from("<Q",head,0)
tail=rng(u,off+8+n-48,48)
bp,mo,ml,entry=struct.unpack_from("<QIII",tail,0)
print("tail raw",tail[:32].hex(), "modptr",mo,"modlen",ml)
recs=rng(u,off+8+mo,ml)
tot=[0,0,0,0,0]; nz=0
for i in range(ml//52):
    r=struct.unpack_from("<IIIIIIIIIIIII",recs,i*52)
    # name(off,len) contents(off,len) sourcemap bytecode moduleinfo bytecodeorigin + 4 bytes
    for j in range(1,5):pass
    tot[0]+=r[3]; tot[1]+=r[5]; tot[2]+=r[7]; tot[3]+=r[9]
    if r[3]: nz+=1
print("sum contents",tot[0],"sourcemap",tot[1],"bytecode",tot[2],"modinfo",tot[3],"nonempty contents",nz)
