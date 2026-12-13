import difflib,json,sys
old=open(sys.argv[1]).read(); new=open(sys.argv[2]).read()
ol=old.splitlines(keepends=True); nl=new.splitlines(keepends=True)
sm=difflib.SequenceMatcher(None,ol,nl,autojunk=False); pairs=[]
for tag,i1,i2,j1,j2 in sm.get_opcodes():
    if tag=='equal': continue
    a,b,c,d=i1,i2,j1,j2
    while True:
        o=''.join(ol[a:b])
        if o and old.count(o)==1: break
        a=max(0,a-1); c=max(0,c-1)
        o=''.join(ol[a:b])
        if o and old.count(o)==1: break
        b=min(len(ol),b+1); d=min(len(nl),d+1)
    pairs.append([''.join(ol[a:b]),''.join(nl[c:d])])
t=old
for o,n in pairs: assert t.count(o)==1; t=t.replace(o,n,1)
assert t==new
print(json.dumps(pairs,ensure_ascii=False))
