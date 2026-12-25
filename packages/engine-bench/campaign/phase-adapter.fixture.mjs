import { expected } from './backend-contract.mjs';
import { P, digest } from './reframe.mjs';
import { controls } from './contracts.mjs';
const h = digest(1);
// Counters move only when a request reaches an enabled cache.
const hits = { ES: 0, surch: 0 };
const snapshot = (engine, enabled = false) => ({
  request_cache_hits: hits[engine],
  ...(engine === 'ES'
    ? {
        request_cache_enabled: enabled,
        query_cache_enabled: false,
        query_cache_hits: 0,
      }
    : { query_cache_enabled: null, query_cache_hits: null }),
});
export function pagination(mode){
 const n=mode==='empty'?0:mode?.endsWith('single')?1:1517,format=mode?.startsWith('csv')?'csv':'json'
 let after;const ledger=[]
 for(let i=0;i<n;i+=1000){const after_key={lastName:'K'+i,firstName:'X'};ledger.push({after,after_key,siblings:i===0,size:Math.min(1000,n-i)});after=after_key}
 if(n!==1||format==='csv')ledger.push({after,siblings:!n,size:0})
 return {ledger,n,format}
}
// A sound two-page walk with exactly one defect.
export function broken(control){
 const x=pagination('json-multi'),[first,second]=x.ledger
 if(control==='missing-key')delete first.after_key
 else if(control==='nonadvancing-key')second.after_key=first.after_key
 else if(control==='missing-terminal')x.ledger.pop()
 return x
}
export const io = {
  context: 'kiri',
  restore: (engine, size) => ({
    docs: size === 'oracle' ? 3200 : size==='full'?P.docs:2000000,
    source: h,
    snapshot: h,
    clean: true,
    limits: P.limits,
  }),
  restart:()=>({clean:true,limits:P.limits}),
 negative:(_e,_s,control)=>control==='unmapped-department'?{http:200,errors:0,buckets:[]}:broken(control),
 controls: () => controls.map((x) => ({ ...x, eligible: true, delta: 1 })),
  probe: ({ form, variant, positive,mode }) => {
    const body = P.forms.includes(form)
      ? expected(form, variant, positive)
      : { form };
    return {
      pagination:pagination(mode),http: 200,
      errors: 0,
      result: 'PASS',
      fixture: true,
      expected: body,
      observed: structuredClone(body),
    };
  },
  cacheControl(engine) {
    const before = snapshot(engine, true);
    hits[engine]++;
    return { before, after: snapshot(engine, true) };
  },
  cacheSnapshot: (engine) => snapshot(engine),
  repeat: ({ form }) => digest(form),
  stop() {},
  pressure: (kind, n) => ({
    limit: n * 1048576,
    cgroup: 10737418240,
    rejections: +(kind === 'fault'),
    http:kind==='fault'?429:200,correct:kind!=='fault',
    retries: 0,
  }),
  warm: (engine, f, i) => ({ case: i, ms: 2, errors: 0, retries: 0 }),
};
