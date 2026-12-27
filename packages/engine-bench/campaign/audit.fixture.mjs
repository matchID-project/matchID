import {P,digest} from './reframe.mjs'
import {monthly} from './es-audit.mjs'
export const files=Array.from({length:P.files},(_,i)=>({path:'part-'+i,bytes:i?1:P.bytes-P.files+1,sha:digest(i)}))
export const deps=Object.fromEntries('filter selection opposition recipe dataset connector mapping transform'.split(' ').map(k=>[k,digest(k)]))
export const root=monthly(files,deps)
