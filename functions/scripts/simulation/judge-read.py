import os
os.chdir(os.environ.get('SIM_DATA',os.path.expanduser('~/.cache/cinechill-simulation')))
import json,glob,collections,sys,random,math
tags=sys.argv[1].split(','); show=len(sys.argv)>2
R=[]
for t in tags:
    for f in sorted(glob.glob(f'judge/{t}-*.json')):
        try: txt=open(f.replace('.json','.txt')).read()
        except: continue
        part=json.load(open(f))['part']
        for l in txt.split('\n'):
            p=l.split('|')
            try: e=part[int(p[0])-1]; it=e['items'][ord(p[1])-97]
            except: continue
            it['n']=None if p[2].strip()=='?' else int(p[2].strip()[0]); it['w']=p[3].strip() if len(p)>3 else ''
        R+=part
m=lambda x: sum(x)/len(x) if x else float('nan')
def boot(ev,fn,k=400):
    random.seed(1); v=sorted(fn([random.choice(ev) for _ in ev]) for _ in range(k)); return v[int(.025*k)],v[int(.975*k)]
def good(ev,src,thr=2): x=[i['n'] for e in ev for i in e['items'] if i['src']==src and i.get('n') is not None]; return m([a>=thr for a in x])
groups=collections.OrderedDict()
for e in R:
    groups.setdefault((e['f'],e['k'],e['na']),[]).append(e); groups.setdefault((e['f'],e['k'],'tout'),[]).append(e)
    groups.setdefault((e['f'],e['k'],['départ très connu','départ connu','départ peu connu'][e['b']]),[]).append(e)
print('groupe'.ljust(44),'n   servi bon(≥2) [IC95]   excellent  hors sujet | TMDB bon | hasard bon | ≥1 bon sur 5 | ≥3 bons | note moy | inconnu')
for k,ev in sorted(groups.items(),key=str):
    s=[i for e in ev for i in e['items'] if i['src']=='servi']; kn=[i['n'] for i in s if i.get('n') is not None]
    lo,hi=boot(ev,lambda x:good(x,'servi'))
    nb=[sum(1 for i in e['items'] if i['src']=='servi' and (i.get('n') or 0)>=2) for e in ev]
    print(str(k).ljust(44),f"{len(ev):3} {100*good(ev,'servi'):5.0f}% [{100*lo:.0f}-{100*hi:.0f}]   {100*m([x==3 for x in kn]):4.0f}%  {100*m([x==0 for x in kn]):4.0f}%   | {100*good(ev,'tmdb'):4.0f}% | {100*good(ev,'hasard'):4.0f}% | {100*m([x>=1 for x in nb]):4.0f}% | {100*m([x>=3 for x in nb]):4.0f}% | {m(kn):.2f} | {100*(1-len(kn)/len(s)):.0f}%")
w=collections.defaultdict(list)
for e in R:
    for i in e['items']:
        for ch in i.get('w',''):
            if ch in 'on' and e['na']: w[(e['f'],e['k'],i['src'])].append(ch=='o')
print('\nenvie réellement portée, selon le juge :'); [print('  ',k,f'{100*m(v):.0f}% ({len(v)})') for k,v in sorted(w.items())]
rg=collections.defaultdict(list)
for e in R:
    for i in e['items']:
        if i['src']=='servi' and i.get('n') is not None: rg[(e['f'],e['k'],i['rang'])].append(i['n']>=2)
print('par rang :',' '.join(f'{k[0]}/{k[1]}/{k[2]}:{100*m(v):.0f}%' for k,v in sorted(rg.items())))
json.dump(R,open('judge/'+'_'.join(tags)+'.all','w'))
