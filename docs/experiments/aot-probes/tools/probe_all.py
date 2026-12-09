import struct, sys, urllib.request
BASE="https://downloads.claude.ai/claude-code-releases"
def rng(u,a,n):
    r=urllib.request.Request(u,headers={"Range":f"bytes={a}-{a+n-1}","User-Agent":"range-probe"})
    return urllib.request.urlopen(r,timeout=90).read()
def locate(u):
    h=rng(u,0,4096)
    if h[:4]==b"\x7fELF":
        shoff,=struct.unpack_from("<Q",h,0x28); she,shn,shs=struct.unpack_from("<HHH",h,0x3A)
        sh=rng(u,shoff,she*shn)
        ent=[struct.unpack_from("<IIQQQQIIQQ",sh,i*she) for i in range(shn)]
        st=ent[shs]; strtab=rng(u,st[4],st[5])
        for e in ent:
            if strtab[e[0]:strtab.index(b"\0",e[0])]==b".bun": return "elf",e[4],e[5]
    elif h[:4] in (b"\xcf\xfa\xed\xfe",):
        ncmds,=struct.unpack_from("<I",h,16); sz,=struct.unpack_from("<I",h,20)
        lc=rng(u,32,sz); o=0
        for _ in range(ncmds):
            cmd,cs=struct.unpack_from("<II",lc,o)
            if cmd==0x19:
                nm=lc[o+8:o+24].rstrip(b"\0"); fo,fs=struct.unpack_from("<QQ",lc,o+40)
                if nm==b"__BUN": return "macho",fo,fs
            o+=cs
    elif h[:2]==b"MZ":
        pe,=struct.unpack_from("<I",h,0x3c); ns,=struct.unpack_from("<H",h,pe+6); osz,=struct.unpack_from("<H",h,pe+20)
        so=pe+24+osz; sec=rng(u,so,40*ns)
        for i in range(ns):
            nm=sec[i*40:i*40+8].rstrip(b"\0"); vs,va,rs,rp=struct.unpack_from("<IIII",sec,i*40+8)
            if nm==b".bun": return "pe",rp,rs
    return None
def main(v,plat):
    exe="claude.exe" if plat.startswith("win") else "claude"
    u=f"{BASE}/{v}/{plat}/{exe}"
    try:
        loc=locate(u)
        if not loc: return "no .bun section"
        k,off,size=loc
        head=rng(u,off,8+16384+8); n,=struct.unpack_from("<Q",head,0)
        tail=rng(u,off+8+n-48,48)
        tr=tail.endswith(b"\n---- Bun! ----\n")
        _,mo,ml,entry=struct.unpack_from("<QIII",tail,0)
        aot=head[8+16376:8+16384]
        # also look for magic anywhere in first 32K
        pos=head.find(b"BUNAOT01")
        return f"{k} off={off} size={size} n={n} trailer={tr} modlen/52={ml//52} aot@16376={aot!r} find={pos}"
    except Exception as e: return f"error {e}"
plats=["darwin-arm64","darwin-x64","linux-arm64","linux-x64","linux-arm64-musl","linux-x64-musl","win32-x64","win32-arm64"]
for v in sys.argv[1:]:
    for p in plats: print(v,p,main(v,p),flush=True)
