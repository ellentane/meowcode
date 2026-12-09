import sys,mmap,re
f=open(sys.argv[1],'rb'); m=mmap.mmap(f.fileno(),0,access=mmap.ACCESS_READ)
for k in sys.argv[2:]:
    kb=k.encode(); n=0; first=[]; p=m.find(kb)
    while p>=0 and n<100000:
        n+=1
        if len(first)<2: first.append(p)
        p=m.find(kb,p+1)
    print(f"{k!r}: count={n} first_offsets={first}")
    if first:
        s=max(0,first[0]-60); print("   ctx:",m[s:first[0]+len(kb)+120].replace(b'\0',b'|'))
