import {seal} from './u100-plan.mjs'
export function driver(plan){
 const key=Buffer.alloc(32)
 const bytes=seal(plan,Array.from({length:1200},(_,i)=>({root:plan.root,stratum:i%6,uid:String(i),firstName:'A',lastName:'B'+i,birthCity:'Town',birthDate:'19800101',deathDate:'20200101',birthDepartment:'75',sex:'M'})),key)
 return {bytes,key}
}
export function queues(queue,signal){
 const events=Array.from({length:queue==='jobs'?1:22},(_,i)=>['active','completed'].map((event,j)=>({event,id:(2*i+j+1)+'-0',jobId:String(i)}))).flat()
 return {info:()=>signal.aborted?{added:events.length,id:events.at(-1).id}:{added:0,id:'0-0'},xread:()=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve(events),{once:true}))}
}
