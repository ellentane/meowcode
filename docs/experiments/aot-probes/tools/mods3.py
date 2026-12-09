import struct,sys,urllib.request
BASE="https://downloads.claude.ai/claude-code-releases"
def rng(u,a,n):
    r=urllib.request.Request(u,headers={"Range":f"bytes={a}-{a+n-1}","User-Agent":"range-probe"})
    return urllib.request.urlopen(r,timeout=90).read()
v,plat,off=sys.argv[1],sys.argv[2],int(sys.argv[3])
u=f"{BASE}/{v}/{plat}/"+("claude.exe" if plat.startswith("win") else "claude")
n,=struct.unpack("<Q",rng(u,off,8))
tail=rng(u,off+8+n-48,48)
bp,mo,ml,entry=struct.unpack_from("<QIII",tail,0)
recs=rng(u,off+8+mo,ml)
rows=[]
for i in range(ml//52):
    r=struct.unpack_from("<IIIIIIIIIIIIBBBB",recs[i*52:i*52+52]+b"",0) if False else struct.unpack_from("<12I4B",recs,i*52)
    rows.append(r)
big=sorted(rows,key=lambda r:-r[3])[:6]
for r in big:
    nm=rng(u,off+8+r[0],min(r[1],120))
    print(nm, "contentlen",r[3],"smap",r[5],"bc",r[7],"mi",r[9],"flags",r[12:])
print("count with contentlen>1MB",sum(1 for r in rows if r[3]>1_000_000), "all names:")
for r in rows[:200]:
    if r[1]<300: print(rng(u,off+8+r[0],r[1]).decode(errors='replace'),r[3],r[12:],end=" | ")
