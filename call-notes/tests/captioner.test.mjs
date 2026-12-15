import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const {BEIJING,transcribeCaptioner,formatTranscript}=await import('data:text/javascript;base64,'+readFileSync(new URL('../captioner.js',import.meta.url)).toString('base64'));
test('Captioner split, resume, speakers and restricted authorization',async()=>{
 let uploads=0,submits=0,fail=true;
 const checkpoint={save:async v=>checkpoint.cache=v};
 const fetcher=async(url,opts)=>{
   if(url.startsWith(BEIJING)||url.startsWith('https://dashscope.aliyuncs.com/api/v1/tasks/'))assert.equal(opts.headers.Authorization,'Bearer test');
   else assert(!opts.headers?.Authorization);
   if(url.includes('/uploads?'))return Response.json({data:{upload_host:'https://dashscope-instant.oss-cn-beijing.aliyuncs.com',upload_dir:'test'}});
   if(opts.body instanceof FormData){uploads++;assert(opts.body.get('file').size<=570*32000+44);return new Response('');}
   if(url.endsWith('/transcription')){
     assert.equal(opts.headers['X-DashScope-OssResourceResolve'],'enable');
     assert.equal(JSON.parse(opts.body).model,'qwen-audio-3.1-captioner');
     return Response.json({output:{task_id:String(++submits)}});
   }
   if(url.includes('/tasks/')){
     assert(url.startsWith('https://dashscope.aliyuncs.com/api/v1/tasks/'));
     if(submits===2&&fail){fail=false;throw Error('network');}
     return Response.json({output:{task_status:'SUCCEEDED',transcription_url:'https://example.oss-cn-beijing.aliyuncs.com/test?q=1'}});
   }
   return Response.json({transcripts:[{sentences:[{speaker_id:'SPK_0',text:'你好',begin_time:0}]}]});
 };
 const args={key:'test',base:BEIJING,file:'sample.wav',normalizedPCM:async()=>new Uint8Array(764*32000),wave:x=>x,checkpoint,fetcher};
 await assert.rejects(transcribeCaptioner(args),/查询任务/);
 const r=await transcribeCaptioner(args);
 assert.equal(submits,2);assert.equal(uploads,2);assert.equal(r.segments[1].begin,382000);
 assert.match(formatTranscript(r.segments),/第 2 段.*\n说话人 1：你好/);
});
