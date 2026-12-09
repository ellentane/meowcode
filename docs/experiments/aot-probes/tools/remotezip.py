import urllib.request,zipfile,io,sys
UA={"User-Agent":"research-client/1.0"}
class R(io.RawIOBase):
    def __init__(s,u):
        s.u=u;s.p=0
        s.n=int(urllib.request.urlopen(urllib.request.Request(u,method="HEAD",headers=UA)).headers["Content-Length"])
    def seekable(s):return True
    def readable(s):return True
    def tell(s):return s.p
    def seek(s,o,w=0):
        s.p=o if w==0 else s.p+o if w==1 else s.n+o; return s.p
    def read(s,n=-1):
        if n<0:n=s.n-s.p
        n=min(n,s.n-s.p)
        if n<=0:return b""
        h=dict(UA);h["Range"]=f"bytes={s.p}-{s.p+n-1}"
        b=urllib.request.urlopen(urllib.request.Request(s.u,headers=h)).read(); s.p+=len(b); return b
    def readinto(s,b):
        x=s.read(len(b)); b[:len(x)]=x; return len(x)
def open_zip(u): return zipfile.ZipFile(io.BufferedReader(R(u),buffer_size=1<<16))
if __name__=="__main__":
    z=open_zip(sys.argv[1])
    for i in z.infolist():
        if i.file_size>20000 or len(sys.argv)>2: print(i.filename,i.file_size)
